import type { Redis } from 'ioredis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Env } from '@/config/env.config.js'
import type { PrismaClient } from '@/generated/prisma/client.js'

const { env, getManagedLlmAdapter } = vi.hoisted(() => ({
  env: { managedLlm: undefined } as Pick<Env, 'managedLlm'>,
  getManagedLlmAdapter: vi.fn(() => {
    throw new Error('unexpected Managed LLM call')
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
  const next = named.length
    ? (entryScript.shift() ?? named)
    : favourites
      ? favourites.slice(0, howMany)
      : script.shift()
  if (!next) throw new Error('unexpected LLM call')
  if (next instanceof Error) throw next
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
vi.mock('@/shared/llm/llmClient.js', () => ({
  getAdapterForUser: vi.fn(async () => ({ provider: 'GOOGLE', model: 'test-model', complete })),
}))
const listRequests = () => prompts.filter((p) => p.user.startsWith('List exactly'))
const entryRequests = () => prompts.filter((p) => p.user.startsWith('Write vocabulary entries'))
vi.mock('@/shared/audio/pruneExamples.js', () => ({ pruneExamples: vi.fn() }))

const {
  fanOutDailyGeneration,
  generateForUser,
  generateAdditionalForUser,
  isAutomaticRetryPending,
  NoNewWordsError,
} = await import('../generation.service.js')
const { getAdapterForUser } = await import('@/shared/llm/llmClient.js')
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
      update: vi.fn(),
      delete: vi.fn(),
    },
  }
  const prisma = {
    userSettings: {
      findUnique: vi.fn(async () => ({
        targetLanguageCode: 'pt-PT',
        nativeLanguageCode: 'en-US',
        cefrLevel: 'A2',
        dailyNewCount: 2,
        preferredLlmProvider: 'GOOGLE',
        preferredLlmModel: null,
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
      findFirst: vi.fn(async ({ where }: { where: { lemma: string } }) => {
        const id = EXISTING[where.lemma]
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
    $transaction: vi.fn(async (cb: (t: typeof tx) => Promise<void>) => cb(tx)),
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

describe('generation uses the learner’s Adapter', () => {
  afterEach(() => {
    env.managedLlm = undefined
    vi.mocked(getAdapterForUser).mockClear()
    getManagedLlmAdapter.mockClear()
  })

  it.each([false, true])(
    'uses BYOK for daily and additional words (Managed configured: %s)',
    async (configured) => {
      if (configured)
        env.managedLlm = {
          provider: 'OPENAI',
          model: 'change-me-managed-model',
          apiKey: 'change-me-managed-key',
        }
      vi.mocked(getAdapterForUser).mockClear()
      const { daily, additional, prisma, usage } = setup()
      script = [['casa', 'sol'], ['mar']]

      await expect(daily()).resolves.toMatchObject({ cardIds: ['new-casa', 'new-sol'] })
      prisma.dailyGenerationLog.findUnique.mockResolvedValue(OLD_LOG)
      await expect(additional(1)).resolves.toMatchObject({ cardIds: ['new-mar'] })

      expect(getAdapterForUser).toHaveBeenCalledTimes(2)
      expect(getAdapterForUser).toHaveBeenNthCalledWith(1, prisma, 'u1', 'GOOGLE', null)
      expect(getAdapterForUser).toHaveBeenNthCalledWith(2, prisma, 'u1', 'GOOGLE', null)
      expect(usage).toHaveLength(4)
      for (const entry of usage) {
        expect(entry).toMatchObject({
          provider: 'GOOGLE',
          model: 'test-model',
          purpose: 'DAILY_GEN',
        })
      }
      expect(getManagedLlmAdapter).not.toHaveBeenCalled()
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

    await expect(daily()).rejects.toThrow('upstream down')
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
        where: { userId: 'u1', cardId: { in: ['removed-bom'] }, state: 'NEW' },
      })
      expect(tx.dailyGenerationLog.delete).toHaveBeenCalledWith({ where: { id: 'log-old' } })
      expect(logged.map((l) => l.cardIds)).toEqual([['new-casa', 'new-sol']])
      // The old log has to be gone before the new one claims the same day.
      expect(tx.dailyGenerationLog.delete.mock.invocationCallOrder[0]).toBeLessThan(
        tx.dailyGenerationLog.create.mock.invocationCallOrder[0]!,
      )
    })

    it('keeps the old deck untouched when the LLM call fails', async () => {
      script = [new Error('upstream down')]
      const { daily, tx, prisma } = setup([], [], OLD_LOG)

      await expect(daily({ replace: true })).rejects.toThrow('upstream down')

      expect(prisma.$transaction).not.toHaveBeenCalled()
      expect(tx.userCardState.deleteMany).not.toHaveBeenCalled()
      expect(tx.dailyGenerationLog.delete).not.toHaveBeenCalled()
    })

    it('keeps the old deck untouched when the LLM only returns words the user has', async () => {
      script = [['livro', 'livro'], ['livro']]
      const { daily, prisma, tx } = setup([], [], OLD_LOG)

      await expect(daily({ replace: true })).rejects.toBeInstanceOf(NoNewWordsError)

      expect(prisma.$transaction).not.toHaveBeenCalled()
      expect(tx.dailyGenerationLog.delete).not.toHaveBeenCalled()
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

    await expect(daily()).rejects.toThrow(SyntaxError)
    expect(listRequests()).toHaveLength(2)
    expect(logged).toHaveLength(0)
  })

  it('does not ask again when the request itself fails', async () => {
    script = [new Error('upstream down'), ['casa', 'sol']]
    const { daily } = setup()

    await expect(daily()).rejects.toThrow('upstream down')
    expect(listRequests()).toHaveLength(1)
  })

  it('fails when the first request fails', async () => {
    script = [new Error('upstream down')]
    const { daily, logged } = setup()

    await expect(daily()).rejects.toThrow('upstream down')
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

    expect(tx.dailyGenerationLog.update).toHaveBeenCalledWith({
      where: { id: 'log1' },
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

describe('isAutomaticRetryPending', () => {
  const job = (data: { automatic?: boolean }, attemptsMade: number, attempts?: number) => ({
    data,
    attemptsMade,
    opts: { attempts },
  })

  it('is true for an automatic job with attempts left', () => {
    expect(isAutomaticRetryPending(job({ automatic: true }, 0, 3))).toBe(true)
    expect(isAutomaticRetryPending(job({ automatic: true }, 1, 3))).toBe(true)
  })

  it('is false on the last attempt, so the failure gets reported', () => {
    expect(isAutomaticRetryPending(job({ automatic: true }, 2, 3))).toBe(false)
  })

  it('is false for a job a person started, who decides about retrying', () => {
    expect(isAutomaticRetryPending(job({}, 0, 3))).toBe(false)
  })

  it('is false when the job has no retries configured', () => {
    expect(isAutomaticRetryPending(job({ automatic: true }, 0, undefined))).toBe(false)
  })
})

describe('fanOutDailyGeneration', () => {
  // 04:00 on 2026-11-18 in Taipei, still 2026-11-17 in UTC.
  const FOUR_AM_TAIPEI = new Date('2026-11-17T20:00:00Z')
  const TAIPEI_DAY = new Date('2026-11-18T00:00:00.000Z')

  function fanOutSetup(opts: { timezone?: string; hasDeck?: boolean } = {}) {
    const prisma = {
      user: {
        findMany: vi.fn(async () => [
          {
            id: 'u1',
            timezone: opts.timezone ?? 'Asia/Taipei',
            settings: { targetLanguageCode: 'pt-PT' },
          },
        ]),
      },
      dailyGenerationLog: {
        findUnique: vi.fn(async () => (opts.hasDeck ? { id: 'log1' } : null)),
      },
    }
    const jobs: { userId: string; generationDate: string; automatic: true }[] = []
    const queue = {
      add: vi.fn(
        async (
          _name: string,
          data: { userId: string; generationDate: string; automatic: true },
          _opts: object,
        ) => {
          jobs.push(data)
        },
      ),
    }
    const run = () =>
      fanOutDailyGeneration(prisma as unknown as PrismaClient, queue, FOUR_AM_TAIPEI)
    return { prisma, queue, jobs, run }
  }

  it('checks and queues the same date: the user’s local one', async () => {
    const { prisma, jobs, run } = fanOutSetup()

    expect(await run()).toBe(1)
    expect(prisma.dailyGenerationLog.findUnique).toHaveBeenCalledWith({
      where: {
        userId_generationDate_languageCode: {
          userId: 'u1',
          generationDate: TAIPEI_DAY,
          languageCode: 'pt-PT',
        },
      },
    })
    expect(jobs).toEqual([
      { userId: 'u1', generationDate: TAIPEI_DAY.toISOString(), automatic: true },
    ])
  })

  it('queues each daily job as automatic, with a few retries spread over time', async () => {
    const { queue, run } = fanOutSetup()
    await run()

    expect(queue.add).toHaveBeenCalledWith(
      'generateForUser',
      expect.objectContaining({ automatic: true }),
      expect.objectContaining({
        attempts: 3,
        backoff: { type: 'exponential', delay: 5 * 60000 },
      }),
    )
  })

  it('only considers users whose target language is enabled', async () => {
    const { prisma, run } = fanOutSetup()
    await run()

    expect(prisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          settings: { is: { targetLanguage: { is: { enabled: true } } } },
        }),
      }),
    )
  })

  it('skips users whose local hour is not the fan-out hour', async () => {
    const { run, queue } = fanOutSetup({ timezone: 'UTC' })

    expect(await run()).toBe(0)
    expect(queue.add).not.toHaveBeenCalled()
  })

  it('skips users who already have today’s deck', async () => {
    const { run, queue } = fanOutSetup({ hasDeck: true })

    expect(await run()).toBe(0)
    expect(queue.add).not.toHaveBeenCalled()
  })

  it('leads to a deck logged under the local date', async () => {
    script = [['casa', 'sol']]
    const { jobs, run } = fanOutSetup()
    const { daily, logged } = setup()
    await run()

    await daily({ date: new Date(jobs[0]!.generationDate) })

    expect(logged[0]!.generationDate).toEqual(TAIPEI_DAY)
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
