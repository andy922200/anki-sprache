import { randomUUID } from 'node:crypto'
import { PrismaPg } from '@prisma/adapter-pg'
import { Queue, QueueEvents, Worker } from 'bullmq'
import { Redis } from 'ioredis'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { PrismaClient } from '@/generated/prisma/client.js'
import {
  CANDIDATE_WORDS_JSON_SCHEMA,
  WORD_ENTRIES_JSON_SCHEMA,
} from '@/shared/llm/prompts/dailyWords.js'
import { generationDateFor } from '@/shared/time/localDay.js'

const { getManagedLlmAdapter } = vi.hoisted(() => ({ getManagedLlmAdapter: vi.fn() }))
vi.mock('@/shared/llm/managed-llm.js', () => ({ getManagedLlmAdapter }))
const { generateForUser, generateAdditionalForUser } = await import('../generation.service.js')

const dbUrl = process.env.PHASE2_DATABASE_TEST_URL
const redisUrl = process.env.PHASE2_REDIS_TEST_URL
for (const url of [dbUrl, redisUrl]) {
  if (url && new URL(url).hostname !== '127.0.0.1') throw new Error('Loopback fixture required')
}

describe.skipIf(!dbUrl || !redisUrl)('Phase 2 with actual PostgreSQL and Redis', () => {
  let db: PrismaClient
  let redis: Redis
  const languageCode = `phase2-${randomUUID()}`
  const nativeLanguageCode = 'zh-TW'
  const generationDate = generationDateFor('UTC', new Date())
  const stateData = () => ({ due: new Date(), state: 'NEW' as const })
  const deckFor = (userId: string) =>
    db.dailyGenerationLog.findUniqueOrThrow({
      where: { userId_generationDate_languageCode: { userId, generationDate, languageCode } },
    })
  const newUser = async () =>
    (
      await db.user.create({
        data: {
          email: `${randomUUID()}@phase2.test`,
          displayName: 'Phase 2 fixture',
          settings: {
            create: { targetLanguageCode: languageCode, nativeLanguageCode, dailyNewCount: 2 },
          },
        },
      })
    ).id
  const newCard = async () =>
    (
      await db.vocabularyCard.create({
        data: {
          languageCode,
          lemma: randomUUID(),
          cefrLevel: 'A1',
          translations: { create: { nativeLanguageCode, translation: '詞條' } },
          examples: {
            create: {
              text: 'Example.',
              translations: { create: { nativeLanguageCode, translation: '例句' } },
            },
          },
        },
      })
    ).id
  const contextFor = (baseDeck: { id: string; cardIds: string[] } | null) => ({
    languageCode,
    nativeLanguageCode,
    cefrLevel: 'A1',
    baseDeck,
    resultLogId: `gen-${randomUUID()}`,
  })

  beforeAll(async () => {
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: dbUrl }) })
    redis = new Redis(redisUrl!)
    await db.language.upsert({
      where: { code: nativeLanguageCode },
      create: { code: nativeLanguageCode, name: 'Chinese', nativeName: '繁體中文' },
      update: {},
    })
    await db.language.create({
      data: { code: languageCode, name: 'Fixture', nativeName: 'Fixture' },
    })
    await Promise.all(Array.from({ length: 9 }, () => newCard()))
  })
  afterAll(async () => {
    await db?.$disconnect()
    await redis?.quit()
  })

  it.each(['daily', 'force', 'additional'] as const)(
    'does not write twice when %s retries after a failed cache invalidation (shared pool)',
    async (action) => {
      const userId = await newUser()
      vi.clearAllMocks()
      const originalContext = contextFor(null)
      if (action !== 'daily')
        await generateForUser(db, redis, { userId, generationDate, context: originalContext })
      const baseDeck = action === 'daily' ? null : await deckFor(userId)
      const context = contextFor(baseDeck)
      const apply = () =>
        action === 'additional'
          ? generateAdditionalForUser(db, redis, { userId, generationDate, count: 2, context })
          : generateForUser(db, redis, {
              userId,
              generationDate,
              replace: action === 'force',
              context,
            })

      const invalidation = vi
        .spyOn(redis, 'incr')
        .mockRejectedValueOnce(new Error('fixture Redis timeout'))
      const connection = { url: redisUrl! }
      const name = `phase2-retry-${randomUUID()}`
      const queue = new Queue(name, { connection })
      const events = new QueueEvents(name, { connection })
      const afterCommit = vi.fn(async () => ({
        deck: await deckFor(userId),
        assigned: await db.userCardState.count({ where: { userId } }),
      }))
      const worker = new Worker(
        name,
        async (job) => {
          if (job.attemptsMade === 1) await afterCommit()
          return apply()
        },
        { connection },
      )
      try {
        await events.waitUntilReady()
        const queued = await queue.add('generation', {}, { attempts: 2 })
        await expect(queued.waitUntilFinished(events, 6000)).resolves.toMatchObject({
          replayed: true,
        })
        expect(afterCommit).toHaveBeenCalledOnce()
        const committed = await afterCommit.mock.results[0]?.value
        const current = await deckFor(userId)
        expect(current.cardIds).toHaveLength(action === 'additional' ? 4 : 2)
        expect(current).toEqual(committed?.deck)
        expect(await db.userCardState.count({ where: { userId } })).toBe(committed?.assigned)
        expect((await queue.getJob(queued.id!))?.attemptsMade).toBe(2)
      } finally {
        invalidation.mockRestore()
        await worker.close()
        await events.close()
        await queue.close()
      }
      expect(getManagedLlmAdapter).not.toHaveBeenCalled()
    },
  )

  // The shared pool above always satisfies the deck, so the LLM is never needed there. Each case
  // here has a language with no cards, so the first run must pay for material and a retry must not.
  it.each(['daily', 'force', 'additional'] as const)(
    'does not ask the LLM again when %s retries after its deck was committed',
    async (action) => {
      const language = `phase2-llm-${randomUUID()}`
      await db.language.create({ data: { code: language, name: 'Fixture', nativeName: 'Fixture' } })
      const user = await db.user.create({
        data: {
          email: `${randomUUID()}@phase2.test`,
          displayName: 'Phase 2 fixture',
          settings: {
            create: { targetLanguageCode: language, nativeLanguageCode, dailyNewCount: 2 },
          },
        },
      })
      const userId = user.id
      const issued: string[] = []
      const complete = vi.fn(async (input: { jsonSchema?: object; user: string }) => {
        let words: unknown[]
        if (input.jsonSchema === CANDIDATE_WORDS_JSON_SCHEMA) {
          const fresh = Array.from({ length: 6 }, () => `w${randomUUID().slice(0, 8)}`)
          issued.push(...fresh)
          words = fresh.map((lemma) => ({ lemma, pos: 'NOUN' }))
        } else {
          expect(input.jsonSchema).toBe(WORD_ENTRIES_JSON_SCHEMA)
          words = issued
            .filter((lemma) => input.user.includes(lemma))
            .map((lemma) => ({
              lemma,
              pos: 'NOUN',
              translation: '詞條',
              sentences: [{ text: `Das ist ${lemma}.`, translation: '例句' }],
            }))
        }
        return { content: JSON.stringify({ words }), promptTokens: 1, completionTokens: 1 }
      })
      getManagedLlmAdapter.mockReturnValue({ provider: 'OPENAI', model: 'fixture', complete })
      const ctx = (baseDeck: { id: string; cardIds: string[] } | null) => ({
        languageCode: language,
        nativeLanguageCode,
        cefrLevel: 'A1',
        baseDeck,
        resultLogId: `gen-${randomUUID()}`,
      })
      const deck = () =>
        db.dailyGenerationLog.findUniqueOrThrow({
          where: {
            userId_generationDate_languageCode: {
              userId,
              generationDate,
              languageCode: language,
            },
          },
        })
      if (action !== 'daily') {
        await generateForUser(db, redis, { userId, generationDate, context: ctx(null) })
      }
      const baseDeck = action === 'daily' ? null : await deck()
      const context = ctx(baseDeck)
      const apply = () =>
        action === 'additional'
          ? generateAdditionalForUser(db, redis, { userId, generationDate, count: 2, context })
          : generateForUser(db, redis, {
              userId,
              generationDate,
              replace: action === 'force',
              context,
            })

      const callsBeforeJob = complete.mock.calls.length
      const invalidation = vi
        .spyOn(redis, 'incr')
        .mockRejectedValueOnce(new Error('fixture Redis timeout'))
      const connection = { url: redisUrl! }
      const name = `phase2-llm-retry-${randomUUID()}`
      const queue = new Queue(name, { connection })
      const events = new QueueEvents(name, { connection })
      const seenAtRetry = vi.fn(async () => ({
        calls: complete.mock.calls.length,
        deck: await deck(),
        states: await db.userCardState.findMany({
          where: { userId },
          orderBy: { cardId: 'asc' },
        }),
      }))
      const worker = new Worker(
        name,
        async (job) => {
          if (job.attemptsMade === 1) await seenAtRetry()
          return apply()
        },
        { connection },
      )
      try {
        await events.waitUntilReady()
        const queued = await queue.add('generation', {}, { attempts: 2 })
        await expect(queued.waitUntilFinished(events, 8000)).resolves.toMatchObject({
          replayed: true,
        })
        expect(seenAtRetry).toHaveBeenCalledOnce()
        const atRetry = await seenAtRetry.mock.results[0]?.value
        // The first run really did buy material and commit it before the failure.
        expect(atRetry?.calls).toBeGreaterThan(callsBeforeJob)
        // The retry changed nothing and asked for nothing.
        expect(complete.mock.calls.length).toBe(atRetry?.calls)
        const after = await deck()
        expect(after).toEqual(atRetry?.deck)
        expect(after.cardIds).toHaveLength(action === 'additional' ? 4 : 2)
        expect(new Set(after.cardIds).size).toBe(after.cardIds.length)
        expect(
          await db.userCardState.findMany({ where: { userId }, orderBy: { cardId: 'asc' } }),
        ).toEqual(atRetry?.states)
        expect((await queue.getJob(queued.id!))?.attemptsMade).toBe(2)
      } finally {
        invalidation.mockRestore()
        getManagedLlmAdapter.mockReset()
        await worker.close()
        await events.close()
        await queue.close()
      }
    },
  )

  it('coalesces simultaneous daily work on the existing deck', async () => {
    const userId = await newUser()
    const base = { userId, generationDate, context: contextFor(null) }
    const runs = await Promise.allSettled([
      generateForUser(db, redis, base),
      generateForUser(db, redis, base),
    ])
    expect(runs.some((run) => run.status === 'fulfilled')).toBe(true)
    const saved = await deckFor(userId)
    await expect(generateForUser(db, redis, base)).resolves.toMatchObject({
      cardIds: saved.cardIds,
      replayed: true,
    })
    expect(await db.userCardState.count({ where: { userId } })).toBe(2)
    expect(await db.dailyGenerationLog.count({ where: { userId } })).toBe(1)
  })

  it('waits for a concurrent review and preserves reviewed states and their history during Force', async () => {
    const userId = await newUser()
    const cardIds = [await newCard(), await newCard()]
    const ids = await Promise.all(
      cardIds.map(
        async (cardId) =>
          (
            await db.userCardState.create({
              data: { userId, cardId, ...stateData() },
            })
          ).id,
      ),
    )
    const [stateId, oldStateId] = ids
    const priorReview = {
      userId,
      rating: 'GOOD' as const,
      mode: 'FLIP' as const,
      stabilityBefore: 0,
      stabilityAfter: 1,
      difficultyBefore: 0,
      difficultyAfter: 1,
      stateBefore: 'NEW' as const,
      stateAfter: 'LEARNING' as const,
    }
    // A legacy NEW row with history must also survive a force run.
    await db.reviewLog.create({
      data: { ...priorReview, cardId: cardIds[1]!, userCardStateId: oldStateId! },
    })
    const deck = await db.dailyGenerationLog.create({
      data: { userId, generationDate, languageCode, cefrLevel: 'A1', cardIds },
    })
    let unlockReview = () => {}
    let reviewUpdated = () => {}
    const reviewGate = new Promise<void>((resolve) => {
      unlockReview = resolve
    })
    const updated = new Promise<void>((resolve) => {
      reviewUpdated = resolve
    })
    const review = db.$transaction(async (tx) => {
      await tx.userCardState.update({
        where: { id: stateId },
        data: { state: 'LEARNING', reps: 1, lastReview: new Date() },
      })
      reviewUpdated()
      await reviewGate
      await tx.reviewLog.create({
        data: { ...priorReview, cardId: cardIds[0]!, userCardStateId: stateId! },
      })
    })
    await updated
    const force = generateForUser(db, redis, {
      userId,
      generationDate,
      replace: true,
      context: contextFor(deck),
    })
    try {
      // Force must reach PostgreSQL and wait behind the review's row lock.
      await vi.waitFor(
        async () => {
          const waits = await db.$queryRaw<{ waiting: boolean }[]>`
          SELECT EXISTS (SELECT 1 FROM pg_stat_activity
            WHERE wait_event_type = 'Lock' AND query LIKE 'DELETE%UserCardState%') AS waiting
        `
          expect(waits[0]?.waiting).toBe(true)
        },
        { timeout: 2500 },
      )
    } finally {
      unlockReview()
      await Promise.allSettled([review, force])
    }
    await expect(review).resolves.toBeUndefined()
    await expect(force).resolves.toMatchObject({ cardIds: expect.any(Array) })
    expect((await deckFor(userId)).cardIds).not.toEqual(cardIds)
    expect(await db.reviewLog.count({ where: { userId } })).toBe(2)
    expect(await db.userCardState.findUnique({ where: { id: stateId } })).toMatchObject({
      reps: 1,
      state: 'LEARNING',
    })
    expect(await db.userCardState.findUnique({ where: { id: oldStateId } })).toMatchObject({
      state: 'NEW',
    })
  })
})
