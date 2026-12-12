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
import { pruneExamples } from '@/shared/audio/pruneExamples.js'
import { acquireLock } from '@/shared/lock/redisLock.js'
import {
  otherGenderForm,
  PARTS_OF_SPEECH_WITH_GENDER_FORMS,
} from '@/shared/languages/genderForms.js'
import { extractJson } from '@/shared/llm/json.js'
import {
  getAdapterForUser,
  type LlmAdapter,
  type LlmCompletionInput,
  type LlmCompletionOutput,
} from '@/shared/llm/llmClient.js'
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
import { generationDateFor, localHourFor } from '@/shared/time/localDay.js'

export interface GenerateForUserInput {
  userId: string
  /** From `generationDateFor`: the user's local date as UTC midnight, not an instant. */
  generationDate: Date
  /**
   * A forced regenerate: today's existing deck is replaced, but only once the new one is ready,
   * so a failed run leaves the old deck as it was. Its cards are never re-picked.
   */
  replace?: boolean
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

/** Local hour at which a user's daily deck is generated ahead of time. */
const FANOUT_LOCAL_HOUR = 4
/** Jobs are spread over this window so they don't all hit the LLMs at once. */
const FANOUT_JITTER_MS = 10 * 60000

/** Daily jobs run while nobody watches, so a failed one is retried a few times, spread out. */
const AUTOMATIC_JOB_ATTEMPTS = 3
const AUTOMATIC_JOB_BACKOFF_MS = 5 * 60000

export interface DailyJobQueue {
  add(
    name: string,
    data: { userId: string; generationDate: string; automatic: true },
    opts: { delay: number; attempts: number; backoff: { type: 'exponential'; delay: number } },
  ): Promise<unknown>
}

/**
 * Whether a failed job of the daily fan-out will be run again. A job a person started is never
 * retried this way: the page asks them. Final failures must be reported, so they don't count.
 */
export function isAutomaticRetryPending(job: {
  data: { automatic?: boolean }
  attemptsMade: number
  opts: { attempts?: number }
}): boolean {
  return job.data.automatic === true && job.attemptsMade + 1 < (job.opts.attempts ?? 1)
}

export interface FanoutScheduleQueue {
  upsertJobScheduler(
    key: string,
    repeat: { pattern: string },
    template: { name: string },
  ): Promise<unknown>
  getJobSchedulers(): Promise<{ key: string }[]>
  removeJobScheduler(key: string): Promise<unknown>
}

const DAILY_FANOUT_SCHEDULE = 'daily-fanout'

/**
 * Registers the hourly fan-out and removes every other schedule on its queue: Redis keeps them
 * across deploys, and a left-over one fans out a second time.
 */
export async function scheduleDailyFanout(queue: FanoutScheduleQueue): Promise<void> {
  await queue.upsertJobScheduler(
    DAILY_FANOUT_SCHEDULE,
    { pattern: '0 * * * *' },
    { name: 'fanOutDaily' },
  )
  for (const { key } of await queue.getJobSchedulers()) {
    if (key !== DAILY_FANOUT_SCHEDULE) await queue.removeJobScheduler(key)
  }
}

/** Queues today's deck for every user whose local time is in the fan-out hour. */
export async function fanOutDailyGeneration(
  prisma: PrismaClient,
  queue: DailyJobQueue,
  now: Date,
): Promise<number> {
  const users = await prisma.user.findMany({
    where: { deletedAt: null, settings: { is: { targetLanguage: { is: { enabled: true } } } } },
    include: { settings: true },
  })
  let enqueued = 0
  for (const user of users) {
    if (localHourFor(user.timezone, now) !== FANOUT_LOCAL_HOUR) continue
    const generationDate = generationDateFor(user.timezone, now)
    const existing = await prisma.dailyGenerationLog.findUnique({
      where: {
        userId_generationDate_languageCode: {
          userId: user.id,
          generationDate,
          languageCode: user.settings!.targetLanguageCode,
        },
      },
    })
    if (existing) continue
    await queue.add(
      'generateForUser',
      { userId: user.id, generationDate: generationDate.toISOString(), automatic: true },
      {
        delay: Math.floor(Math.random() * FANOUT_JITTER_MS),
        attempts: AUTOMATIC_JOB_ATTEMPTS,
        backoff: { type: 'exponential', delay: AUTOMATIC_JOB_BACKOFF_MS },
      },
    )
    enqueued++
  }
  return enqueued
}

export async function generateForUser(
  prisma: PrismaClient,
  redis: Redis,
  input: GenerateForUserInput,
): Promise<GenerateResult> {
  const { userId } = input
  const dateOnly = toDateOnly(input.generationDate)

  const settings = await prisma.userSettings.findUnique({
    where: { userId },
    include: { targetLanguage: true, nativeLanguage: true },
  })
  if (!settings) throw new Error('User settings not found')
  if (!settings.targetLanguage.enabled) throw new Error('Target language disabled')

  // Idempotency: DB unique constraint + short Redis lock
  const lockKey = `lock:daily:${userId}:${dateOnly}:${settings.targetLanguageCode}`
  const lock = await acquireLock(redis, lockKey, LOCK_TTL_SECONDS)
  if (!lock) {
    // Another worker has it — wait for them and return their result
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
      return {
        cardIds: existing.cardIds,
        createdNew: 0,
        reusedExisting: existing.cardIds.length,
        provider: existing.provider,
      }
    }
    throw new Error('Daily generation in progress; try again shortly')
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
    if (alreadyDone && !input.replace) {
      return {
        cardIds: alreadyDone.cardIds,
        createdNew: 0,
        reusedExisting: alreadyDone.cardIds.length,
        provider: alreadyDone.provider,
      }
    }
    const replaced = input.replace ? alreadyDone : null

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
    const pickedFromPool = selected.length
    let usedProvider: LlmProvider | null = null
    let rejectedLemmas: string[] = []

    // 2. If short, ask the LLM for new words
    if (needed > 0) {
      if (!settings.preferredLlmProvider) {
        throw new Error('LLM provider not configured for user')
      }
      usedProvider = settings.preferredLlmProvider

      const rejected = await fillFromLlm(prisma, {
        userId,
        settings,
        provider: settings.preferredLlmProvider,
        selected,
        target: settings.dailyNewCount,
        skipCardIds: new Set([...existingStateIds, ...excludeCardIds]),
        avoidLemmas: await recentRejectedLemmas(redis, userId),
      })
      await rememberRejectedLemmas(redis, userId, rejected)
      const reported = rejected.slice(0, MAX_LEARNED_WORDS_SHOWN)
      // An empty log would make /generate/today answer "already-done" for the rest of the day.
      if (selected.length === 0) throw new NoNewWordsError(reported)
      if (selected.length < settings.dailyNewCount) rejectedLemmas = reported
    }

    // 3. Create UserCardState (NEW) + DailyGenerationLog atomically
    const finalCardIds = selected.map((c) => c.id)
    const now = new Date()
    await prisma.$transaction(async (tx) => {
      if (replaced) {
        // Unreviewed cards of the old deck go; reviewed ones (LEARNING/REVIEW/...) keep their progress.
        await tx.userCardState.deleteMany({
          where: { userId, cardId: { in: replaced.cardIds }, state: 'NEW' },
        })
        await tx.dailyGenerationLog.delete({ where: { id: replaced.id } })
      }
      for (const cardId of finalCardIds) {
        await tx.userCardState.upsert({
          where: { userId_cardId: { userId, cardId } },
          update: {},
          create: {
            userId,
            cardId,
            due: now,
            state: 'NEW',
          },
        })
      }
      await tx.dailyGenerationLog.create({
        data: {
          userId,
          generationDate: dateOnlyDate(dateOnly),
          languageCode: settings.targetLanguageCode,
          cefrLevel: settings.cefrLevel,
          cardIds: finalCardIds,
          provider: usedProvider,
        },
      })
    })

    // Invalidate due-card cache
    await invalidateDueCards(redis, userId)

    return {
      cardIds: finalCardIds,
      createdNew: selected.length - pickedFromPool,
      reusedExisting: pickedFromPool,
      provider: usedProvider,
      rejectedLemmas,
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

  const settings = await prisma.userSettings.findUnique({
    where: { userId },
    include: { targetLanguage: true, nativeLanguage: true },
  })
  if (!settings) throw new Error('User settings not found')

  // Separate lock key from the main daily lock so this doesn't collide with
  // a concurrent force-regenerate.
  const lockKey = `lock:additional:${userId}:${dateOnly}:${settings.targetLanguageCode}`
  const lock = await acquireLock(redis, lockKey, LOCK_TTL_SECONDS)
  if (!lock) throw new Error('Another "more words" job is already running')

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
        id: { notIn: Array.from(existingStateIds) },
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
    const pickedFromPool = selected.length
    let usedProvider: LlmProvider | null = existingLog.provider
    let rejectedLemmas: string[] = []

    if (needed > 0) {
      if (!settings.preferredLlmProvider) {
        throw new Error('LLM provider not configured for user')
      }
      usedProvider = settings.preferredLlmProvider

      const rejected = await fillFromLlm(prisma, {
        userId,
        settings,
        provider: settings.preferredLlmProvider,
        selected,
        target: count,
        skipCardIds: existingStateIds,
        avoidLemmas: await recentRejectedLemmas(redis, userId),
      })
      await rememberRejectedLemmas(redis, userId, rejected)
      const reported = rejected.slice(0, MAX_LEARNED_WORDS_SHOWN)
      if (selected.length === 0) throw new NoNewWordsError(reported)
      if (selected.length < count) rejectedLemmas = reported
    }

    const addedCardIds = selected.map((c) => c.id).filter((id) => !existingLog.cardIds.includes(id))
    const now = new Date()

    await prisma.$transaction(async (tx) => {
      for (const cardId of addedCardIds) {
        await tx.userCardState.upsert({
          where: { userId_cardId: { userId, cardId } },
          update: {},
          create: { userId, cardId, due: now, state: 'NEW' },
        })
      }
      await tx.dailyGenerationLog.update({
        where: { id: existingLog.id },
        data: {
          cardIds: { set: [...existingLog.cardIds, ...addedCardIds] },
          provider: usedProvider,
        },
      })
    })

    await invalidateDueCards(redis, userId)

    return {
      cardIds: addedCardIds,
      createdNew: selected.length - pickedFromPool,
      reusedExisting: pickedFromPool,
      provider: usedProvider,
      rejectedLemmas,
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
  provider: LlmProvider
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
async function fillFromLlm(prisma: PrismaClient, input: FillFromLlmInput): Promise<string[]> {
  const { userId, settings, selected, target, skipCardIds } = input
  const adapter = await getAdapterForUser(
    prisma,
    userId,
    input.provider,
    settings.preferredLlmModel,
  )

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

  for (const isFollowUp of [false, true]) {
    const needed = target - selected.length
    if (needed <= 0) break

    const picked: CandidateWord[] = []
    let items: WordItem[]
    try {
      const candidates = await requestCandidates(prisma, adapter, {
        ...request,
        count: Math.max(MIN_CANDIDATE_WORDS, needed * CANDIDATE_WORDS_PER_NEW_WORD),
        avoidLemmas,
      })
      for (const word of candidates) {
        if (picked.length >= needed) break
        // An article alone is not worth a card.
        if (word.pos === 'ARTICLE') continue
        if (picked.some((p) => p.lemma === word.lemma && p.pos === word.pos)) continue
        if (picked.some((p) => genderPairOf(p) === word.lemma)) continue
        const existing = await findCard(word)
        if ((existing && isTaken(existing)) || (await hasOtherForm(word))) {
          allRejected.add(word.lemma)
        } else picked.push(word)
      }
      avoidLemmas = [...new Set([...avoidLemmas, ...allRejected, ...picked.map((w) => w.lemma)])]
      if (!picked.length) continue
      items = await requestEntries(prisma, adapter, { ...request, words: picked })
    } catch (err) {
      // A failed follow-up must not discard the cards the first round already secured.
      if (isFollowUp && selected.length > 0) break
      throw err
    }

    for (const item of items) {
      // The LLM may not write up exactly what was picked, so each entry is checked again.
      if (item.pos === 'ARTICLE') continue
      if (await hasOtherForm(item)) {
        allRejected.add(item.lemma)
        continue
      }
      const { card, isNew } = await findOrCreateCard(item)
      if (!isNew && isTaken(card)) {
        allRejected.add(item.lemma)
        continue
      }
      selected.push(isNew ? card : await backfillCard(prisma, settings, card, item))
      if (selected.length >= target) break
    }
  }
  return [...allRejected]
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
  const input = { ...prompt, jsonSchema: CANDIDATE_WORDS_JSON_SCHEMA }
  return (await requestJson(prisma, adapter, { userId: p.userId, input, schema })).words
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
    if (!(err instanceof SyntaxError)) throw err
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
  const log = (data: { success: boolean; errorCode?: string; tokens?: LlmCompletionOutput }) =>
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
  // A reply that cannot be read was still generated, and billed, by the provider.
  let reply: LlmCompletionOutput | undefined
  try {
    reply = await adapter.complete(p.input)
    const parsed = p.schema.safeParse(extractJson(reply.content))
    if (!parsed.success) throw new SyntaxError('LLM returned invalid JSON shape')
    await log({ success: true, tokens: reply })
    return parsed.data
  } catch (err) {
    await log({
      success: false,
      errorCode: err instanceof Error ? err.message : 'unknown',
      tokens: reply,
    })
    throw err
  }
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
  const nativeLang = settings.nativeLanguageCode
  await prisma.cardTranslation.upsert({
    where: { cardId_nativeLanguageCode: { cardId: card.id, nativeLanguageCode: nativeLang } },
    update: {},
    create: { cardId: card.id, nativeLanguageCode: nativeLang, translation: item.translation },
  })

  const existingAtLevel = await prisma.exampleSentence.findMany({
    where: { cardId: card.id, cefrLevel: settings.cefrLevel },
    select: { id: true },
  })
  if (existingAtLevel.length === 0) {
    for (let idx = 0; idx < item.sentences.length; idx++) {
      const s = item.sentences[idx]!
      await prisma.exampleSentence.create({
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
    await pruneExamples(prisma, card.id, settings.cefrLevel)
  } else {
    for (let idx = 0; idx < existingAtLevel.length && idx < item.sentences.length; idx++) {
      const exampleId = existingAtLevel[idx]!.id
      const s = item.sentences[idx]!
      await prisma.exampleSentenceTranslation.upsert({
        where: { exampleId_nativeLanguageCode: { exampleId, nativeLanguageCode: nativeLang } },
        update: {},
        create: { exampleId, nativeLanguageCode: nativeLang, translation: s.translation },
      })
    }
  }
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
