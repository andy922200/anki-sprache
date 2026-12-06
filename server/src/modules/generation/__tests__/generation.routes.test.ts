import sensible from '@fastify/sensible'
import Fastify from 'fastify'
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/config/env.config.js', () => ({ isDev: true, env: {} }))
vi.mock('@/shared/plugins/bullmq.plugin.js', () => ({ QUEUE_NAMES: {} }))

const { generationRoutes } = await import('../generation.routes.js')

const EXISTING_LOG = { id: 'log1', cardIds: ['c1', 'c2'], provider: 'GOOGLE' }

async function setup(opts: {
  provider: string | null
  hasKey: boolean
  timezone?: string
  languageEnabled?: boolean
  recentFailure?: string
  jobInFlight?: boolean
}) {
  const prisma = {
    user: {
      findUniqueOrThrow: vi.fn(async () => ({ timezone: opts.timezone ?? 'UTC' })),
    },
    llmUsageLog: {
      findFirst: vi.fn(async () => (opts.recentFailure ? { errorCode: opts.recentFailure } : null)),
    },
    userSettings: {
      findUnique: vi.fn(async () => ({
        preferredLlmProvider: opts.provider,
        preferredLlmModel: null,
      })),
      findUniqueOrThrow: vi.fn(async () => ({
        targetLanguageCode: 'pt',
        targetLanguage: { enabled: opts.languageEnabled ?? true },
        preferredLlmProvider: opts.provider,
      })),
    },
    dailyGenerationLog: {
      findUnique: vi.fn(async () => EXISTING_LOG),
      delete: vi.fn(async () => EXISTING_LOG),
    },
    llmApiKey: { findUnique: vi.fn(async () => (opts.hasKey ? { id: 'k1' } : null)) },
    userCardState: { deleteMany: vi.fn(async () => ({ count: 2 })) },
    $transaction: vi.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
  }
  const redis = {
    keys: vi.fn(async () => []),
    get: vi.fn(async (_key: string): Promise<string | null> => null),
    del: vi.fn(),
    incr: vi.fn(async () => 1),
    expire: vi.fn(),
  }
  const queues = {
    userGeneration: {
      add: vi.fn(async () => ({ id: 'job1' })),
      getJobs: vi.fn(async () => (opts.jobInFlight ? [{ data: { userId: 'u1' } }] : [])),
    },
  }

  const app = Fastify()
  app.setValidatorCompiler(validatorCompiler)
  app.setSerializerCompiler(serializerCompiler)
  await app.register(sensible)
  app.decorate('prisma', prisma as never)
  app.decorate('redis', redis as never)
  app.decorate('queues', queues as never)
  app.decorate('authenticate', async (req) => {
    Object.assign(req, { user: { userId: 'u1' } })
  })
  await app.register(generationRoutes, { prefix: '/generate' })
  await app.ready()
  return { app, prisma, redis, queues }
}

describe('POST /generate/today?force=true', () => {
  beforeEach(() => vi.clearAllMocks())

  it('keeps today’s cards when no provider is set', async () => {
    const { app, prisma, queues } = await setup({ provider: null, hasKey: false })
    const res = await app.inject({ method: 'POST', url: '/generate/today?force=true' })
    expect(res.statusCode).toBe(400)
    expect(res.json().message).toBe('LLM_PROVIDER_NOT_SET')
    expect(prisma.$transaction).not.toHaveBeenCalled()
    expect(prisma.userCardState.deleteMany).not.toHaveBeenCalled()
    expect(prisma.dailyGenerationLog.delete).not.toHaveBeenCalled()
    expect(queues.userGeneration.add).not.toHaveBeenCalled()
  })

  it('keeps today’s cards when the provider has no key', async () => {
    const { app, prisma, queues } = await setup({ provider: 'GOOGLE', hasKey: false })
    const res = await app.inject({ method: 'POST', url: '/generate/today?force=true' })
    expect(res.statusCode).toBe(400)
    expect(res.json().message).toBe('LLM_API_KEY_MISSING:GOOGLE')
    expect(prisma.$transaction).not.toHaveBeenCalled()
    expect(prisma.userCardState.deleteMany).not.toHaveBeenCalled()
    expect(prisma.dailyGenerationLog.delete).not.toHaveBeenCalled()
    expect(queues.userGeneration.add).not.toHaveBeenCalled()
  })

  it('leaves today’s cards alone and asks the worker to replace them once preflight passes', async () => {
    const { app, prisma, queues } = await setup({ provider: 'GOOGLE', hasKey: true })
    const res = await app.inject({ method: 'POST', url: '/generate/today?force=true' })
    expect(res.statusCode).toBe(202)
    expect(res.json()).toEqual({ jobId: 'job1', status: 'queued' })
    // The old deck goes only when the new one exists, and that is the worker's call.
    expect(prisma.$transaction).not.toHaveBeenCalled()
    expect(prisma.userCardState.deleteMany).not.toHaveBeenCalled()
    expect(prisma.dailyGenerationLog.delete).not.toHaveBeenCalled()
    expect(queues.userGeneration.add).toHaveBeenCalledWith(
      'generateForUser',
      expect.objectContaining({ userId: 'u1', replace: true }),
    )
  })
})

describe('GET /generate/status after a failed regenerate', () => {
  // The old deck stays on record while a regenerate runs, so the deck being there says nothing
  // about whether the new run worked.
  const status = async (opts: { recentFailure?: string; jobInFlight?: boolean }) => {
    const { app } = await setup({ provider: 'GOOGLE', hasKey: true, ...opts })
    return (await app.inject({ method: 'GET', url: '/generate/status' })).json()
  }

  it('reports the failure once no job is left to retry', async () => {
    const body = await status({ recentFailure: 'models/x is not found' })

    expect(body).toMatchObject({
      done: true,
      cardIds: ['c1', 'c2'],
      lastError: 'models/x is not found',
    })
  })

  it('stays quiet while a job is still queued, active or retrying', async () => {
    const body = await status({ recentFailure: 'models/x is not found', jobInFlight: true })

    expect(body.lastError).toBeNull()
  })

  it('reports no error when nothing failed', async () => {
    expect((await status({})).lastError).toBeNull()
  })
})

describe('POST /generate/today without force', () => {
  it('returns already-done and deletes nothing', async () => {
    const { app, prisma, queues } = await setup({ provider: 'GOOGLE', hasKey: true })
    const res = await app.inject({ method: 'POST', url: '/generate/today' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ status: 'already-done', cardIds: ['c1', 'c2'] })
    expect(prisma.$transaction).not.toHaveBeenCalled()
    expect(queues.userGeneration.add).not.toHaveBeenCalled()
  })
})

describe('POST /generate/more with fillShortfall', () => {
  beforeEach(() => vi.clearAllMocks())

  const post = (app: Awaited<ReturnType<typeof setup>>['app']) =>
    app.inject({
      method: 'POST',
      url: '/generate/more',
      payload: { count: 2, fillShortfall: true },
    })

  it('queues the top-up and counts it against the day', async () => {
    const { app, redis, queues } = await setup({ provider: 'GOOGLE', hasKey: true })
    const res = await post(app)

    expect(res.statusCode).toBe(202)
    expect(redis.incr).toHaveBeenCalledTimes(1)
    expect(queues.userGeneration.add).toHaveBeenCalledTimes(1)
  })

  it('refuses once the daily top-ups are used up', async () => {
    const { app, redis, queues } = await setup({ provider: 'GOOGLE', hasKey: true })
    redis.get.mockImplementation(async (key: string) =>
      key.startsWith('gen:top-ups:') ? '3' : null,
    )
    const res = await post(app)

    expect(res.statusCode).toBe(409)
    expect(queues.userGeneration.add).not.toHaveBeenCalled()
  })
})

describe.each([
  {
    // 04:00 on the 18th in Taipei, still the 17th in UTC.
    timezone: 'Asia/Taipei',
    now: '2026-11-17T20:00:00Z',
    day: '2026-11-18',
  },
  {
    // 19:00 on the 17th in Los Angeles, already the 18th in UTC.
    timezone: 'America/Los_Angeles',
    now: '2026-11-18T03:00:00Z',
    day: '2026-11-17',
  },
])('“today” is the user’s local date ($timezone)', ({ timezone, now, day }) => {
  const generationDate = new Date(`${day}T00:00:00.000Z`)
  const logLookup = {
    where: {
      userId_generationDate_languageCode: { userId: 'u1', generationDate, languageCode: 'pt' },
    },
  }
  const ready = () => setup({ provider: 'GOOGLE', hasKey: true, timezone })

  beforeEach(() => {
    vi.clearAllMocks()
    // Date only: Fastify's inject relies on real timers.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(now) })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('POST /today looks up and queues that date', async () => {
    const { app, prisma, queues } = await ready()
    prisma.dailyGenerationLog.findUnique.mockResolvedValue(null as never)

    await app.inject({ method: 'POST', url: '/generate/today' })

    expect(prisma.dailyGenerationLog.findUnique).toHaveBeenCalledWith(logLookup)
    expect(queues.userGeneration.add).toHaveBeenCalledWith(
      'generateForUser',
      expect.objectContaining({ generationDate: generationDate.toISOString() }),
    )
  })

  it('GET /status reads that date’s deck and top-up count', async () => {
    const { app, prisma, redis } = await ready()

    const res = await app.inject({ method: 'GET', url: '/generate/status' })

    expect(res.statusCode).toBe(200)
    expect(prisma.dailyGenerationLog.findUnique).toHaveBeenCalledWith(logLookup)
    expect(redis.get).toHaveBeenCalledWith(`gen:top-ups:u1:${day}`)
  })

  it('POST /more extends that date’s deck and counts the top-up against it', async () => {
    const { app, prisma, redis, queues } = await ready()

    await app.inject({
      method: 'POST',
      url: '/generate/more',
      payload: { count: 2, fillShortfall: true },
    })

    expect(prisma.dailyGenerationLog.findUnique).toHaveBeenCalledWith(logLookup)
    expect(redis.incr).toHaveBeenCalledWith(`gen:top-ups:u1:${day}`)
    expect(queues.userGeneration.add).toHaveBeenCalledWith(
      'generateMoreForUser',
      expect.objectContaining({ generationDate: generationDate.toISOString() }),
    )
  })
})

describe('a target language that has been disabled', () => {
  beforeEach(() => vi.clearAllMocks())

  it('refuses a forced regenerate before it drops today’s cards', async () => {
    const { app, prisma, queues } = await setup({
      provider: 'GOOGLE',
      hasKey: true,
      languageEnabled: false,
    })
    const res = await app.inject({ method: 'POST', url: '/generate/today?force=true' })

    expect(res.statusCode).toBe(400)
    expect(res.json().message).toBe('TARGET_LANGUAGE_DISABLED')
    expect(prisma.$transaction).not.toHaveBeenCalled()
    expect(queues.userGeneration.add).not.toHaveBeenCalled()
  })

  it('refuses more words and does not use up a top-up', async () => {
    const { app, redis, queues } = await setup({
      provider: 'GOOGLE',
      hasKey: true,
      languageEnabled: false,
    })
    const res = await app.inject({
      method: 'POST',
      url: '/generate/more',
      payload: { count: 2, fillShortfall: true },
    })

    expect(res.statusCode).toBe(400)
    expect(res.json().message).toBe('TARGET_LANGUAGE_DISABLED')
    expect(redis.incr).not.toHaveBeenCalled()
    expect(queues.userGeneration.add).not.toHaveBeenCalled()
  })

  it.each([
    [true, true],
    [false, false],
  ])('reports targetLanguageEnabled=%s as %s in the status', async (enabled, expected) => {
    const { app } = await setup({ provider: 'GOOGLE', hasKey: true, languageEnabled: enabled })
    const res = await app.inject({ method: 'GET', url: '/generate/status' })

    expect(res.statusCode).toBe(200)
    expect(res.json().targetLanguageEnabled).toBe(expected)
  })
})
