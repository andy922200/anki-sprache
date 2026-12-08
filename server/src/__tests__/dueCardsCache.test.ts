import sensible from '@fastify/sensible'
import Fastify from 'fastify'
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/config/env.config.js', () => ({ isDev: true, env: {} }))
vi.mock('@/modules/cards/cards.service.js', () => ({ ensureCardExamples: vi.fn() }))

const { cardsRoutes } = await import('@/modules/cards/cards.routes.js')
const { reviewsRoutes } = await import('@/modules/reviews/reviews.routes.js')

// Enough of Redis for the due-card cache; expiry is left out.
function fakeRedis() {
  const store = new Map<string, string>()
  return {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    setex: vi.fn(async (key: string, _ttl: number, value: string) => {
      store.set(key, value)
    }),
    incr: vi.fn(async (key: string) => {
      const next = Number(store.get(key) ?? 0) + 1
      store.set(key, String(next))
      return next
    }),
    keys: vi.fn(async (pattern: string) =>
      [...store.keys()].filter((key) => key.startsWith(pattern.slice(0, -1))),
    ),
    del: vi.fn(async (...keys: string[]) => {
      for (const key of keys) store.delete(key)
    }),
  }
}

async function setup() {
  const savedState = {
    id: 's1',
    due: new Date(),
    stability: 1,
    difficulty: 5,
    state: 'LEARNING',
    reps: 1,
    lapses: 0,
    lastReview: new Date(),
  }
  const tx = {
    userCardState: {
      createMany: vi.fn(async () => ({ count: 1 })),
      findUniqueOrThrow: vi.fn(async () => savedState),
    },
    reviewLog: { create: vi.fn(async () => ({})) },
  }
  const prisma = {
    userSettings: {
      findUniqueOrThrow: vi.fn(async () => ({
        cefrLevel: 'A1',
        nativeLanguageCode: 'en',
        targetLanguageCode: 'de',
        maxDueCards: 50,
      })),
    },
    vocabularyCard: { findUnique: vi.fn(async () => ({ id: 'c1' })) },
    userCardState: {
      findMany: vi.fn(async (): Promise<never[]> => []),
      findUnique: vi.fn(async () => null),
    },
    $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
  }
  const redis = fakeRedis()

  const app = Fastify()
  app.setValidatorCompiler(validatorCompiler)
  app.setSerializerCompiler(serializerCompiler)
  await app.register(sensible)
  app.decorate('prisma', prisma as never)
  app.decorate('redis', redis as never)
  app.decorate('authenticate', async (req) => {
    Object.assign(req, { user: { userId: String(req.headers['x-user'] ?? 'u1') } })
  })
  await app.register(cardsRoutes, { prefix: '/cards' })
  await app.register(reviewsRoutes, { prefix: '/reviews' })
  await app.ready()

  const due = async (userId = 'u1') => {
    const res = await app.inject({ url: '/cards/due', headers: { 'x-user': userId } })
    return res.headers['x-cache']
  }
  const review = () =>
    app.inject({
      method: 'POST',
      url: '/reviews',
      payload: { cardId: 'c1', rating: 'GOOD', mode: 'FLIP', durationMs: null },
    })
  return { prisma, redis, due, review }
}

describe('the due-card cache', () => {
  it('is rebuilt after a review', async () => {
    const { due, review } = await setup()
    expect(await due()).toBe('MISS')
    expect(await due()).toBe('HIT')

    await review()

    expect(await due()).toBe('MISS')
  })

  it('is dropped without scanning the keyspace', async () => {
    const { redis, due, review } = await setup()
    await due()

    await review()

    expect(redis.keys).not.toHaveBeenCalled()
  })

  it('does not keep an answer that was being read while a review landed', async () => {
    const { prisma, due, review } = await setup()
    prisma.userCardState.findMany.mockImplementationOnce(async () => {
      await review()
      return []
    })
    await due()

    expect(await due()).toBe('MISS')
  })

  it("leaves other users' entries alone", async () => {
    const { due, review } = await setup()
    await due('u2')

    await review()

    expect(await due('u2')).toBe('HIT')
  })
})
