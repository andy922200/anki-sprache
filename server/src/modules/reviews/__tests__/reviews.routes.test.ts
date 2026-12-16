import sensible from '@fastify/sensible'
import Fastify from 'fastify'
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_REVIEW_DURATION_MS } from '@/config/limits.config.js'

vi.mock('@/config/env.config.js', () => ({ isDev: true, env: {} }))

const { reviewsRoutes } = await import('../reviews.routes.js')

interface StateRow {
  id: string
  due: Date
  stability: number
  difficulty: number
  scheduledDays: number
  learningSteps: number
  reps: number
  lapses: number
  state: string
  lastReview: Date | null
}

const LEARNING_STATE: StateRow = {
  id: 's1',
  due: new Date(),
  stability: 1,
  difficulty: 5,
  scheduledDays: 0,
  learningSteps: 1,
  reps: 1,
  lapses: 0,
  state: 'LEARNING',
  lastReview: new Date(Date.now() - 10 * 60000),
}

// One card's state, written the way Postgres would: a condition that no longer holds writes
// nothing, and a second row for the same user and card is refused.
function stateTable(initial: StateRow | null) {
  let row = initial
  const insert = (data: Partial<StateRow>) => {
    row = { ...LEARNING_STATE, ...data }
    return { ...row }
  }
  return {
    findUnique: vi.fn(async () => row && { ...row }),
    findUniqueOrThrow: vi.fn(async () => ({ ...row! })),
    create: vi.fn(async ({ data }: { data: Partial<StateRow> }) => {
      if (row) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
      return insert(data)
    }),
    createMany: vi.fn(async ({ data }: { data: Partial<StateRow> }) => {
      if (row) return { count: 0 }
      insert(data)
      return { count: 1 }
    }),
    update: vi.fn(async ({ data }: { data: Partial<StateRow> }) => insert({ ...row, ...data })),
    updateMany: vi.fn(
      async ({ where, data }: { where: { reps: number }; data: Partial<StateRow> }) => {
        if (row?.reps !== where.reps) return { count: 0 }
        insert({ ...row, ...data })
        return { count: 1 }
      },
    ),
  }
}

async function setup(initial: StateRow | null = null) {
  const states = stateTable(initial)
  const tx = { userCardState: states, reviewLog: { create: vi.fn(async () => ({})) } }
  const prisma = {
    vocabularyCard: { findUnique: vi.fn(async () => ({ id: 'c1' })) },
    userCardState: states,
    $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
  }
  const redis = { incr: vi.fn() }

  const app = Fastify()
  app.setValidatorCompiler(validatorCompiler)
  app.setSerializerCompiler(serializerCompiler)
  await app.register(sensible)
  app.decorate('prisma', prisma as never)
  app.decorate('redis', redis as never)
  app.decorate('authenticate', async (req) => {
    Object.assign(req, { user: { userId: 'u1' } })
  })
  await app.register(reviewsRoutes, { prefix: '/reviews' })
  await app.ready()
  return { app, tx, states }
}

const post = (app: Awaited<ReturnType<typeof setup>>['app'], durationMs: unknown, reps?: number) =>
  app.inject({
    method: 'POST',
    url: '/reviews',
    payload: { cardId: 'c1', rating: 'GOOD', mode: 'FLIP', durationMs, reps },
  })

describe('POST /reviews durationMs', () => {
  beforeEach(() => vi.clearAllMocks())

  it('stores null when the client reports an untrustworthy duration', async () => {
    const { app, tx } = await setup()
    const res = await post(app, null)
    expect(res.statusCode).toBe(200)
    expect(tx.reviewLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ durationMs: null }),
    })
  })

  it('stores a duration at the limit as-is', async () => {
    const { app, tx } = await setup()
    const res = await post(app, MAX_REVIEW_DURATION_MS)
    expect(res.statusCode).toBe(200)
    expect(tx.reviewLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ durationMs: MAX_REVIEW_DURATION_MS }),
    })
  })

  it('rejects a duration over the limit', async () => {
    const { app, tx } = await setup()
    const res = await post(app, MAX_REVIEW_DURATION_MS + 1)
    expect(res.statusCode).toBe(400)
    expect(tx.reviewLog.create).not.toHaveBeenCalled()
  })

  it('rejects a negative duration and a string', async () => {
    const { app } = await setup()
    expect((await post(app, -1)).statusCode).toBe(400)
    expect((await post(app, '1000')).statusCode).toBe(400)
  })
})

describe('two reviews of the same card at once', () => {
  it.each([
    ['a card under review', LEARNING_STATE],
    ['a card without a state yet', null],
  ])('records %s once', async (_case, initial) => {
    const { app, tx, states } = await setup(initial)
    const read = states.findUnique.getMockImplementation()!
    let other: Awaited<ReturnType<typeof post>> | undefined
    // The other request runs from start to end between this one's read and its write.
    states.findUnique.mockImplementationOnce(async () => {
      const seen = await read()
      other = await post(app, 1000)
      return seen
    })

    const late = await post(app, 2000)

    expect(other!.statusCode).toBe(200)
    expect(late.statusCode).toBe(200)
    expect(tx.reviewLog.create).toHaveBeenCalledTimes(1)
    expect(late.json().state).toEqual(other!.json().state)
  })
})

// A client says how many reviews the card had when it showed it.
describe('a rating of a card that has been reviewed since the client loaded it', () => {
  const inAnHour = () => new Date(Date.now() + 60 * 60000)
  const anHourAgo = () => new Date(Date.now() - 60 * 60000)

  it.each([
    ['a card under review', LEARNING_STATE, 1],
    ['a card without a state yet', null, 0],
  ])('is not counted again when the same rating of %s is resent', async (_case, initial, reps) => {
    const { app, tx } = await setup(initial)

    const first = await post(app, 1000, reps)
    const again = await post(app, 2000, reps)

    expect(again.statusCode).toBe(200)
    expect(tx.reviewLog.create).toHaveBeenCalledTimes(1)
    expect(again.json().state).toEqual(first.json().state)
  })

  it('leaves the schedule as the other review set it', async () => {
    const { app, tx, states } = await setup({ ...LEARNING_STATE, reps: 3, due: inAnHour() })

    const res = await post(app, 1000, 2)

    expect(res.json().state.reps).toBe(3)
    expect(states.updateMany).not.toHaveBeenCalled()
    expect(tx.reviewLog.create).not.toHaveBeenCalled()
  })

  // A tab left open for days: by then the card is due again and this really is another review.
  it('is counted once the card is due again', async () => {
    const { app, tx } = await setup({ ...LEARNING_STATE, reps: 3, due: anHourAgo() })

    const res = await post(app, 1000, 2)

    expect(res.json().state.reps).toBe(4)
    expect(tx.reviewLog.create).toHaveBeenCalledTimes(1)
  })

  it('is counted when the client sends no count, as older pages do', async () => {
    const { app, tx } = await setup({ ...LEARNING_STATE, reps: 3, due: inAnHour() })

    await post(app, 1000)

    expect(tx.reviewLog.create).toHaveBeenCalledTimes(1)
  })
})

// Characterization: the logbook shows the translation in the user's native language and falls
// back to an empty string, not an error, when the card has none in that language.
describe('GET /reviews/logbook translation', () => {
  async function setupLogbook(translations: { translation: string }[]) {
    const prisma = {
      userSettings: { findUniqueOrThrow: vi.fn(async () => ({ nativeLanguageCode: 'zh-TW' })) },
      reviewLog: {
        findMany: vi.fn(async () => [
          {
            id: 'l1',
            cardId: 'c1',
            card: { lemma: 'Haus', translations },
            rating: 'GOOD',
            mode: 'FLIP',
            durationMs: 1000,
            reviewedAt: new Date('2026-12-16T00:00:00Z'),
            stateBefore: 'NEW',
            stateAfter: 'LEARNING',
          },
        ]),
      },
    }
    const app = Fastify()
    app.setValidatorCompiler(validatorCompiler)
    app.setSerializerCompiler(serializerCompiler)
    await app.register(sensible)
    app.decorate('prisma', prisma as never)
    app.decorate('authenticate', async (req) => {
      Object.assign(req, { user: { userId: 'u1' } })
    })
    await app.register(reviewsRoutes, { prefix: '/reviews' })
    await app.ready()
    return { app, prisma }
  }

  it('asks for the translation in the native language of the user', async () => {
    const { app, prisma } = await setupLogbook([{ translation: '房子' }])

    const res = await app.inject({ url: '/reviews/logbook' })

    expect(res.json().entries[0]).toMatchObject({ lemma: 'Haus', translation: '房子' })
    expect(prisma.reviewLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        include: {
          card: { include: { translations: { where: { nativeLanguageCode: 'zh-TW' } } } },
        },
      }),
    )
  })

  it('lists a card that has no translation in that language with an empty one', async () => {
    const { app } = await setupLogbook([])

    const res = await app.inject({ url: '/reviews/logbook' })

    expect(res.statusCode).toBe(200)
    expect(res.json().entries[0]).toMatchObject({ lemma: 'Haus', translation: '' })
  })
})
