import sensible from '@fastify/sensible'
import Fastify from 'fastify'
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Env } from '@/config/env.config.js'

const { env, getManagedLlmAdapter } = vi.hoisted(() => ({
  env: { managedLlm: undefined } as Pick<Env, 'managedLlm'>,
  getManagedLlmAdapter: vi.fn(() => {
    throw new Error('unexpected Managed LLM call')
  }),
}))
vi.mock('@/config/env.config.js', () => ({ isDev: true, env }))
vi.mock('@/shared/llm/managed-llm.js', () => ({ getManagedLlmAdapter }))
vi.mock('../cards.service.js', () => ({ ensureCardExamples: vi.fn() }))

const { cardsRoutes } = await import('../cards.routes.js')
const { ensureCardExamples } = await import('../cards.service.js')

// 2026-11-18 04:00 in Taipei (+8), but still 2026-11-17 in UTC.
const NOW = new Date('2026-11-17T20:00:00Z')

interface CardOptions {
  languageCode?: string
  gender?: string | null
  lemma?: string
}

const makeState = (cardId: string, options: CardOptions = {}) => ({
  cardId,
  due: new Date('2026-11-18T00:00:00Z'),
  state: 'REVIEW',
  reps: 3,
  lapses: 0,
  card: {
    id: cardId,
    languageCode: options.languageCode ?? 'de-DE',
    lemma: options.lemma ?? `lemma-${cardId}`,
    surfaceForm: null,
    partOfSpeech: 'NOUN',
    gender: options.gender ?? null,
    ipa: null,
    cefrLevel: 'A1',
    audioUrl: null,
    translations: [{ translation: `t-${cardId}` }],
    examples: [],
  },
})

interface SetupOpts extends CardOptions {
  logCardIds?: string[] | null
  reviewedCardIds?: string[]
  timezone?: string
}

async function setup(opts: SetupOpts = {}) {
  const prisma = {
    userSettings: {
      findUniqueOrThrow: vi.fn(async () => ({
        cefrLevel: 'A1',
        nativeLanguageCode: 'en-US',
        targetLanguageCode: opts.languageCode ?? 'de-DE',
      })),
    },
    user: {
      findUniqueOrThrow: vi.fn(async () => ({ timezone: opts.timezone ?? 'UTC' })),
    },
    dailyGenerationLog: {
      findUnique: vi.fn(async () =>
        opts.logCardIds == null ? null : { cardIds: opts.logCardIds },
      ),
    },
    reviewLog: {
      findMany: vi.fn(async (_args: unknown) =>
        (opts.reviewedCardIds ?? []).map((cardId) => ({ cardId })),
      ),
    },
    userCardState: {
      count: vi.fn(async (_args: unknown) => 0),
      // Deliberately unordered: the route must sort by its own card order.
      findMany: vi.fn(async (args: { where: { cardId: { in: string[] } } }) =>
        [...args.where.cardId.in].reverse().map((id) => makeState(id, opts)),
      ),
    },
  }

  const app = Fastify()
  app.setValidatorCompiler(validatorCompiler)
  app.setSerializerCompiler(serializerCompiler)
  await app.register(sensible)
  app.decorate('prisma', prisma as never)
  app.decorate('redis', {} as never)
  app.decorate('authenticate', async (req) => {
    Object.assign(req, { user: { userId: 'u1' } })
  })
  await app.register(cardsRoutes, { prefix: '/cards' })
  await app.ready()
  return { app, prisma }
}

const getToday = (app: Awaited<ReturnType<typeof setup>>['app']) =>
  app.inject({ method: 'GET', url: '/cards/today' })

describe('POST /cards/:id/examples/ensure', () => {
  afterEach(() => {
    env.managedLlm = undefined
    vi.clearAllMocks()
  })

  it.each([false, true])(
    'delegates to the card service (Managed configured: %s)',
    async (configured) => {
      if (configured)
        env.managedLlm = {
          provider: 'GOOGLE',
          model: 'change-me-managed-model',
          apiKey: 'change-me-managed-key',
          dailyRequestLimit: 10,
        }
      const { app, prisma } = await setup()
      const card = makeState('a').card
      Object.assign(prisma, {
        vocabularyCard: {
          findUnique: vi.fn(async () => ({ languageCode: card.languageCode })),
          findUniqueOrThrow: vi.fn(async () => card),
        },
      })
      Object.assign(prisma.userCardState, { findUnique: vi.fn(async () => null) })

      const res = await app.inject({ method: 'POST', url: '/cards/a/examples/ensure' })

      expect(res.statusCode).toBe(200)
      expect(res.json()).toMatchObject({ id: 'a' })
      expect(ensureCardExamples).toHaveBeenCalledWith(prisma, app.redis, 'u1', 'a')
      expect(getManagedLlmAdapter).not.toHaveBeenCalled()
      await app.close()
    },
  )
})

describe('GET /cards/today', () => {
  beforeEach(() => {
    // Date only: Fastify's inject relies on real timers.
    vi.useFakeTimers({ toFake: ['Date'], now: NOW })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("returns today's deck followed by cards reviewed today, without duplicates", async () => {
    const { app } = await setup({ logCardIds: ['a', 'b'], reviewedCardIds: ['b', 'c', 'd'] })

    const res = await getToday(app)

    expect(res.statusCode).toBe(200)
    expect(res.json().map((c: { id: string }) => c.id)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('still returns reviewed cards when no deck was generated today', async () => {
    const { app } = await setup({ logCardIds: null, reviewedCardIds: ['x'] })

    const res = await getToday(app)

    expect(res.json().map((c: { id: string }) => c.id)).toEqual(['x'])
  })

  it('returns an empty list, without a state query, when nothing was touched today', async () => {
    const { app, prisma } = await setup({ logCardIds: null, reviewedCardIds: [] })

    const res = await getToday(app)

    expect(res.json()).toEqual([])
    expect(prisma.userCardState.findMany).not.toHaveBeenCalled()
  })

  it("looks up both the deck and the reviews by the user's local day", async () => {
    const { app, prisma } = await setup({
      logCardIds: ['a'],
      reviewedCardIds: [],
      timezone: 'Asia/Taipei',
    })

    await getToday(app)

    expect(prisma.dailyGenerationLog.findUnique).toHaveBeenCalledWith({
      where: {
        userId_generationDate_languageCode: {
          userId: 'u1',
          generationDate: new Date('2026-11-18T00:00:00.000Z'),
          languageCode: 'de-DE',
        },
      },
    })
    const reviewQuery = prisma.reviewLog.findMany.mock.calls[0]?.[0] as {
      where: { userId: string; reviewedAt: { gte: Date; lt: Date } }
      distinct: string[]
    }
    expect(reviewQuery.where.userId).toBe('u1')
    expect(reviewQuery.where.reviewedAt).toEqual({
      gte: new Date('2026-11-17T16:00:00.000Z'),
      lt: new Date('2026-11-18T16:00:00.000Z'),
    })
    expect(reviewQuery.distinct).toEqual(['cardId'])
  })

  it('only loads cards of the learner’s current target language', async () => {
    const { app, prisma } = await setup({ logCardIds: ['a'], reviewedCardIds: ['b'] })

    await getToday(app)

    expect(prisma.userCardState.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId: 'u1',
          cardId: { in: ['a', 'b'] },
          card: { is: { languageCode: 'de-DE' } },
        },
      }),
    )
  })
})

describe('card article', () => {
  it.each([
    ['de-DE', 'MASCULINE', 'der'],
    ['de-DE', 'FEMININE', 'die'],
    ['de-DE', 'NEUTER', 'das'],
    ['pt-PT', 'FEMININE', 'a'],
    ['fr-FR', 'MASCULINE', 'le'],
    ['es-ES', 'FEMININE', 'la'],
  ])('shows the %s article of a %s noun as %j', async (languageCode, gender, article) => {
    const { app } = await setup({ logCardIds: ['a'], languageCode, gender })

    const [card] = (await getToday(app)).json()

    expect(card.article).toBe(article)
  })

  it.each([
    ['FEMININE', 'eau', "l'"],
    ['MASCULINE', 'ami', "l'"],
    ['FEMININE', 'maison', 'la'],
    ['MASCULINE', 'haricot', 'le'],
  ])('elides the French article of a %s noun "%s" to %j', async (gender, lemma, article) => {
    const { app } = await setup({ logCardIds: ['a'], languageCode: 'fr-FR', gender, lemma })

    const [card] = (await getToday(app)).json()

    expect(card.article).toBe(article)
  })

  it('has no article for a card without a gender', async () => {
    const { app } = await setup({ logCardIds: ['a'], languageCode: 'fr-FR', gender: null })

    const [card] = (await getToday(app)).json()

    expect(card.article).toBeNull()
  })
})

describe('GET /cards/:id caching', () => {
  const makeCard = () => ({
    ...makeState('a').card,
    updatedAt: new Date('2026-11-01T00:00:00Z'),
    translations: [] as { translation: string }[],
    examples: [
      {
        id: 'e1',
        text: 'Das Haus ist alt.',
        audioUrl: null as string | null,
        orderIndex: 0,
        translations: [] as { translation: string }[],
      },
    ],
  })

  async function setupCard() {
    const card = makeCard()
    const { app, prisma } = await setup()
    Object.assign(prisma, { vocabularyCard: { findUnique: vi.fn(async () => card) } })
    Object.assign(prisma.userCardState, { findUnique: vi.fn(async () => null) })
    const get = (etag?: string) =>
      app.inject({
        method: 'GET',
        url: '/cards/a',
        headers: etag ? { 'if-none-match': etag } : {},
      })
    return { card, get }
  }

  it('answers 304 while the response would be the same', async () => {
    const { get } = await setupCard()

    const first = await get()
    const second = await get(String(first.headers.etag))

    expect(second.statusCode).toBe(304)
  })

  // None of these writes touches VocabularyCard.updatedAt.
  it.each<[string, (card: ReturnType<typeof makeCard>) => void]>([
    ['a new example', (c) => c.examples.push({ ...c.examples[0]!, id: 'e2', orderIndex: 1 })],
    ['an example translation', (c) => c.examples[0]!.translations.push({ translation: 'old' })],
    ['example audio', (c) => Object.assign(c.examples[0]!, { audioUrl: 'https://a.test/e.mp3' })],
    ['a card translation', (c) => c.translations.push({ translation: 'house' })],
  ])('sends the card again after it gains %s', async (_name, change) => {
    const { card, get } = await setupCard()
    const first = await get()

    change(card)
    const second = await get(String(first.headers.etag))

    expect(second.statusCode).toBe(200)
    expect(second.headers.etag).not.toBe(first.headers.etag)
  })
})

describe('GET /cards/due/count', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('counts every due card of the target language, past the review limit', async () => {
    const { app, prisma } = await setup({ languageCode: 'pt-PT' })
    prisma.userCardState.count.mockResolvedValue(37)

    const res = await app.inject({ method: 'GET', url: '/cards/due/count' })

    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ total: 37 })
    expect(prisma.userCardState.count).toHaveBeenCalledWith({
      where: { userId: 'u1', due: { lte: NOW }, card: { is: { languageCode: 'pt-PT' } } },
    })
  })
})
