import type { Redis } from 'ioredis'
import type { z } from 'zod'
import type {
  LlmProvider,
  Prisma,
  PrismaClient,
  VocabularyCard,
} from '@/generated/prisma/client.js'
import {
  CANDIDATE_WORDS_PER_NEW_WORD,
  MAX_REJECTED_WORDS_TO_AVOID,
  MAX_LEARNED_WORDS_TO_AVOID,
  MAX_LEARNED_WORDS_SHOWN,
  MIN_CANDIDATE_WORDS,
} from '@/config/limits.config.js'
import { invalidateDueCards } from '@/shared/cache/dueCards.js'
import { acquireLock } from '@/shared/lock/redisLock.js'
import {
  otherGenderForm,
  PARTS_OF_SPEECH_WITH_GENDER_FORMS,
} from '@/shared/languages/genderForms.js'
import { matchGermanEntries } from '@/shared/languages/lemma.js'
import { extractJson } from '@/shared/llm/json.js'
import type { LlmAdapter, LlmCompletionInput, LlmCompletionOutput } from '@/shared/llm/llmClient.js'
import {
  CANDIDATE_WORDS_JSON_SCHEMA,
  WORD_ENTRIES_JSON_SCHEMA,
  buildCandidateResponseSchema,
  buildCandidateWordsPrompt,
  buildDailyWordsPrompt,
  dailyWordsBudget,
  buildWordResponseSchema,
  type CandidateWord,
  type WordItem,
} from '@/shared/llm/prompts/dailyWords.js'
import { generationDateFor } from '@/shared/time/localDay.js'
import { LLM_DEFAULT_MAX_TOKENS } from '@/shared/llm/limits.js'
import { LlmRequestError, type LlmUsage } from '@/shared/llm/errors.js'
import { getManagedLlmAdapter } from '@/shared/llm/managed-llm.js'

export interface GenerateForUserInput {
  userId: string
  /** From `generationDateFor`: the user's local date as UTC midnight, not an instant. */
  generationDate: Date
  /**
   * A forced regenerate: today's existing deck is replaced, but only once the new one is ready,
   * so a failed run leaves the old deck as it was. Its cards are never re-picked.
   */
  replace?: boolean
  context?: GenerationContext
}

export interface DeckSnapshot {
  id: string
  cardIds: string[]
}

export interface GenerationContext {
  languageCode: string
  cefrLevel: string
  nativeLanguageCode: string
  baseDeck: DeckSnapshot | null
  resultLogId?: string
}

export class GenerationConflictError extends Error {
  constructor() {
    super('GENERATION_CONTEXT_CHANGED')
  }
}

class UnreadableLlmJsonError extends LlmRequestError {
  constructor(usage: LlmUsage) {
    super(424, 'LLM_INVALID_RESPONSE', usage)
  }
}

function sameDeck(actual: DeckSnapshot | null, expected: DeckSnapshot | null): boolean {
  if (!actual || !expected) return actual === expected
  return (
    actual.id === expected.id &&
    actual.cardIds.length === expected.cardIds.length &&
    actual.cardIds.every((id, index) => id === expected.cardIds[index])
  )
}

async function assertCurrentContext(
  db: Pick<PrismaClient, 'userSettings'>,
  input: { userId: string; generationDate: Date; context?: GenerationContext },
): Promise<void> {
  if (!input.context) return
  const settings = await db.userSettings.findUnique({
    where: { userId: input.userId },
    select: {
      targetLanguageCode: true,
      nativeLanguageCode: true,
      cefrLevel: true,
      targetLanguage: { select: { enabled: true } },
      user: { select: { timezone: true, deletedAt: true } },
    },
  })
  if (
    !settings ||
    settings.user.deletedAt ||
    !settings.targetLanguage.enabled ||
    settings.targetLanguageCode !== input.context.languageCode ||
    settings.nativeLanguageCode !== input.context.nativeLanguageCode ||
    settings.cefrLevel !== input.context.cefrLevel ||
    generationDateFor(settings.user.timezone, new Date()).getTime() !==
      input.generationDate.getTime()
  ) {
    throw new GenerationConflictError()
  }
}

function existingResult(deck: { cardIds: string[]; provider: LlmProvider | null }): GenerateResult {
  return {
    cardIds: deck.cardIds,
    provider: deck.provider,
    createdNew: 0,
    reusedExisting: deck.cardIds.length,
  }
}

export interface GenerateResult {
  cardIds: string[]
  createdNew: number
  reusedExisting: number
  provider: LlmProvider | null
  /** Lemmas turned down while the deck still came up short of its target. */
  rejectedLemmas?: string[]
  /** Whether the deck came up short; absent when nothing was generated this run. */
  short?: boolean
  retainedDeck?: boolean
  replayed?: boolean
  unavailable?: boolean
}

const LOCK_TTL_SECONDS = 60
export const NO_NEW_WORDS_TTL_SECONDS = 60 * 60

/** The LLM answered, but nothing it suggested could be handed to this user. */
export class NoNewWordsError extends Error {
  constructor(readonly rejectedLemmas: string[]) {
    super('LLM returned no new words for this user')
  }
}

export const noNewWordsKey = (userId: string) => `gen:no-new-words:${userId}`

const REJECTED_LEMMAS_TTL_SECONDS = 24 * 60 * 60
const SHORT_STREAK_TTL_SECONDS = 7 * 24 * 60 * 60
/** A sorted set scored by when each word was turned down. */
const rejectedLemmasKey = (userId: string) => `gen:recent-rejected-lemmas:${userId}`
export const shortStreakKey = (userId: string) => `gen:short-streak:${userId}`

/** Lemmas turned down recently, so a fresh request doesn't pay to hear them again. */
async function recentRejectedLemmas(redis: Redis, userId: string): Promise<string[]> {
  return redis.zrange(rejectedLemmasKey(userId), 0, MAX_REJECTED_WORDS_TO_AVOID - 1, 'REV')
}

async function rememberRejectedLemmas(redis: Redis, userId: string, lemmas: string[]) {
  if (!lemmas.length) return
  const now = Date.now()
  await redis.zadd(rejectedLemmasKey(userId), ...lemmas.flatMap((lemma) => [now, lemma]))
  await redis.expire(rejectedLemmasKey(userId), REJECTED_LEMMAS_TTL_SECONDS)
}

export async function recordShortStreak(redis: Redis, userId: string, short: boolean) {
  if (!short) {
    await redis.del(shortStreakKey(userId))
    return
  }
  await redis.incr(shortStreakKey(userId))
  await redis.expire(shortStreakKey(userId), SHORT_STREAK_TTL_SECONDS)
}

export async function generateForUser(
  prisma: PrismaClient,
  redis: Redis,
  input: GenerateForUserInput,
): Promise<GenerateResult> {
  const { userId } = input
  const dateOnly = toDateOnly(input.generationDate)
  await assertCurrentContext(prisma, input)

  const settings = await prisma.userSettings.findUnique({
    where: { userId },
    include: { targetLanguage: true, nativeLanguage: true },
  })
  if (!settings) throw new Error('User settings not found')
  if (!settings.targetLanguage.enabled) throw new Error('Target language disabled')

  // Idempotency: DB unique constraint + short Redis lock
  const lockKey = `lock:generation:${userId}`
  const lock = await acquireLock(redis, lockKey, LOCK_TTL_SECONDS)
  if (!lock) {
    // A concurrent worker may already have committed the deck.
    const existing = await prisma.dailyGenerationLog.findUnique({
      where: {
        userId_generationDate_languageCode: {
          userId,
          generationDate: dateOnlyDate(dateOnly),
          languageCode: settings.targetLanguageCode,
        },
      },
    })
    if (existing) {
      if (!input.replace) return existingResult(existing)
    }
    throw new GenerationConflictError()
  }

  try {
    const alreadyDone = await prisma.dailyGenerationLog.findUnique({
      where: {
        userId_generationDate_languageCode: {
          userId,
          generationDate: dateOnlyDate(dateOnly),
          languageCode: settings.targetLanguageCode,
        },
      },
    })
    if (
      alreadyDone &&
      (!input.replace || (input.context && !sameDeck(alreadyDone, input.context.baseDeck)))
    ) {
      await invalidateDueCards(redis, userId)
      return {
        ...existingResult(alreadyDone),
        replayed: true,
        retainedDeck: (input.replace && alreadyDone.id !== input.context?.resultLogId) || undefined,
      }
    }
    if (input.context && !sameDeck(alreadyDone, input.context.baseDeck))
      throw new GenerationConflictError()
    const replaced = input.replace ? alreadyDone : null
    if (replaced && replaced.cardIds.length > settings.dailyNewCount) {
      return { ...existingResult(replaced), retainedDeck: true }
    }

    const existingStateIds = new Set(
      (
        await prisma.userCardState.findMany({
          where: { userId },
          select: { cardId: true },
        })
      ).map((r) => r.cardId),
    )

    const excludeCardIds = replaced?.cardIds ?? []

    // 1. Pick candidates from existing global cards at target CEFR.
    //    Only reuse cards that ALREADY have content in the user's native
    //    language: a card-level translation AND at least one example at the
    //    user's CEFR level whose translation is in the native language. Cards
    //    without this content are deferred to the LLM path so we never hand
    //    the learner a card they can't understand.
    const nativeCode = settings.nativeLanguageCode
    const selected = await pickRandomCards(
      prisma,
      {
        languageCode: settings.targetLanguageCode,
        cefrLevel: settings.cefrLevel,
        id: { notIn: [...existingStateIds, ...excludeCardIds] },
        translations: { some: { nativeLanguageCode: nativeCode } },
        examples: {
          some: {
            cefrLevel: settings.cefrLevel,
            translations: { some: { nativeLanguageCode: nativeCode } },
          },
        },
      },
      settings.dailyNewCount,
    )

    const needed = settings.dailyNewCount - selected.length
    let reusedExisting = selected.length
    let usedProvider: LlmProvider | null = null
    let rejectedLemmas: string[] = []
    let unavailable = false

    if (needed > 0) {
      const filled = await fillFromLlm(prisma, {
        userId,
        settings,
        selected,
        target: settings.dailyNewCount,
        skipCardIds: new Set([...existingStateIds, ...excludeCardIds]),
        avoidLemmas: await recentRejectedLemmas(redis, userId),
      })
      usedProvider = filled.provider
      unavailable = !!filled.failure
      reusedExisting += filled.reused
      await rememberRejectedLemmas(redis, userId, filled.rejected)
      const reported = filled.rejected.slice(0, MAX_LEARNED_WORDS_SHOWN)
      if (replaced && selected.length < settings.dailyNewCount) {
        return {
          ...existingResult(replaced),
          retainedDeck: true,
          unavailable,
          rejectedLemmas: reported,
        }
      }
      if (selected.length === 0) throw filled.failure ?? new NoNewWordsError(reported)
      if (selected.length < settings.dailyNewCount) rejectedLemmas = reported
    }

    // 3. Create UserCardState (NEW) + DailyGenerationLog atomically
    const finalCardIds = selected.map((c) => c.id)
    const now = new Date()
    await prisma.$transaction(async (tx) => {
      if (replaced) {
        const deleted = await tx.dailyGenerationLog.deleteMany({
          where: { id: replaced.id, cardIds: { equals: replaced.cardIds } },
        })
        if (!deleted.count) throw new GenerationConflictError()
        // Review writes update this row before inserting history. PostgreSQL rechecks the
        // guarded predicate after waiting for a concurrent review's row lock.
        await tx.userCardState.deleteMany({
          where: {
            userId,
            cardId: { in: replaced.cardIds },
            state: 'NEW',
            reps: 0,
            lapses: 0,
            learningSteps: 0,
            scheduledDays: 0,
            stability: 0,
            difficulty: 0,
            lastReview: null,
            reviews: { none: {} },
          },
        })
      }
      await tx.dailyGenerationLog.create({
        data: {
          id: input.context?.resultLogId,
          userId,
          generationDate: dateOnlyDate(dateOnly),
          languageCode: settings.targetLanguageCode,
          cefrLevel: settings.cefrLevel,
          cardIds: finalCardIds,
          provider: usedProvider,
        },
      })
      for (const cardId of finalCardIds) {
        await tx.userCardState.upsert({
          where: { userId_cardId: { userId, cardId } },
          update: {},
          create: { userId, cardId, due: now, state: 'NEW' },
        })
      }
      await assertCurrentContext(tx, input)
    })

    // Invalidate due-card cache
    await invalidateDueCards(redis, userId)

    return {
      cardIds: finalCardIds,
      createdNew: selected.length - reusedExisting,
      reusedExisting,
      provider: usedProvider,
      rejectedLemmas,
      unavailable,
      short: selected.length < settings.dailyNewCount,
    }
  } finally {
    await lock.release()
  }
}

export interface GenerateAdditionalInput {
  userId: string
  generationDate: Date
  count: number
  context?: GenerationContext
}

/**
 * Append `count` extra cards to the user's existing daily deck. Intended for
 * the "generate more words" action after the user has finished today's batch
 * and wants to learn more. Requires an existing DailyGenerationLog for today
 * (use generateForUser first).
 */
export async function generateAdditionalForUser(
  prisma: PrismaClient,
  redis: Redis,
  input: GenerateAdditionalInput,
): Promise<GenerateResult> {
  const { userId, count } = input
  const dateOnly = toDateOnly(input.generationDate)
  await assertCurrentContext(prisma, input)

  const settings = await prisma.userSettings.findUnique({
    where: { userId },
    include: { targetLanguage: true, nativeLanguage: true },
  })
  if (!settings) throw new Error('User settings not found')

  if (!settings.targetLanguage.enabled) throw new GenerationConflictError()
  const lockKey = `lock:generation:${userId}`
  const lock = await acquireLock(redis, lockKey, LOCK_TTL_SECONDS)
  if (!lock) throw new GenerationConflictError()

  try {
    // Read under the lock: the job that held it before may have just added to this deck.
    const existingLog = await prisma.dailyGenerationLog.findUnique({
      where: {
        userId_generationDate_languageCode: {
          userId,
          generationDate: dateOnlyDate(dateOnly),
          languageCode: settings.targetLanguageCode,
        },
      },
    })
    if (!existingLog) {
      throw new Error('No daily deck to extend — run /generate/today first')
    }
    if (input.context && !sameDeck(existingLog, input.context.baseDeck)) {
      await invalidateDueCards(redis, userId)
      if (existingLog.id !== input.context.resultLogId) throw new GenerationConflictError()
      const cardIds = existingLog.cardIds.filter(
        (id) => !input.context?.baseDeck?.cardIds.includes(id),
      )
      return {
        cardIds,
        createdNew: 0,
        reusedExisting: cardIds.length,
        provider: existingLog.provider,
        short: cardIds.length < count,
        replayed: true,
      }
    }
    const nativeCode = settings.nativeLanguageCode

    const existingStateIds = new Set(
      (
        await prisma.userCardState.findMany({
          where: { userId },
          select: { cardId: true },
        })
      ).map((r) => r.cardId),
    )

    const selected = await pickRandomCards(
      prisma,
      {
        languageCode: settings.targetLanguageCode,
        cefrLevel: settings.cefrLevel,
        id: { notIn: [...existingStateIds, ...existingLog.cardIds] },
        translations: { some: { nativeLanguageCode: nativeCode } },
        examples: {
          some: {
            cefrLevel: settings.cefrLevel,
            translations: { some: { nativeLanguageCode: nativeCode } },
          },
        },
      },
      count,
    )

    const needed = count - selected.length
    let reusedExisting = selected.length
    let usedProvider: LlmProvider | null = existingLog.provider
    let rejectedLemmas: string[] = []
    let unavailable = false

    if (needed > 0) {
      const filled = await fillFromLlm(prisma, {
        userId,
        settings,
        selected,
        target: count,
        skipCardIds: new Set([...existingStateIds, ...existingLog.cardIds]),
        avoidLemmas: await recentRejectedLemmas(redis, userId),
      })
      usedProvider = filled.provider ?? existingLog.provider
      unavailable = !!filled.failure
      reusedExisting += filled.reused
      await rememberRejectedLemmas(redis, userId, filled.rejected)
      const reported = filled.rejected.slice(0, MAX_LEARNED_WORDS_SHOWN)
      if (selected.length === 0) throw filled.failure ?? new NoNewWordsError(reported)
      if (selected.length < count) rejectedLemmas = reported
    }

    const addedCardIds = selected.map((c) => c.id).filter((id) => !existingLog.cardIds.includes(id))
    const now = new Date()

    await prisma.$transaction(async (tx) => {
      const updated = await tx.dailyGenerationLog.updateMany({
        where: { id: existingLog.id, cardIds: { equals: existingLog.cardIds } },
        data: {
          // The log ID identifies the last committed job. A replay can prove it applied
          // this append, without mistaking someone else's new deck version for its own.
          id: input.context?.resultLogId,
          cardIds: { set: [...existingLog.cardIds, ...addedCardIds] },
          provider: usedProvider,
        },
      })
      if (!updated.count) throw new GenerationConflictError()
      for (const cardId of addedCardIds) {
        await tx.userCardState.upsert({
          where: { userId_cardId: { userId, cardId } },
          update: {},
          create: { userId, cardId, due: now, state: 'NEW' },
        })
      }
      await assertCurrentContext(tx, input)
    })

    await invalidateDueCards(redis, userId)

    return {
      cardIds: addedCardIds,
      createdNew: selected.length - reusedExisting,
      reusedExisting,
      provider: usedProvider,
      rejectedLemmas,
      unavailable,
      short: selected.length < count,
    }
  } finally {
    await lock.release()
  }
}

type SettingsWithLanguages = Prisma.UserSettingsGetPayload<{
  include: { targetLanguage: true; nativeLanguage: true }
}>

interface FillFromLlmInput {
  userId: string
  settings: SettingsWithLanguages
  selected: VocabularyCard[]
  target: number
  /** Cards that must not be handed to this user (already theirs, or just dropped). */
  skipCardIds: Set<string>
  /** Lemmas turned down recently; the lemmas of `skipCardIds` are added to them. */
  avoidLemmas: string[]
}

/**
 * Tops `selected` up to `target` with LLM-suggested words: the LLM first names many candidates,
 * those the user has are dropped against the DB (it ignores the avoid list too often to be
 * trusted with that), and only the picked ones are written up. If that still leaves the deck
 * short, one more round runs. Returns every lemma turned down.
 */
async function fillFromLlm(
  prisma: PrismaClient,
  input: FillFromLlmInput,
): Promise<{
  rejected: string[]
  provider: LlmProvider | null
  failure?: LlmRequestError
  reused: number
}> {
  const { userId, settings, selected, target, skipCardIds } = input
  let adapter: LlmAdapter
  try {
    adapter = getManagedLlmAdapter()
  } catch (err) {
    if (!(err instanceof LlmRequestError)) throw err
    return { rejected: [], provider: null, failure: err, reused: 0 }
  }
  let provider: LlmProvider | null = null
  let reused = 0

  // Naming the words the user has (or just dropped) leaves fewer candidates wasted on them.
  let avoidLemmas = [...input.avoidLemmas]
  if (skipCardIds.size) {
    const owned = await prisma.vocabularyCard.findMany({
      where: { id: { in: [...skipCardIds] }, languageCode: settings.targetLanguageCode },
      select: { lemma: true },
      orderBy: { createdAt: 'desc' },
      take: MAX_LEARNED_WORDS_TO_AVOID,
    })
    avoidLemmas = [...new Set([...avoidLemmas, ...owned.map((c) => c.lemma)])]
  }

  const allRejected = new Set<string>()
  const findCard = (word: CandidateWord) =>
    prisma.vocabularyCard.findFirst({
      where: {
        languageCode: settings.targetLanguageCode,
        lemma: word.lemma,
        partOfSpeech: word.pos ?? null,
      },
    })
  const loadEligibleCard = (id: string) =>
    prisma.vocabularyCard.findFirst({
      where: {
        id,
        translations: { some: { nativeLanguageCode: settings.nativeLanguageCode } },
        examples: {
          some: {
            cefrLevel: settings.cefrLevel,
            translations: { some: { nativeLanguageCode: settings.nativeLanguageCode } },
          },
        },
      },
    })
  const isTaken = (card: VocabularyCard) =>
    skipCardIds.has(card.id) || selected.some((c) => c.id === card.id)
  const genderPairOf = (word: CandidateWord) =>
    otherGenderForm(settings.targetLanguageCode, word.lemma, word.pos)
  // Whether the user has this word in its other gender, e.g. "obrigado" when offered "obrigada".
  const hasOtherForm = async (word: CandidateWord) => {
    const lemma = genderPairOf(word)
    if (!lemma) return false
    const card = await prisma.vocabularyCard.findFirst({
      where: {
        languageCode: settings.targetLanguageCode,
        lemma,
        partOfSpeech: { in: PARTS_OF_SPEECH_WITH_GENDER_FORMS },
      },
    })
    return card !== null && isTaken(card)
  }
  const request = { userId, settings }
  const isGerman = settings.targetLanguageCode === 'de-DE'
  const matchedGermanKeys = new Set<string>()
  const findOrCreateCard = async (item: WordItem) => {
    const existing = await findCard(item)
    if (existing) return { card: existing, isNew: false }
    try {
      return { card: await createCard(prisma, settings, adapter.provider, item), isNew: true }
    } catch (err) {
      // Cards are shared by all users: another job can save the same word after the lookup above.
      const theirs = isUniqueViolation(err) ? await findCard(item) : null
      if (!theirs) throw err
      return { card: theirs, isNew: false }
    }
  }

  for (let round = 0; round < 2; round++) {
    const needed = target - selected.length
    if (needed <= 0) break

    const picked: CandidateWord[] = []
    let items: WordItem[]
    try {
      const candidates = await requestCandidates(prisma, adapter, {
        ...request,
        count: Math.max(MIN_CANDIDATE_WORDS, needed * CANDIDATE_WORDS_PER_NEW_WORD),
        avoidLemmas: avoidLemmas
          .map((lemma) => lemma.slice(0, 60))
          .slice(0, MAX_LEARNED_WORDS_TO_AVOID + MAX_REJECTED_WORDS_TO_AVOID),
      })
      provider = adapter.provider
      for (const word of candidates) {
        if (selected.length >= target) break
        // An article alone is not worth a card.
        if (word.pos === 'ARTICLE') continue
        if (
          picked.some(
            (p) =>
              p.lemma === word.lemma &&
              (isGerman ? (p.pos ?? null) === (word.pos ?? null) : p.pos === word.pos),
          )
        )
          continue
        if (picked.some((p) => genderPairOf(p) === word.lemma)) continue
        const existing = await findCard(word)
        if ((existing && isTaken(existing)) || (await hasOtherForm(word))) {
          allRejected.add(word.lemma)
          continue
        }
        const eligible = existing ? await loadEligibleCard(existing.id) : null
        if (eligible) {
          selected.push(eligible)
          reused++
        } else if (picked.length < target - selected.length) picked.push(word)
      }
      picked.length = Math.min(picked.length, target - selected.length)
      avoidLemmas = [...new Set([...avoidLemmas, ...allRejected, ...picked.map((w) => w.lemma)])]
      if (!picked.length) continue
      items = await requestEntries(prisma, adapter, { ...request, words: picked })
    } catch (err) {
      // A failed follow-up must not discard the cards the first round already secured.
      if (!(err instanceof LlmRequestError)) throw err
      return { rejected: [...allRejected], provider, failure: err, reused }
    }

    const matchEntry = isGerman ? matchGermanEntries(picked, matchedGermanKeys) : null
    for (const item of items) {
      // The LLM may not write up exactly what was picked, so each entry is checked again.
      if (item.pos === 'ARTICLE') continue
      if (matchEntry && matchEntry(item) === null) {
        allRejected.add(item.lemma)
        continue
      }
      if (await hasOtherForm(item)) {
        allRejected.add(item.lemma)
        continue
      }
      const { card, isNew } = await findOrCreateCard(item)
      if (!isNew && isTaken(card)) {
        allRejected.add(item.lemma)
        continue
      }
      if (isNew) selected.push(card)
      else {
        await backfillCard(prisma, settings, card, item)
        const eligible = await loadEligibleCard(card.id)
        if (eligible) {
          selected.push(eligible)
          reused++
        }
      }
      if (selected.length >= target) break
    }
  }
  return { rejected: [...allRejected], provider, reused }
}

/** Prisma's error for an insert that hit a unique constraint. */
function isUniqueViolation(err: unknown): boolean {
  return err instanceof Error && 'code' in err && err.code === 'P2002'
}

interface WordRequest {
  userId: string
  settings: SettingsWithLanguages
}

function promptContext(settings: SettingsWithLanguages) {
  return {
    targetLanguageCode: settings.targetLanguageCode,
    targetLanguageName: settings.targetLanguage.name,
    nativeLanguageName: settings.nativeLanguage.name,
    nativeLanguageCode: settings.nativeLanguageCode,
    cefr: settings.cefrLevel,
  }
}

async function requestCandidates(
  prisma: PrismaClient,
  adapter: LlmAdapter,
  p: WordRequest & { count: number; avoidLemmas: string[] },
): Promise<CandidateWord[]> {
  const prompt = buildCandidateWordsPrompt({
    ...promptContext(p.settings),
    count: p.count,
    excludeLemmas: p.avoidLemmas,
  })
  const schema = buildCandidateResponseSchema(p.settings.targetLanguageCode)
  // The default reply cap holds the longest list asked for: 90 short entries.
  const input = {
    ...prompt,
    maxTokens: LLM_DEFAULT_MAX_TOKENS,
    jsonSchema: CANDIDATE_WORDS_JSON_SCHEMA,
  }
  return (await requestJson(prisma, adapter, { userId: p.userId, input, schema })).words.slice(
    0,
    p.count,
  )
}

async function requestEntries(
  prisma: PrismaClient,
  adapter: LlmAdapter,
  p: WordRequest & { words: CandidateWord[] },
): Promise<WordItem[]> {
  const prompt = buildDailyWordsPrompt({ ...promptContext(p.settings), words: p.words })
  const input = {
    ...prompt,
    ...dailyWordsBudget(p.words.length),
    jsonSchema: WORD_ENTRIES_JSON_SCHEMA,
  }
  const schema = buildWordResponseSchema(
    p.settings.targetLanguageCode,
    p.settings.nativeLanguageCode,
  )
  return (await requestJson(prisma, adapter, { userId: p.userId, input, schema })).words
}

interface JsonRequest<T> {
  userId: string
  input: LlmCompletionInput
  schema: z.ZodType<T>
}

/**
 * A model now and then sends JSON that can't be read (a missing comma, the wrong shape). Asking
 * again usually gets a good reply, so that is done once, right away. Failures of the request
 * itself are the adapter's to retry.
 */
async function requestJson<T>(
  prisma: PrismaClient,
  adapter: LlmAdapter,
  p: JsonRequest<T>,
): Promise<T> {
  try {
    return await requestJsonOnce(prisma, adapter, p)
  } catch (err) {
    if (!(err instanceof UnreadableLlmJsonError)) throw err
    return requestJsonOnce(prisma, adapter, p)
  }
}

/** One LLM request whose JSON reply must fit `schema`; its usage is logged either way. */
async function requestJsonOnce<T>(
  prisma: PrismaClient,
  adapter: LlmAdapter,
  p: JsonRequest<T>,
): Promise<T> {
  const startedAt = Date.now()
  const log = (data: { success: boolean; errorCode?: string; tokens?: LlmUsage }) =>
    prisma.llmUsageLog.create({
      data: {
        userId: p.userId,
        provider: adapter.provider,
        model: adapter.model,
        purpose: 'DAILY_GEN',
        latencyMs: Date.now() - startedAt,
        success: data.success,
        errorCode: data.errorCode,
        promptTokens: data.tokens?.promptTokens,
        completionTokens: data.tokens?.completionTokens,
      },
    })
  let reply: LlmCompletionOutput
  try {
    reply = await adapter.complete(p.input)
  } catch (err) {
    if (!(err instanceof LlmRequestError)) throw err
    if (!err.code.startsWith('MANAGED_LLM_')) {
      await log({ success: false, errorCode: err.code, tokens: err.usage })
    }
    throw err
  }
  let json: unknown
  try {
    json = extractJson(reply.content)
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err
    await log({ success: false, errorCode: 'LLM_INVALID_RESPONSE', tokens: reply })
    throw new UnreadableLlmJsonError(reply)
  }
  const parsed = p.schema.safeParse(json)
  if (!parsed.success) {
    await log({ success: false, errorCode: 'LLM_INVALID_RESPONSE', tokens: reply })
    // A malformed envelope already qualified for one JSON retry.
    if (!json || typeof json !== 'object' || !('words' in json) || !Array.isArray(json.words)) {
      throw new UnreadableLlmJsonError(reply)
    }
    throw new LlmRequestError(424, 'LLM_INVALID_RESPONSE', reply)
  }
  await log({ success: true, tokens: reply })
  return parsed.data
}

// Brand-new card: card + CardTranslation + examples + their translations, all tied to the
// user's native language.
function createCard(
  prisma: PrismaClient,
  settings: SettingsWithLanguages,
  provider: LlmProvider,
  item: WordItem,
): Promise<VocabularyCard> {
  const nativeLang = settings.nativeLanguageCode
  return prisma.vocabularyCard.create({
    data: {
      languageCode: settings.targetLanguageCode,
      lemma: item.lemma,
      partOfSpeech: item.pos ?? null,
      gender: item.gender ?? null,
      ipa: item.ipa ?? null,
      cefrLevel: settings.cefrLevel,
      sourceProvider: provider,
      translations: {
        create: [{ nativeLanguageCode: nativeLang, translation: item.translation }],
      },
      examples: {
        create: item.sentences.map((s, idx) => ({
          text: s.text,
          orderIndex: idx,
          cefrLevel: settings.cefrLevel,
          translations: {
            create: [{ nativeLanguageCode: nativeLang, translation: s.translation }],
          },
        })),
      },
    },
  })
}

// Card exists globally: make sure this user's native language has a card translation, and
// that this CEFR level has examples (with a native translation) instead of another level's.
async function backfillCard(
  prisma: PrismaClient,
  settings: SettingsWithLanguages,
  card: VocabularyCard,
  item: WordItem,
): Promise<VocabularyCard> {
  await prisma.$transaction(
    async (tx) => {
      const nativeLang = settings.nativeLanguageCode
      await tx.cardTranslation.upsert({
        where: { cardId_nativeLanguageCode: { cardId: card.id, nativeLanguageCode: nativeLang } },
        update: {},
        create: { cardId: card.id, nativeLanguageCode: nativeLang, translation: item.translation },
      })

      const existingAtLevel = await tx.exampleSentence.findMany({
        where: { cardId: card.id, cefrLevel: settings.cefrLevel },
        select: { id: true, text: true },
      })
      if (existingAtLevel.length === 0) {
        for (let idx = 0; idx < item.sentences.length; idx++) {
          const s = item.sentences[idx]!
          await tx.exampleSentence.create({
            data: {
              cardId: card.id,
              text: s.text,
              orderIndex: idx,
              cefrLevel: settings.cefrLevel,
              translations: {
                create: [{ nativeLanguageCode: nativeLang, translation: s.translation }],
              },
            },
          })
        }
      } else {
        for (const example of existingAtLevel) {
          const s = item.sentences.find((sentence) => sentence.text === example.text)
          if (!s) continue
          const exampleId = example.id
          await tx.exampleSentenceTranslation.upsert({
            where: { exampleId_nativeLanguageCode: { exampleId, nativeLanguageCode: nativeLang } },
            update: {},
            create: { exampleId, nativeLanguageCode: nativeLang, translation: s.translation },
          })
        }
      }
    },
    { isolationLevel: 'Serializable' },
  )
  return card
}

// Uniform draw from every match: ids are cheap to load, and an unordered `take` would only
// ever see whichever rows the table happens to return first.
async function pickRandomCards(
  prisma: PrismaClient,
  where: Prisma.VocabularyCardWhereInput,
  n: number,
): Promise<VocabularyCard[]> {
  const matches = await prisma.vocabularyCard.findMany({ where, select: { id: true } })
  const ids = shuffle(matches)
    .slice(0, n)
    .map((c) => c.id)
  if (!ids.length) return []
  return prisma.vocabularyCard.findMany({ where: { id: { in: ids } } })
}

function shuffle<T>(arr: T[]): T[] {
  const a = arr.slice()
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[a[i], a[j]] = [a[j]!, a[i]!]
  }
  return a
}

function toDateOnly(d: Date): string {
  return d.toISOString().slice(0, 10)
}

function dateOnlyDate(s: string): Date {
  return new Date(`${s}T00:00:00.000Z`)
}
