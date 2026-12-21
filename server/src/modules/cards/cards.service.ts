import type { Redis } from 'ioredis'
import { EXAMPLES_PER_LEVEL_TARGET } from '@/config/limits.config.js'
import type { CEFR, PrismaClient } from '@/generated/prisma/client.js'
import { invalidateDueCards } from '@/shared/cache/dueCards.js'
import { isOffNativeWriting } from '@/shared/languages/nativeWriting.js'
import { isOffVariety } from '@/shared/languages/varieties.js'
import { LlmRequestError, type LlmUsage } from '@/shared/llm/errors.js'
import { acquireLock } from '@/shared/lock/redisLock.js'
import { extractJson } from '@/shared/llm/json.js'
import type { LlmAdapter } from '@/shared/llm/llmClient.js'
import { getManagedLlmAdapter } from '@/shared/llm/managed-llm.js'
import {
  buildCardAdjustmentPrompt,
  CARD_ADJUSTMENT_JSON_SCHEMA,
  type CardAdjustmentResponse,
  cardAdjustmentResponseSchema,
} from '@/shared/llm/prompts/cardExamples.js'

const LOCK_TTL_SECONDS = 60
// The page stops waiting after 30 s (`ENSURE_EXAMPLES_TIMEOUT_MS` in app/src/api/cards.api.ts).
const EXAMPLES_REQUEST_TIMEOUT_MS = 25_000
const LOCK_WAIT_TIMEOUT_MS = 20000
const LOCK_POLL_INTERVAL_MS = 500

interface CardGaps {
  needCardTranslation: boolean
  needNewExamples: boolean
  existingNeedTranslation: { id: string; text: string }[]
  lemma: string
  partOfSpeech: string | null
  meaningAnchor: string | null
  referenceSentence: string | null
}

async function loadGaps(
  prisma: Pick<PrismaClient, 'vocabularyCard'>,
  cardId: string,
  cefrLevel: CEFR,
  native: string,
): Promise<CardGaps> {
  const card = await prisma.vocabularyCard.findUniqueOrThrow({
    where: { id: cardId },
    select: {
      lemma: true,
      partOfSpeech: true,
      translations: { select: { translation: true, nativeLanguageCode: true } },
      examples: {
        orderBy: [{ orderIndex: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          text: true,
          cefrLevel: true,
          translations: { where: { nativeLanguageCode: native }, select: { id: true } },
        },
      },
    },
  })
  const atLevel = card.examples.filter((e) => e.cefrLevel === cefrLevel)
  const nativeTranslation = card.translations.find((t) => t.nativeLanguageCode === native)
  return {
    needCardTranslation: !nativeTranslation,
    needNewExamples: atLevel.length === 0,
    existingNeedTranslation: atLevel.filter((e) => e.translations.length === 0),
    lemma: card.lemma,
    partOfSpeech: card.partOfSpeech,
    // Any other language's translation still anchors the word's meaning for the LLM.
    meaningAnchor: nativeTranslation?.translation ?? card.translations[0]?.translation ?? null,
    referenceSentence: card.examples[0]?.text ?? null,
  }
}

const isComplete = (g: CardGaps) =>
  !g.needCardTranslation && !g.needNewExamples && g.existingNeedTranslation.length === 0

/**
 * Fills whatever the requester's (CEFR level, native language) view of a card is
 * missing. Complete shared material remains accessible to authenticated readers.
 */
export async function ensureCardExamples(
  prisma: PrismaClient,
  redis: Redis,
  userId: string,
  cardId: string,
): Promise<void> {
  const settings = await prisma.userSettings.findUniqueOrThrow({
    where: { userId },
    include: { targetLanguage: true, nativeLanguage: true },
  })
  const { cefrLevel, nativeLanguageCode: native } = settings

  if (isComplete(await loadGaps(prisma, cardId, cefrLevel, native))) return

  const ownership = await prisma.userCardState.findUnique({
    where: { userId_cardId: { userId, cardId } },
    select: { id: true },
  })
  if (!ownership) throw new LlmRequestError(403, 'EXAMPLES_ACCESS_DENIED')

  const lockKey = `lock:ensure-examples:${cardId}:${cefrLevel}:${native}`
  const lock = await acquireLock(redis, lockKey, LOCK_TTL_SECONDS)
  if (!lock) {
    const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, LOCK_POLL_INTERVAL_MS))
      if (isComplete(await loadGaps(prisma, cardId, cefrLevel, native))) return
    }
    throw new LlmRequestError(409, 'EXAMPLES_GENERATION_IN_PROGRESS')
  }

  try {
    // Another request may have finished between our first read and the lock grant.
    const gaps = await loadGaps(prisma, cardId, cefrLevel, native)
    if (isComplete(gaps)) return

    const adapter = getManagedLlmAdapter()
    const prompt = buildCardAdjustmentPrompt({
      targetLanguageCode: settings.targetLanguageCode,
      targetLanguageName: settings.targetLanguage.name,
      nativeLanguageName: settings.nativeLanguage.name,
      nativeLanguageCode: native,
      cefr: cefrLevel,
      lemma: gaps.lemma.slice(0, 60),
      partOfSpeech: gaps.partOfSpeech,
      meaningAnchor: gaps.meaningAnchor?.slice(0, 300) ?? null,
      needCardTranslation: gaps.needCardTranslation,
      needNewExamples: gaps.needNewExamples
        ? {
            count: EXAMPLES_PER_LEVEL_TARGET,
            referenceSentence: gaps.referenceSentence?.slice(0, 300) ?? null,
          }
        : null,
      existingExamplesNeedingTranslation: gaps.existingNeedTranslation
        .slice(0, 3)
        .map((e) => e.text.slice(0, 300)),
    })

    const startedAt = Date.now()
    const logUsage = (data: LlmUsage & { errorCode?: string }) =>
      prisma.llmUsageLog.create({
        data: {
          userId,
          provider: adapter.provider,
          model: adapter.model,
          purpose: 'EXAMPLE_REGEN',
          latencyMs: Date.now() - startedAt,
          success: !data.errorCode,
          ...data,
        },
      })

    let res: Awaited<ReturnType<LlmAdapter['complete']>>
    try {
      res = await adapter.complete({
        ...prompt,
        attempts: 1,
        timeoutMs: EXAMPLES_REQUEST_TIMEOUT_MS,
        jsonSchema: CARD_ADJUSTMENT_JSON_SCHEMA,
      })
    } catch (err) {
      if (!(err instanceof LlmRequestError)) throw err
      if (!err.code.startsWith('MANAGED_LLM_'))
        await logUsage({ ...err.usage, errorCode: err.code })
      throw err
    }

    // Even a reply that cannot be used was generated, and billed, by the provider.
    const tokens = { promptTokens: res.promptTokens, completionTokens: res.completionTokens }
    let data: CardAdjustmentResponse
    try {
      const parsed = cardAdjustmentResponseSchema.safeParse(extractJson(res.content))
      if (!parsed.success) throw new SyntaxError('Invalid response shape')
      data = parsed.data
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err
      await logUsage({ ...tokens, errorCode: 'LLM_INVALID_RESPONSE' })
      throw new LlmRequestError(424, 'LLM_INVALID_RESPONSE')
    }

    const byText = new Map(
      gaps.existingNeedTranslation.slice(0, 3).map((e) => [e.text.slice(0, 300), e.id]),
    )
    const inNativeWriting = (translation: string) => !isOffNativeWriting(native, translation)
    const cardTx =
      gaps.needCardTranslation && data.cardTranslation && inNativeWriting(data.cardTranslation)
        ? data.cardTranslation
        : undefined
    const newExamples = gaps.needNewExamples
      ? (data.newExamples ?? [])
          .filter(
            (sentence) =>
              !isOffVariety(settings.targetLanguageCode, sentence.text) &&
              inNativeWriting(sentence.translation),
          )
          .slice(0, EXAMPLES_PER_LEVEL_TARGET)
      : []
    const existingTranslations = (data.existingExampleTranslations ?? []).filter(
      (row) => byText.has(row.text) && inNativeWriting(row.translation),
    )

    if (!cardTx && !newExamples.length && !existingTranslations.length) {
      await logUsage({ ...tokens, errorCode: 'LLM_INVALID_RESPONSE' })
      throw new LlmRequestError(424, 'LLM_INVALID_RESPONSE')
    }

    // Usage is known independently of whether the material can be persisted.
    await logUsage(tokens)
    await prisma.$transaction(
      async (tx) => {
        const current = await loadGaps(tx, cardId, cefrLevel, native)
        if (cardTx && current.needCardTranslation) {
          await tx.cardTranslation.upsert({
            where: { cardId_nativeLanguageCode: { cardId, nativeLanguageCode: native } },
            create: { cardId, nativeLanguageCode: native, translation: cardTx },
            update: {},
          })
        }
        for (const [idx, sentence] of (current.needNewExamples ? newExamples : []).entries()) {
          await tx.exampleSentence.create({
            data: {
              cardId,
              text: sentence.text,
              orderIndex: idx,
              cefrLevel,
              translations: {
                create: [{ nativeLanguageCode: native, translation: sentence.translation }],
              },
            },
          })
        }
        for (const row of existingTranslations) {
          const exampleId = byText.get(row.text)!
          if (!current.existingNeedTranslation.some((example) => example.id === exampleId)) continue
          await tx.exampleSentenceTranslation.upsert({
            where: { exampleId_nativeLanguageCode: { exampleId, nativeLanguageCode: native } },
            create: { exampleId, nativeLanguageCode: native, translation: row.translation },
            update: {},
          })
        }
      },
      { isolationLevel: 'Serializable' },
    )

    await invalidateDueCards(redis, userId)
  } finally {
    await lock.release()
  }
}
