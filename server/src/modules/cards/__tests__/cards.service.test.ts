import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Env } from '@/config/env.config.js'
import type { PrismaClient } from '@/generated/prisma/client.js'
import type { Redis } from 'ioredis'
import { RELEASE_SCRIPT } from '@/shared/lock/redisLock.js'

const { env, getManagedLlmAdapter } = vi.hoisted(() => ({
  env: { managedLlm: undefined } as Pick<Env, 'managedLlm'>,
  getManagedLlmAdapter: vi.fn(() => {
    return { provider: 'OPENAI', model: 'test-model', complete }
  }),
}))
vi.mock('@/config/env.config.js', () => ({ env }))
vi.mock('@/shared/llm/managed-llm.js', () => ({ getManagedLlmAdapter }))

// Plain function (not vi.fn): vitest's settled-result tracking leaves rejected mock promises unhandled.
const calls: unknown[] = []
let impl: (input: unknown) => Promise<unknown> = async () => ({})
const complete = (input: unknown) => {
  calls.push(input)
  return impl(input)
}
const { ensureCardExamples } = await import('../cards.service.js')
const { toLlmRequestError, LlmRequestError } = await import('@/shared/llm/errors.js')

interface FakeExample {
  id: string
  text: string
  cefrLevel: string
  translations: { id: string }[]
}

// The lock is released with the token it was taken with, never by a bare delete.
function expectLockReleased(
  redis: { set: { mock: { calls: unknown[][] } }; eval: unknown },
  key: string,
) {
  const token = redis.set.mock.calls[0]?.[1]
  expect(token).toEqual(expect.any(String))
  expect(redis.eval).toHaveBeenCalledWith(RELEASE_SCRIPT, 1, key, token)
}

function setup(opts: {
  translations?: string[]
  examples?: FakeExample[]
  target?: { code: string; name: string }
  native?: { code: string; name: string }
}) {
  const card = {
    lemma: 'Haus',
    partOfSpeech: 'NOUN',
    translations: (opts.translations ?? ['en-US']).map((nativeLanguageCode) => ({
      translation: 'house',
      nativeLanguageCode,
    })),
    examples: opts.examples ?? [],
  }
  const created: unknown[] = []
  const usage: { success: boolean; errorCode?: string }[] = []
  const tx = {
    vocabularyCard: { findUniqueOrThrow: vi.fn(async () => card) },
    cardTranslation: { upsert: vi.fn() },
    exampleSentence: { create: vi.fn(async (a: unknown) => created.push(a)) },
    exampleSentenceTranslation: { upsert: vi.fn() },
  }
  const prisma = {
    userSettings: {
      findUniqueOrThrow: vi.fn(async () => ({
        cefrLevel: 'B1',
        nativeLanguageCode: opts.native?.code ?? 'en-US',
        preferredLlmProvider: 'OPENAI',
        preferredLlmModel: null,
        targetLanguageCode: opts.target?.code ?? 'de-DE',
        targetLanguage: { name: opts.target?.name ?? 'German' },
        nativeLanguage: { name: opts.native?.name ?? 'English' },
      })),
    },
    vocabularyCard: { findUniqueOrThrow: vi.fn(async () => card) },
    userCardState: {
      findUnique: vi.fn<() => Promise<{ id: string } | null>>(async () => ({ id: 'state' })),
    },
    llmUsageLog: {
      create: vi.fn(async ({ data }: { data: (typeof usage)[number] }) => usage.push(data)),
    },
    $transaction: vi.fn(async (cb: (t: typeof tx) => Promise<void>) => cb(tx)),
  }
  const redis = {
    set: vi.fn(async () => 'OK'),
    eval: vi.fn(async () => 1),
    del: vi.fn(),
    incr: vi.fn(),
  }
  const run = () =>
    ensureCardExamples(prisma as unknown as PrismaClient, redis as unknown as Redis, 'u1', 'c1')
  return { run, prisma, redis, created, usage, tx }
}

const generated = {
  content: JSON.stringify({
    newExamples: [
      { text: 'Das Haus ist groß.', translation: 'The house is big.' },
      { text: 'Wir kaufen ein Haus.', translation: 'We are buying a house.' },
    ],
  }),
  promptTokens: 10,
  completionTokens: 20,
}

describe('ensureCardExamples', () => {
  beforeEach(() => {
    calls.length = 0
    impl = async () => ({})
  })

  afterEach(() => {
    env.managedLlm = undefined
    getManagedLlmAdapter.mockClear()
  })

  it.each([false, true])(
    'uses the Managed Adapter for missing examples (fixture flag: %s)',
    async (configured) => {
      if (configured)
        env.managedLlm = {
          provider: 'GOOGLE',
          model: 'change-me-managed-model',
          apiKey: 'change-me-managed-key',
          dailyRequestLimit: 10,
        }
      impl = async () => generated
      const { run, prisma, usage } = setup({ examples: [] })

      await run()

      expect(prisma.userCardState.findUnique).toHaveBeenCalledWith({
        where: { userId_cardId: { userId: 'u1', cardId: 'c1' } },
        select: { id: true },
      })
      expect(usage).toEqual([
        expect.objectContaining({
          provider: 'OPENAI',
          model: 'test-model',
          purpose: 'EXAMPLE_REGEN',
        }),
      ])
      expect(getManagedLlmAdapter).toHaveBeenCalledTimes(1)
    },
  )

  it('refuses paid work on a card outside the learner’s collection', async () => {
    const { run, prisma, redis } = setup({ examples: [] })
    prisma.userCardState.findUnique.mockResolvedValue(null)
    await expect(run()).rejects.toMatchObject({ statusCode: 403, code: 'EXAMPLES_ACCESS_DENIED' })
    expect(redis.set).not.toHaveBeenCalled()
    expect(getManagedLlmAdapter).not.toHaveBeenCalled()
  })

  it('skips the LLM when the card is complete for the requester', async () => {
    const { run, redis } = setup({
      examples: [{ id: 'e1', text: 'x', cefrLevel: 'B1', translations: [{ id: 't1' }] }],
    })
    await run()
    expect(calls).toHaveLength(0)
    expect(redis.set).not.toHaveBeenCalled()
  })

  it('treats examples at another level as missing and generates once, failing fast', async () => {
    impl = async () => generated
    const { run, created, usage, redis } = setup({
      examples: [{ id: 'e1', text: 'x', cefrLevel: 'A2', translations: [{ id: 't1' }] }],
    })
    await run()
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      attempts: 1,
      timeoutMs: 25_000,
      jsonSchema: expect.objectContaining({ type: 'object' }),
    })
    expect(created).toHaveLength(2)
    expect(created[0]).toMatchObject({ data: { cefrLevel: 'B1', orderIndex: 0 } })
    expect(usage).toEqual([expect.objectContaining({ success: true })])
    expect(redis.incr).toHaveBeenCalledWith('cards:due-version:u1')
    expectLockReleased(redis, 'lock:ensure-examples:c1:B1:en-US')
  })

  it('only translates existing same-level examples that lack a native translation', async () => {
    impl = async () => ({
      content: JSON.stringify({
        existingExampleTranslations: [{ text: 'Das Haus.', translation: 'The house.' }],
      }),
      promptTokens: 1,
      completionTokens: 1,
    })
    const { run, tx, created } = setup({
      examples: [{ id: 'e1', text: 'Das Haus.', cefrLevel: 'B1', translations: [] }],
    })
    await run()
    expect(created).toHaveLength(0)
    expect(tx.exampleSentenceTranslation.upsert).toHaveBeenCalledTimes(1)
  })

  it('maps a provider 429 to LLM_RATE_LIMITED, writes nothing and releases the lock', async () => {
    impl = async () => {
      throw toLlmRequestError(
        Object.assign(new Error('change-me-upstream-secret'), { status: 429 }),
      )
    }
    const { run, prisma, usage, redis } = setup({ examples: [] })
    const err = await run().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(LlmRequestError)
    expect(err).toMatchObject({ statusCode: 424, message: 'LLM_RATE_LIMITED' })
    expect(prisma.$transaction).not.toHaveBeenCalled()
    expect(usage).toEqual([
      expect.objectContaining({ success: false, errorCode: 'LLM_RATE_LIMITED' }),
    ])
    expectLockReleased(redis, 'lock:ensure-examples:c1:B1:en-US')
  })

  it('saves only the European examples when the LLM slips in a Brazilian one', async () => {
    impl = async () => ({
      content: JSON.stringify({
        newExamples: [
          { text: 'Ela toma o ônibus.', translation: 'She takes the bus.' },
          { text: 'Ela toma o autocarro.', translation: 'She takes the bus.' },
        ],
      }),
      promptTokens: 1,
      completionTokens: 1,
    })
    const { run, created } = setup({ examples: [], target: { code: 'pt-PT', name: 'Portuguese' } })

    await run()

    expect(created).toHaveLength(1)
    expect(created[0]).toMatchObject({ data: { text: 'Ela toma o autocarro.' } })
  })

  it('rejects the response when every new example is Brazilian', async () => {
    impl = async () => ({
      content: JSON.stringify({
        newExamples: [{ text: 'Onde fica o banheiro?', translation: 'Where is the toilet?' }],
      }),
      promptTokens: 1,
      completionTokens: 1,
    })
    const { run, prisma } = setup({ examples: [], target: { code: 'pt-PT', name: 'Portuguese' } })

    const err = await run().catch((e: unknown) => e)

    expect((err as Error).message).toBe('LLM_INVALID_RESPONSE')
    expect(prisma.$transaction).not.toHaveBeenCalled()
  })

  describe('when the translations are for a Chinese reader', () => {
    const chinese = {
      native: { code: 'zh-TW', name: 'Traditional Chinese' },
      translations: ['zh-TW'],
    }

    it('saves only the examples translated into Mandarin, not Cantonese', async () => {
      impl = async () => ({
        content: JSON.stringify({
          newExamples: [
            { text: 'Onde moras?', translation: '你住喺邊度？' },
            { text: 'O sol é amarelo.', translation: '太陽是黃色的。' },
          ],
        }),
        promptTokens: 1,
        completionTokens: 1,
      })
      const { run, created } = setup({ examples: [], ...chinese })

      await run()

      expect(created).toHaveLength(1)
      expect(created[0]).toMatchObject({ data: { text: 'O sol é amarelo.' } })
    })

    it('rejects the response when every new example is translated into Cantonese', async () => {
      impl = async () => ({
        content: JSON.stringify({
          newExamples: [{ text: 'Onde moras?', translation: '你住喺邊度？' }],
        }),
        promptTokens: 1,
        completionTokens: 1,
      })
      const { run, prisma } = setup({ examples: [], ...chinese })

      const err = await run().catch((e: unknown) => e)

      expect((err as Error).message).toBe('LLM_INVALID_RESPONSE')
      expect(prisma.$transaction).not.toHaveBeenCalled()
    })

    it('does not save a Cantonese translation of the card itself', async () => {
      impl = async () => ({
        content: JSON.stringify({ cardTranslation: '黃色嘅' }),
        promptTokens: 1,
        completionTokens: 1,
      })
      const { run, prisma } = setup({
        examples: [],
        native: chinese.native,
        translations: [],
      })

      const err = await run().catch((e: unknown) => e)

      expect((err as Error).message).toBe('LLM_INVALID_RESPONSE')
      expect(prisma.$transaction).not.toHaveBeenCalled()
    })
  })

  it('rejects a response missing required examples', async () => {
    impl = async () => ({ content: '{}', promptTokens: 0, completionTokens: 0 })
    const { run, prisma } = setup({ examples: [] })
    const err = await run().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(LlmRequestError)
    expect((err as Error).message).toBe('LLM_INVALID_RESPONSE')
    expect(prisma.$transaction).not.toHaveBeenCalled()
  })

  it.each([
    ['is not JSON', 'sorry, no'],
    ['lacks the required examples', '{}'],
  ])(
    'still counts the tokens of a reply that %s, since the provider bills them',
    async (_case, content) => {
      impl = async () => ({ content, promptTokens: 30, completionTokens: 12 })
      const { run, usage } = setup({ examples: [] })
      await run().catch(() => undefined)

      expect(usage).toEqual([
        expect.objectContaining({
          success: false,
          errorCode: 'LLM_INVALID_RESPONSE',
          promptTokens: 30,
          completionTokens: 12,
        }),
      ])
    },
  )
})

describe('toLlmRequestError', () => {
  it.each([
    [429, 'LLM_RATE_LIMITED'],
    [401, 'LLM_API_KEY_INVALID'],
    [403, 'LLM_API_KEY_INVALID'],
    [402, 'LLM_QUOTA_EXCEEDED'],
    [500, 'LLM_UPSTREAM_ERROR'],
    [undefined, 'LLM_UPSTREAM_ERROR'],
  ])('maps status %s to %s', (status, code) => {
    const err = toLlmRequestError({ status })
    expect(err).toBeInstanceOf(LlmRequestError)
    expect(err.message).toBe(code)
    expect(err.statusCode).toBe(424)
  })
})
