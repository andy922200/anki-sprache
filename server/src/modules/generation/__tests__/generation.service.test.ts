import type { Redis } from 'ioredis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LlmAdapter } from '@/shared/llm/llmClient.js'
import type { Env } from '@/config/env.config.js'
import { createOpenAIAdapter } from '@/shared/llm/adapters/openai.js'
import type { PrismaClient } from '@/generated/prisma/client.js'

const { env, getManagedLlmAdapter } = vi.hoisted(() => ({
  env: { managedLlm: undefined } as Pick<Env, 'managedLlm'>,
  getManagedLlmAdapter: vi.fn<() => LlmAdapter>(() => {
    return { provider: 'GOOGLE', model: 'test-model', complete }
  }),
}))
vi.mock('@/config/env.config.js', () => ({ env }))
vi.mock('@/shared/llm/managed-llm.js', () => ({ getManagedLlmAdapter }))

// What the LLM replies with: lemmas, text sent back as is, or an Error to throw.
type Reply = string[] | { raw: string } | Error
// Each entry answers one request for candidate words.
let script: Reply[] = []
// Same for the requests that write words up; without an entry, exactly the named words come back.
let entryScript: Reply[] = []
// An LLM that always opens with the same favourites, whatever the prompt says to avoid.
let favourites: string[] | null = null
const prompts: { system: string; user: string; jsonSchema?: object }[] = []
const complete = async (input: { system: string; user: string; jsonSchema?: object }) => {
  prompts.push(input)
  // A request either names the words to write up, or says how many to come up with.
  const named = [...input.user.matchAll(/^- (\S+) \(([A-Z]+)\)$/gm)].map((m) => `${m[1]}:${m[2]}`)
  const howMany = Number(input.user.match(/(?:Produce|List) exactly (\d+)/)?.[1])
  const next = input.user.startsWith('Write vocabulary entries')
    ? (entryScript.shift() ?? named)
    : favourites
      ? favourites.slice(0, howMany)
      : script.shift()
  if (!next) throw new Error('unexpected LLM call')
  if (next instanceof Error) throw toSafeTestError(next)
  if ('raw' in next) return { content: next.raw, promptTokens: 1, completionTokens: 1 }
  // "casa" is an adjective unless a part of speech is given, as in "porta:NOUN".
  const word = (spec: string) => {
    const [lemma, pos = 'ADJECTIVE'] = spec.split(':')
    return {
      lemma,
      pos,
      translation: lemma,
      sentences: [{ text: `${lemma} 1`, translation: `${lemma} 1` }],
    }
  }
  return {
    content: JSON.stringify({ words: next.map(word) }),
    promptTokens: 1,
    completionTokens: 1,
  }
}
const listRequests = () => prompts.filter((p) => p.user.startsWith('List exactly'))
const entryRequests = () => prompts.filter((p) => p.user.startsWith('Write vocabulary entries'))
vi.mock('@/shared/audio/pruneExamples.js', () => ({ pruneExamples: vi.fn() }))

const { generateForUser, generateAdditionalForUser, NoNewWordsError } = await import(
  '../generation.service.js'
)
const { ManagedLlmError, toLlmRequestError: toSafeTestError } = await import(
  '@/shared/llm/errors.js'
)
const { MAX_LEARNED_WORDS_TO_AVOID, MAX_LEARNED_WORDS_SHOWN, MAX_REJECTED_WORDS_TO_AVOID } =
  await import('@/config/limits.config.js')

// The lemma of each card the user already has, by id.
const LEMMA_OF: Record<string, string> = { learned: 'livro', 'removed-bom': 'bom' }

// Today's deck as it stands before a forced regenerate.
const OLD_LOG = { id: 'log-old', cardIds: ['removed-bom'], provider: 'GOOGLE' }

// Lemmas that already exist as cards, and the id they resolve to.
const EXISTING: Record<string, string> = { bom: 'removed-bom', livro: 'learned' }

function setup(
  pool: string[] = [],
  recentlyRejected: string[] = [],
  todaysLog: { id: string; cardIds: string[]; provider: string } | null = null,
) {
  prompts.length = 0
  entryScript = []
  const usage: { success: boolean; promptTokens?: number; completionTokens?: number }[] = []
  const logged: { cardIds: string[]; generationDate?: Date }[] = []
  const tx = {
    userCardState: { upsert: vi.fn(), deleteMany: vi.fn() },
    dailyGenerationLog: {
      create: vi.fn(async ({ data }: { data: { cardIds: string[] } }) => logged.push(data)),
      updateMany: vi.fn(async () => ({ count: 1 })),
      deleteMany: vi.fn(async () => ({ count: 1 })),
    },
  }
  const prisma = {
    userSettings: {
      findUnique: vi.fn(async () => ({
        targetLanguageCode: 'pt-PT',
        nativeLanguageCode: 'en-US',
        cefrLevel: 'A2',
        dailyNewCount: 2,
        targetLanguage: { enabled: true, name: 'Portuguese' },
        nativeLanguage: { name: 'English' },
      })),
    },
    dailyGenerationLog: {
      findUnique: vi.fn(async () => todaysLog),
    },
    userCardState: { findMany: vi.fn(async () => [{ cardId: 'learned' }]) },
    vocabularyCard: {
      // Three shapes of call: lemmas of cards the user has, ids of every pool match, rows by id.
      findMany: vi.fn(
        async (args: {
          where: { id?: { in: string[] } }
          select?: { lemma?: true; id?: true }
          take?: number
        }) => {
          if (args.select?.lemma) {
            return args.where
              .id!.in.slice(0, args.take)
              .map((id) => ({ lemma: LEMMA_OF[id] ?? id }))
          }
          if (args.select?.id) return pool.map((id) => ({ id }))
          return args.where.id!.in.map((id) => ({ id }))
        },
      ),
      findFirst: vi.fn(async ({ where }: { where: { lemma?: string; id?: string } }) => {
        const id = where.id ?? (where.lemma && EXISTING[where.lemma])
        return id ? { id } : null
      }),
      create: vi.fn(async ({ data }: { data: { lemma: string } }) => ({ id: `new-${data.lemma}` })),
    },
    cardTranslation: { upsert: vi.fn() },
    exampleSentence: { findMany: vi.fn(async () => [{ id: 'e1' }]), create: vi.fn() },
    exampleSentenceTranslation: { upsert: vi.fn() },
    llmUsageLog: {
      create: vi.fn(async ({ data }: { data: (typeof usage)[number] }) => usage.push(data)),
    },
    $transaction: vi.fn(async (cb: (t: typeof tx) => Promise<void>) => cb({ ...prisma, ...tx })),
  }
  // Keeps what is written, so a later run reads it back the way Redis would order it.
  const sortedSets = new Map<string, Map<string, number>>()
  const redis = {
    set: vi.fn(async () => 'OK'),
    eval: vi.fn(async () => 1),
    del: vi.fn(),
    incr: vi.fn(),
    zadd: vi.fn(async (key: string, ...pairs: (string | number)[]) => {
      const scores = sortedSets.get(key) ?? new Map<string, number>()
      for (let i = 0; i < pairs.length; i += 2) scores.set(String(pairs[i + 1]), Number(pairs[i]))
      sortedSets.set(key, scores)
    }),
    zrange: vi.fn(async (key: string, start: number, stop: number, _order: 'REV') =>
      [...(sortedSets.get(key) ?? [])]
        .sort((a, b) => b[1] - a[1])
        .slice(start, stop + 1)
        .map(([member]) => member),
    ),
    expire: vi.fn(),
  }
  // Words turned down before this run, newest first.
  if (recentlyRejected.length) {
    sortedSets.set(
      'gen:recent-rejected-lemmas:u1',
      new Map(recentlyRejected.map((lemma, i) => [lemma, -i])),
    )
  }
  const db = prisma as unknown as PrismaClient
  const cache = redis as unknown as Redis
  const generationDate = new Date('2026-10-26T00:00:00.000Z')
  return {
    prisma,
    usage,
    logged,
    redis,
    rememberedRejections: () => [
      ...(sortedSets.get('gen:recent-rejected-lemmas:u1')?.keys() ?? []),
    ],
    tx,
    daily: (options: { replace?: boolean; date?: Date } = {}) =>
      generateForUser(db, cache, {
        userId: 'u1',
        generationDate: options.date ?? generationDate,
        replace: options.replace,
      }),
    additional: (count: number) =>
      generateAdditionalForUser(db, cache, { userId: 'u1', generationDate, count }),
  }
}

describe('generation uses the Managed Adapter', () => {
  afterEach(() => {
    env.managedLlm = undefined
    getManagedLlmAdapter.mockClear()
  })

  it.each([false, true])(
    'uses the injected Managed Adapter for daily and additional words (fixture flag: %s)',
    async (configured) => {
      if (configured)
        env.managedLlm = {
          provider: 'OPENAI',
          model: 'change-me-managed-model',
          apiKey: 'change-me-managed-key',
          dailyRequestLimit: 10,
        }
      const { daily, additional, prisma, usage } = setup()
      script = [['casa', 'sol'], ['mar']]

      await expect(daily()).resolves.toMatchObject({ cardIds: ['new-casa', 'new-sol'] })
      prisma.dailyGenerationLog.findUnique.mockResolvedValue(OLD_LOG)
      await expect(additional(1)).resolves.toMatchObject({ cardIds: ['new-mar'] })

      expect(usage).toHaveLength(4)
      for (const entry of usage) {
        expect(entry).toMatchObject({
          provider: 'GOOGLE',
          model: 'test-model',
          purpose: 'DAILY_GEN',
        })
      }
      expect(getManagedLlmAdapter).toHaveBeenCalledTimes(2)
    },
  )
})

describe('generateForUser', () => {
  beforeEach(() => {
    script = []
  })

  it('accepts what the LLM returns when none of it is already known', async () => {
    script = [['casa', 'sol']]
    const { daily } = setup()
    const result = await daily()

    expect(prompts).toHaveLength(2)
    expect(prompts[0]!.user).toContain('Avoid these lemmas: livro')
    expect(prompts[1]!.user).toContain('- casa (ADJECTIVE)\n- sol (ADJECTIVE)\n')
    expect(result.cardIds).toEqual(['new-casa', 'new-sol'])
  })

  it('asks for many candidates but writes up only as many as the deck needs', async () => {
    script = [['livro', 'casa', 'sol', 'mar']]
    const { daily } = setup()
    const result = await daily()

    expect(listRequests()[0]!.user).toContain('List exactly 30 ')
    expect(entryRequests()[0]!.user).not.toContain('- mar')
    expect(entryRequests()[0]!.user).not.toContain('- livro')
    expect(result.cardIds).toEqual(['new-casa', 'new-sol'])
  })

  it('reuses a complete shared candidate without paying for a second request', async () => {
    const { daily, prisma } = setup(['pooled'])
    const find = prisma.vocabularyCard.findFirst.getMockImplementation()!
    prisma.vocabularyCard.findFirst.mockImplementation(async (args) =>
      args.where.lemma === 'sol' || args.where.id === 'shared-sol'
        ? { id: 'shared-sol' }
        : find(args),
    )
    script = [['casa', 'sol']]
    const result = await daily()
    expect(result.cardIds).toEqual(['pooled', 'shared-sol'])
    expect(result.reusedExisting).toBe(2)
    expect(result.createdNew).toBe(0)
    expect(listRequests()).toHaveLength(1)
    expect(entryRequests()).toHaveLength(0)
  })

  it('writes up a word only once when the LLM names it twice', async () => {
    script = [['casa', 'casa', 'sol']]
    const { daily } = setup()
    const result = await daily()

    expect(result.cardIds).toEqual(['new-casa', 'new-sol'])
  })

  it('drops an entry for a word the user has, even though it was not picked', async () => {
    script = [['casa', 'sol'], ['mar']]
    const { daily } = setup()
    entryScript = [['livro', 'casa']]
    const result = await daily()

    expect(result.cardIds).toEqual(['new-casa', 'new-mar'])
  })

  it('logs no deck when writing up the picked words fails', async () => {
    script = [['casa', 'sol']]
    const { daily, logged, usage } = setup()
    entryScript = [new Error('upstream down')]

    await expect(daily()).rejects.toThrow('LLM_UPSTREAM_ERROR')
    expect(logged).toHaveLength(0)
    expect(usage.map((u) => u.success)).toEqual([true, false])
  })

  it('drops words the user already has and asks once more, naming the rejected lemmas', async () => {
    script = [['livro', 'casa'], ['sol']]
    const { daily } = setup()
    const result = await daily()

    expect(listRequests()).toHaveLength(2)
    expect(listRequests()[0]!.user).toContain('Avoid these lemmas: livro\n')
    expect(listRequests()[1]!.user).toContain('Avoid these lemmas: livro, casa\n')
    expect(result.cardIds).toEqual(['new-casa', 'new-sol'])
  })

  it('names the words the user already has, in the target language only, up to the cap', async () => {
    script = [['casa', 'sol']]
    const { daily, prisma } = setup()
    await daily()

    expect(prisma.vocabularyCard.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: ['learned'] }, languageCode: 'pt-PT' },
        select: { lemma: true },
        orderBy: { createdAt: 'desc' },
        take: MAX_LEARNED_WORDS_TO_AVOID,
      }),
    )
  })

  it('lists each avoided lemma once, whether it was turned down or already owned', async () => {
    script = [['casa', 'sol']]
    const { daily } = setup([], ['livro', 'comer'])
    await daily()

    expect(prompts[0]!.user).toContain('Avoid these lemmas: livro, comer\n')
  })

  it('tells the LLM up front to skip lemmas recently turned down for this user', async () => {
    script = [['casa', 'sol']]
    const { daily } = setup([], ['livro', 'comer'])
    await daily()

    expect(prompts[0]!.user).toContain('Avoid these lemmas: livro, comer')
  })

  it('avoids the latest rejected words when more are remembered than the prompt takes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const older = Array.from({ length: MAX_REJECTED_WORDS_TO_AVOID }, (_, i) => `older-${i}`)
    const owned = [...older, 'newest']
    for (const lemma of owned) EXISTING[lemma] = 'learned'
    const { daily } = setup()

    script = [older, []]
    await expect(daily()).rejects.toBeInstanceOf(NoNewWordsError)
    vi.advanceTimersByTime(1000)
    script = [['newest'], []]
    await expect(daily()).rejects.toBeInstanceOf(NoNewWordsError)
    prompts.length = 0
    script = [['casa', 'sol']]
    await daily()

    expect(listRequests()[0]!.user).toContain('newest')
    for (const lemma of owned) delete EXISTING[lemma]
    vi.useRealTimers()
  })

  it('never re-picks the cards a forced regenerate replaces, even if the LLM returns them', async () => {
    script = [
      ['bom', 'casa'],
      ['bom', 'sol'],
    ]
    const { daily, prisma } = setup([], [], OLD_LOG)
    const result = await daily({ replace: true })

    expect(prompts[0]!.user).toContain('Avoid these lemmas: livro, bom')
    expect(prisma.vocabularyCard.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: { notIn: ['learned', 'removed-bom'] } }),
      }),
    )
    expect(result.cardIds).toEqual(['new-casa', 'new-sol'])
  })

  describe('a forced regenerate', () => {
    it('swaps in the new deck in one transaction, dropping only the old unreviewed cards', async () => {
      script = [['casa', 'sol']]
      const { daily, tx, prisma, logged } = setup([], [], OLD_LOG)
      const result = await daily({ replace: true })

      expect(result.cardIds).toEqual(['new-casa', 'new-sol'])
      expect(prisma.$transaction).toHaveBeenCalledTimes(1)
      expect(tx.userCardState.deleteMany).toHaveBeenCalledWith({
        where: expect.objectContaining({
          userId: 'u1',
          cardId: { in: ['removed-bom'] },
          state: 'NEW',
          reps: 0,
          lastReview: null,
          reviews: { none: {} },
        }),
      })
      expect(tx.dailyGenerationLog.deleteMany).toHaveBeenCalledWith({
        where: { id: 'log-old', cardIds: { equals: ['removed-bom'] } },
      })
      expect(logged.map((l) => l.cardIds)).toEqual([['new-casa', 'new-sol']])
      // The old log has to be gone before the new one claims the same day.
      expect(tx.dailyGenerationLog.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(
        tx.dailyGenerationLog.create.mock.invocationCallOrder[0]!,
      )
    })

    it('keeps the old deck untouched when the LLM call fails', async () => {
      script = [new Error('upstream down')]
      const { daily, tx, prisma } = setup([], [], OLD_LOG)

      await expect(daily({ replace: true })).resolves.toMatchObject({
        retainedDeck: true,
        cardIds: OLD_LOG.cardIds,
      })

      expect(prisma.$transaction).not.toHaveBeenCalled()
      expect(tx.userCardState.deleteMany).not.toHaveBeenCalled()
      expect(tx.dailyGenerationLog.deleteMany).not.toHaveBeenCalled()
    })

    it('keeps the old deck untouched when the LLM only returns words the user has', async () => {
      script = [['livro', 'livro'], ['livro']]
      const { daily, prisma, tx } = setup([], [], OLD_LOG)

      await expect(daily({ replace: true })).resolves.toMatchObject({
        retainedDeck: true,
        cardIds: OLD_LOG.cardIds,
      })

      expect(prisma.$transaction).not.toHaveBeenCalled()
      expect(tx.dailyGenerationLog.deleteMany).not.toHaveBeenCalled()
    })

    it('does not mistake the old deck for a finished run', async () => {
      script = [['casa', 'sol']]
      const { daily } = setup([], [], OLD_LOG)
      const result = await daily({ replace: true })

      expect(listRequests()).toHaveLength(1)
      expect(result.createdNew).toBe(2)
    })

    it('without replace, still answers with today’s existing deck', async () => {
      const { daily, prisma } = setup([], [], OLD_LOG)
      const result = await daily()

      expect(result.cardIds).toEqual(['removed-bom'])
      expect(prompts).toHaveLength(0)
      expect(prisma.$transaction).not.toHaveBeenCalled()
    })
  })

  it('drops the cached due list once a new deck is written', async () => {
    script = [['casa', 'sol']]
    const { daily, redis } = setup()
    await daily()

    expect(redis.incr).toHaveBeenCalledWith('cards:due-version:u1')
  })

  it('drops the cached due list once more words are added', async () => {
    script = [['casa', 'sol']]
    const { additional, redis } = setup([], [], OLD_LOG)
    await additional(2)

    expect(redis.incr).toHaveBeenCalledWith('cards:due-version:u1')
  })

  it('makes at most one follow-up request and settles for a smaller deck', async () => {
    script = [['livro', 'casa'], ['livro']]
    const { daily } = setup()
    const result = await daily()

    expect(listRequests()).toHaveLength(2)
    expect(result.cardIds).toEqual(['new-casa'])
  })

  it('keeps the first round’s cards when the follow-up request fails', async () => {
    script = [['livro', 'casa'], new Error('upstream down')]
    const { daily, usage } = setup()
    const result = await daily()

    expect(result.cardIds).toEqual(['new-casa'])
    expect(usage.map((u) => u.success)).toEqual([true, true, false])
  })

  it('reports only a few of the rejected lemmas, but remembers them all', async () => {
    const owned = Array.from({ length: MAX_LEARNED_WORDS_SHOWN + 4 }, (_, i) => `owned-${i}`)
    for (const lemma of owned) EXISTING[lemma] = 'learned'
    script = [owned, []]
    const { daily, rememberedRejections } = setup()

    const err = await daily().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(NoNewWordsError)
    expect((err as InstanceType<typeof NoNewWordsError>).rejectedLemmas).toEqual(
      owned.slice(0, MAX_LEARNED_WORDS_SHOWN),
    )
    expect(rememberedRejections()).toEqual(owned)
    for (const lemma of owned) delete EXISTING[lemma]
  })

  it('reports the rejected lemmas when the deck still comes up short', async () => {
    script = [['livro', 'casa'], ['livro']]
    const { daily, rememberedRejections } = setup()
    const result = await daily()

    expect(result.cardIds).toEqual(['new-casa'])
    expect(result.rejectedLemmas).toEqual(['livro'])
    expect(result.short).toBe(true)
    expect(rememberedRejections()).toEqual(['livro'])
  })

  it('reports no rejected lemmas when the deck is full', async () => {
    script = [['livro', 'casa'], ['sol']]
    const { daily } = setup()

    const result = await daily()
    expect(result.rejectedLemmas).toEqual([])
    expect(result.short).toBe(false)
  })

  it('fails with the rejected lemmas, and logs no deck, when every suggestion is already known', async () => {
    script = [['livro'], ['livro']]
    const { daily, logged } = setup()

    const err = await daily().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(NoNewWordsError)
    expect((err as InstanceType<typeof NoNewWordsError>).rejectedLemmas).toEqual(['livro'])
    expect(logged).toHaveLength(0)
  })

  it('fails with no lemmas when the LLM suggests nothing', async () => {
    script = [[], []]
    const { daily, logged } = setup()

    const err = await daily().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(NoNewWordsError)
    expect((err as InstanceType<typeof NoNewWordsError>).rejectedLemmas).toEqual([])
    expect(logged).toHaveLength(0)
  })

  // A missing comma, as the model has really sent it.
  const BROKEN_JSON = { raw: '{ "words": [ { "lemma": "casa" } { "lemma": "sol" } ] }' }

  it('asks again when the candidate list is not valid JSON', async () => {
    script = [BROKEN_JSON, ['casa', 'sol']]
    const { daily, usage } = setup()
    const result = await daily()

    expect(result.cardIds).toEqual(['new-casa', 'new-sol'])
    expect(usage.map((u) => u.success)).toEqual([false, true, true])
  })

  it('asks again when the written-up entries are not valid JSON', async () => {
    script = [['casa', 'sol']]
    const { daily } = setup()
    entryScript = [BROKEN_JSON]
    const result = await daily()

    expect(entryRequests()).toHaveLength(2)
    expect(result.cardIds).toEqual(['new-casa', 'new-sol'])
  })

  it('still counts the tokens of a reply that could not be read, since the provider bills them', async () => {
    script = [BROKEN_JSON, ['casa', 'sol']]
    const { daily, usage } = setup()
    await daily()

    expect(usage[0]).toMatchObject({ success: false, promptTokens: 1, completionTokens: 1 })
  })

  it('records no tokens when the request itself fails, since nothing came back', async () => {
    script = [new Error('upstream down')]
    const { daily, usage } = setup()
    await daily().catch(() => undefined)

    expect(usage[0]).toMatchObject({ success: false })
    expect(usage[0]?.promptTokens).toBeUndefined()
  })

  it('holds each reply to a JSON schema, for the providers that can enforce one', async () => {
    script = [['casa', 'sol']]
    const { daily } = setup()
    await daily()

    expect(listRequests()[0]?.jsonSchema).toBeDefined()
    expect(entryRequests()[0]?.jsonSchema).toBeDefined()
    expect(listRequests()[0]?.jsonSchema).not.toEqual(entryRequests()[0]?.jsonSchema)
  })

  it('asks again when the reply is JSON of the wrong shape', async () => {
    script = [{ raw: '{ "vocabulary": [] }' }, ['casa', 'sol']]
    const { daily } = setup()
    const result = await daily()

    expect(result.cardIds).toEqual(['new-casa', 'new-sol'])
  })

  it('gives up after a second unreadable reply', async () => {
    script = [BROKEN_JSON, BROKEN_JSON]
    const { daily, logged } = setup()

    await expect(daily()).rejects.toThrow('LLM_INVALID_RESPONSE')
    expect(listRequests()).toHaveLength(2)
    expect(logged).toHaveLength(0)
  })

  it('does not ask again when the request itself fails', async () => {
    script = [new Error('upstream down'), ['casa', 'sol']]
    const { daily } = setup()

    await expect(daily()).rejects.toThrow('LLM_UPSTREAM_ERROR')
    expect(listRequests()).toHaveLength(1)
  })

  it('fails when the first request fails', async () => {
    script = [new Error('upstream down')]
    const { daily, logged } = setup()

    await expect(daily()).rejects.toThrow('LLM_UPSTREAM_ERROR')
    expect(logged).toHaveLength(0)
  })

  it('counts cards from the pool as reused and cards from the LLM as new', async () => {
    script = [['casa']]
    const { daily } = setup(['pooled'])
    const result = await daily()

    expect(result.cardIds).toEqual(['pooled', 'new-casa'])
    expect(result.reusedExisting).toBe(1)
    expect(result.createdNew).toBe(1)
  })

  it('counts only what the LLM really added when the deck comes up short', async () => {
    script = [['livro', 'casa'], ['livro']]
    const { daily } = setup()
    const result = await daily()

    expect(result.cardIds).toEqual(['new-casa'])
    expect(result.reusedExisting).toBe(0)
    expect(result.createdNew).toBe(1)
  })
})

describe('candidate words not worth a card', () => {
  beforeEach(() => {
    script = []
    EXISTING.obrigado = 'learned'
    EXISTING.porto = 'learned'
  })
  afterEach(() => {
    delete EXISTING.obrigado
    delete EXISTING.porto
  })

  it('counts the other gender form of a word the user has as already learned', async () => {
    script = [['obrigada:INTERJECTION', 'casa'], []]
    const { daily } = setup()
    const result = await daily()

    expect(result.cardIds).toEqual(['new-casa'])
    expect(result.rejectedLemmas).toEqual(['obrigada'])
  })

  it('looks for the other form among adjectives and interjections only', async () => {
    script = [['obrigada', 'casa', 'sol']]
    const { daily, prisma } = setup()
    await daily()

    expect(prisma.vocabularyCard.findFirst).toHaveBeenCalledWith({
      where: {
        languageCode: 'pt-PT',
        lemma: 'obrigado',
        partOfSpeech: { in: ['ADJECTIVE', 'INTERJECTION'] },
      },
    })
  })

  it('writes up only one of two gender forms suggested together', async () => {
    script = [['bonito', 'bonita', 'sol']]
    const { daily } = setup()
    const result = await daily()

    expect(result.cardIds).toEqual(['new-bonito', 'new-sol'])
  })

  it('drops the other form when the LLM writes it up without being asked', async () => {
    script = [['casa', 'sol'], ['mar']]
    const { daily } = setup()
    entryScript = [['obrigada', 'casa']]
    const result = await daily()

    expect(result.cardIds).toEqual(['new-casa', 'new-mar'])
  })

  it('keeps a noun that differs from a learned one only in its ending', async () => {
    script = [['porta:NOUN', 'sol']]
    const { daily } = setup()
    const result = await daily()

    expect(result.cardIds).toEqual(['new-porta', 'new-sol'])
  })

  it('skips articles, without reporting them as learned', async () => {
    script = [['o:ARTICLE', 'um:ARTICLE', 'casa'], []]
    const { daily } = setup()
    const result = await daily()

    expect(result.cardIds).toEqual(['new-casa'])
    expect(result.rejectedLemmas).toEqual([])
  })
})

describe('German full-entry matching', () => {
  function germanDeck(count = 2) {
    script = []
    const fixture = setup()
    fixture.prisma.userSettings.findUnique.mockResolvedValue({
      targetLanguageCode: 'de-DE',
      nativeLanguageCode: 'en-US',
      cefrLevel: 'A2',
      dailyNewCount: count,
      targetLanguage: { enabled: true, name: 'German' },
      nativeLanguage: { name: 'English' },
    })
    return fixture
  }

  function replyWith(words: { lemma: string; pos?: string | null }[]): Reply {
    return {
      raw: JSON.stringify({
        words: words.map((word) => ({
          ...word,
          translation: word.lemma,
          sentences: [{ text: 'Das ist ein Testsatz.', translation: 'This is a test sentence.' }],
        })),
      }),
    }
  }

  it('matches noun capitalization while storing the formal full-entry spelling', async () => {
    const { daily, prisma } = germanDeck(3)
    script = [['die wohnung:NOUN', 'u-bahn:NOUN', 'e-mail:NOUN'], []]
    entryScript = [['Wohnung:NOUN', 'U-Bahn:NOUN', 'E-Mail:NOUN']]

    await expect(daily()).resolves.toMatchObject({
      cardIds: ['new-Wohnung', 'new-U-Bahn', 'new-E-Mail'],
    })
    expect(entryRequests()[0]?.user).toContain('- U-bahn (NOUN)')
    expect(entryRequests()[0]?.user).toContain('- E-mail (NOUN)')
    expect(prisma.vocabularyCard.create.mock.calls.map(([{ data }]) => data.lemma)).toEqual([
      'Wohnung',
      'U-Bahn',
      'E-Mail',
    ])
  })

  it('turns down unrequested, wrong POS and duplicate entries, then fills the remaining slots', async () => {
    const { daily, prisma, rememberedRejections } = germanDeck(3)
    script = [
      replyWith([
        { lemma: 'essen', pos: 'VERB' },
        { lemma: 'Testfall' },
        { lemma: 'u-bahn', pos: 'NOUN' },
      ]),
      ['e-mail:NOUN'],
    ]
    entryScript = [
      replyWith([
        { lemma: 'Essen', pos: 'NOUN' },
        { lemma: 'Testfall', pos: 'NOUN' },
        { lemma: 'S-Bahn', pos: 'NOUN' },
        { lemma: 'essen', pos: 'VERB' },
        { lemma: 'essen', pos: 'VERB' },
        { lemma: 'Testfall', pos: null },
      ]),
      ['E-Mail:NOUN'],
    ]

    await expect(daily()).resolves.toMatchObject({
      cardIds: ['new-essen', 'new-Testfall', 'new-E-Mail'],
    })
    expect(entryRequests()).toHaveLength(2)
    expect(prisma.vocabularyCard.create).toHaveBeenCalledTimes(3)
    expect(rememberedRejections()).toEqual(expect.arrayContaining(['Essen', 'Testfall', 'S-Bahn']))
  })

  it('does not assign a full entry to either colliding candidate', async () => {
    const { daily, prisma, rememberedRejections } = germanDeck()
    script = [['u-bahn:NOUN', 'U-Bahn:NOUN'], ['wohnung:NOUN']]
    entryScript = [['U-Bahn:NOUN'], ['Wohnung:NOUN']]

    await expect(daily()).resolves.toMatchObject({ cardIds: ['new-Wohnung'], short: true })
    expect(entryRequests()[0]?.user).toContain('- U-bahn (NOUN)\n- U-Bahn (NOUN)')
    expect(prisma.vocabularyCard.create).toHaveBeenCalledTimes(1)
    expect(rememberedRejections()).toContain('U-Bahn')
  })

  it.each([
    ['maße', 'Masse'],
    ['züge', 'Zuge'],
    ['u‑bahn', 'U-Bahn'],
    ['u-bahn', 'S-Bahn'],
  ])('distinguishes different spellings (%s, %s)', async (candidate, entry) => {
    const { daily, prisma } = germanDeck(1)
    script = [[`${candidate}:NOUN`], []]
    entryScript = [[`${entry}:NOUN`]]

    await expect(daily()).rejects.toBeInstanceOf(NoNewWordsError)
    expect(prisma.vocabularyCard.create).not.toHaveBeenCalled()
  })

  it('requires exact capitalization for a non-noun or an unknown part of speech', async () => {
    const { daily, prisma } = germanDeck()
    script = [replyWith([{ lemma: 'fahren', pos: 'VERB' }, { lemma: 'testfall' }]), []]
    entryScript = [replyWith([{ lemma: 'Fahren', pos: 'VERB' }, { lemma: 'Testfall' }])]

    await expect(daily()).rejects.toBeInstanceOf(NoNewWordsError)
    expect(prisma.vocabularyCard.create).not.toHaveBeenCalled()
  })

  it('does not adopt the same candidate in a different case during the follow-up', async () => {
    const { daily, prisma } = germanDeck()
    script = [['u-bahn:NOUN'], ['u-bahn:NOUN']]
    entryScript = [['U-Bahn:NOUN'], ['U-bahn:NOUN']]

    await expect(daily()).resolves.toMatchObject({ cardIds: ['new-U-Bahn'], short: true })
    expect(entryRequests()).toHaveLength(2)
    expect(prisma.vocabularyCard.create).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])(
    'rechecks the formal card identity before adopting it (owned: %s)',
    async (owned) => {
      const { daily, prisma } = germanDeck(1)
      script = [['u-bahn:NOUN'], []]
      entryScript = [['U-Bahn:NOUN', 'U-bahn:NOUN']]
      prisma.vocabularyCard.findFirst.mockImplementation(async ({ where }) =>
        where.lemma === 'U-Bahn' || where.id === 'shared' ? { id: 'shared' } : null,
      )
      if (owned) prisma.userCardState.findMany.mockResolvedValue([{ cardId: 'shared' }])

      if (owned) await expect(daily()).rejects.toBeInstanceOf(NoNewWordsError)
      else await expect(daily()).resolves.toMatchObject({ cardIds: ['shared'] })
      expect(prisma.vocabularyCard.findFirst).toHaveBeenCalledWith({
        where: { languageCode: 'de-DE', lemma: 'U-Bahn', partOfSpeech: 'NOUN' },
      })
      expect(prisma.vocabularyCard.create).not.toHaveBeenCalled()
    },
  )

  it('keeps the existing non-German adoption policy', async () => {
    const { daily } = setup()
    script = [['caderno:NOUN'], []]
    entryScript = [['livraria:NOUN']]

    await expect(daily()).resolves.toMatchObject({ cardIds: ['new-livraria'], short: true })
  })
})

describe('an LLM that ignores the avoid list', () => {
  beforeEach(() => {
    favourites = ['livro', 'bom', 'casa', 'sol', 'mar']
  })
  afterEach(() => {
    favourites = null
  })

  it('still fills the deck when its first suggestions are all words the user has', async () => {
    const { daily, prisma } = setup([], [], OLD_LOG)
    const result = await daily({ replace: true })

    expect(result.cardIds).toEqual(['new-casa', 'new-sol'])
    expect(prisma.$transaction).toHaveBeenCalledTimes(1)
  })
})

describe('candidate pool', () => {
  beforeEach(() => {
    script = []
  })

  it('draws from every match without calling the LLM when the pool is big enough', async () => {
    const pool = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']
    const { daily, prisma } = setup(pool)
    const result = await daily()

    expect(prompts).toHaveLength(0)
    expect(result.cardIds).toHaveLength(2)
    expect(result.cardIds.every((id) => pool.includes(id))).toBe(true)
    // No `take`: the draw must see the whole pool, not the first few rows.
    expect(prisma.vocabularyCard.findMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ take: expect.anything() }),
    )
  })

  it('can reach cards at the end of a large pool', async () => {
    const pool = Array.from({ length: 50 }, (_, i) => `card-${i}`)
    const seen = new Set<string>()
    for (let run = 0; run < 40; run++) {
      const { daily } = setup(pool)
      for (const id of (await daily()).cardIds) seen.add(id)
    }
    expect([...seen].some((id) => Number(id.split('-')[1]) >= 6)).toBe(true)
  })
})

describe('generateAdditionalForUser', () => {
  beforeEach(() => {
    script = []
  })

  it('skips words the user already has instead of adding them again', async () => {
    script = [['livro', 'casa']]
    const { additional, prisma } = setup()
    prisma.dailyGenerationLog.findUnique.mockResolvedValue({
      id: 'log1',
      cardIds: ['today'],
      provider: 'GOOGLE',
    } as never)
    const result = await additional(1)

    expect(listRequests()).toHaveLength(1)
    expect(entryRequests()).toHaveLength(1)
    expect(result.cardIds).toEqual(['new-casa'])
  })

  it('counts only what the LLM really added when the extra cards come up short', async () => {
    script = [['livro', 'casa'], ['livro']]
    const { additional, prisma } = setup()
    prisma.dailyGenerationLog.findUnique.mockResolvedValue({
      id: 'log1',
      cardIds: ['today'],
      provider: 'GOOGLE',
    } as never)
    const result = await additional(2)

    expect(result.cardIds).toEqual(['new-casa'])
    expect(result.reusedExisting).toBe(0)
    expect(result.createdNew).toBe(1)
  })
})

describe('jobs running side by side', () => {
  beforeEach(() => {
    script = []
  })

  it('keeps the cards another “more words” job added just before this one got the lock', async () => {
    script = [['casa']]
    const log = { id: 'log1', cardIds: ['first'], provider: 'GOOGLE' }
    const { prisma, redis, tx, additional } = setup()
    prisma.dailyGenerationLog.findUnique.mockImplementation(async () => ({
      ...log,
      cardIds: [...log.cardIds],
    }))
    // The other job finishes at the moment this one is granted the lock.
    redis.set.mockImplementationOnce(async () => {
      log.cardIds.push('theirs')
      return 'OK'
    })

    await additional(1)

    expect(tx.dailyGenerationLog.updateMany).toHaveBeenCalledWith({
      where: { id: 'log1', cardIds: { equals: ['first', 'theirs'] } },
      data: expect.objectContaining({ cardIds: { set: ['first', 'theirs', 'new-casa'] } }),
    })
  })

  it('gives the lock back when there is no deck to extend', async () => {
    const { redis, additional } = setup()

    await expect(additional(1)).rejects.toThrow('No daily deck to extend')

    expect(redis.eval).toHaveBeenCalledTimes(1)
  })

  // Someone else's job saves the same word between our lookup and our insert.
  const loseTheRaceFor = (prisma: ReturnType<typeof setup>['prisma'], lemma: string) => {
    let savedByThem = false
    const find = prisma.vocabularyCard.findFirst.getMockImplementation()!
    prisma.vocabularyCard.findFirst.mockImplementation(async (args) =>
      savedByThem && args.where.lemma === lemma ? { id: `theirs-${lemma}` } : find(args),
    )
    prisma.vocabularyCard.create.mockImplementationOnce(async () => {
      savedByThem = true
      throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
    })
  }

  it('uses the card another user’s job saved first', async () => {
    script = [['casa', 'sol']]
    const { prisma, daily } = setup()
    loseTheRaceFor(prisma, 'casa')

    const result = await daily()

    expect(result.cardIds).toEqual(['theirs-casa', 'new-sol'])
    expect(prisma.cardTranslation.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ cardId: 'theirs-casa' }),
      }),
    )
  })

  it('still fails on any other error while saving a word', async () => {
    script = [['casa', 'sol']]
    const { prisma, daily } = setup()
    prisma.vocabularyCard.create.mockRejectedValueOnce(new Error('connection lost'))

    await expect(daily()).rejects.toThrow('connection lost')
  })
})

describe('Managed LLM degradation', () => {
  it.each(['MANAGED_LLM_NOT_CONFIGURED', 'MANAGED_LLM_DAILY_LIMIT_REACHED'] as const)(
    'uses the available pool on %s',
    async (code) => {
      getManagedLlmAdapter.mockImplementationOnce(() => {
        throw new ManagedLlmError(code)
      })
      const { daily, logged, usage } = setup(['pooled'])
      await expect(daily()).resolves.toMatchObject({ cardIds: ['pooled'], short: true })
      expect(logged[0]?.cardIds).toEqual(['pooled'])
      expect(usage).toHaveLength(0)
    },
  )

  it('keeps pooled cards when the first upstream attempt fails', async () => {
    script = [new Error('change-me-unsafe-upstream-key')]
    const { daily, usage } = setup(['pooled'])
    await expect(daily()).resolves.toMatchObject({ cardIds: ['pooled'], short: true })
    expect(usage[0]).toMatchObject({ success: false, errorCode: 'LLM_UPSTREAM_ERROR' })
    expect(JSON.stringify(usage)).not.toContain('change-me-unsafe-upstream-key')
  })

  it.each([2, 3])('counts each HTTP attempt across the JSON retry at limit %i', async (max) => {
    vi.useFakeTimers()
    const reply = (content: string) =>
      new Response(
        JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { content } }],
        }),
        { headers: { 'content-type': 'application/json' } },
      )
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('fixture outage', { status: 503 }))
      .mockResolvedValueOnce(reply('invalid JSON'))
      .mockResolvedValueOnce(reply('{"words":[{"lemma":"casa"}]}'))
    vi.stubGlobal('fetch', fetchMock)
    let count = 0
    const client = createOpenAIAdapter('change-me-synthetic', 'gpt-4o-mini', async () => {
      if (count === max) throw new ManagedLlmError('MANAGED_LLM_DAILY_LIMIT_REACHED')
      count++
    })
    const complete = vi.fn(client.complete)
    getManagedLlmAdapter.mockReturnValueOnce({ ...client, complete })
    const { daily, prisma } = setup()
    // Observe when the valid candidate reaches the DB, before a separate entry request.
    prisma.vocabularyCard.findFirst.mockRejectedValueOnce(new Error('candidate reached database'))
    try {
      const result = daily().catch((err: Error) => err)
      await vi.runAllTimersAsync()
      expect(await result).toMatchObject({
        message: max === 3 ? 'candidate reached database' : 'MANAGED_LLM_DAILY_LIMIT_REACHED',
      })
      expect(complete).toHaveBeenCalledTimes(2)
      expect(fetchMock).toHaveBeenCalledTimes(max)
      expect(count).toBe(max)
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  it('never treats a failed database transaction as partial success', async () => {
    const { daily, prisma } = setup(['pool-1', 'pool-2'])
    prisma.$transaction.mockRejectedValueOnce(new Error('database unavailable'))
    await expect(daily()).rejects.toThrow('database unavailable')
  })
})
describe('how much room the LLM gets to answer in', () => {
  beforeEach(() => {
    script = []
  })

  const requestFor = async (count: number) => {
    script = [Array.from({ length: count }, (_, i) => `word-${i}`)]
    await setup([], [], { id: 'log1', cardIds: ['today'], provider: 'GOOGLE' }).additional(count)
    return entryRequests()[0] as { maxTokens?: number; timeoutMs?: number }
  }

  it('names several candidates per word when many are needed', async () => {
    await requestFor(30)

    expect(listRequests()[0]!.user).toContain('List exactly 90 ')
  })

  it('grows with the number of words asked for', async () => {
    const few = await requestFor(1)
    const many = await requestFor(30)

    expect(few.maxTokens).toBeGreaterThan(0)
    expect(many.maxTokens).toBeGreaterThan(few.maxTokens ?? 0)
    expect(many.timeoutMs).toBeGreaterThan(few.timeoutMs ?? 0)
  })

  // One word with its two sentences and their translations is about 130-180 Claude tokens;
  // the old fixed 2048 held only 11-15 words while a deck may ask for 30.
  it('holds a full 30-word answer', async () => {
    const many = await requestFor(30)

    expect(many.maxTokens).toBeGreaterThanOrEqual(30 * 180)
  })
})
