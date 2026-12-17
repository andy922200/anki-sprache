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
  /** How many units of the generate quota the incoming request would be counted as. */
  quotaUsed?: number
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
  // Top-ups used per day, counted for real; quota counters answer with the configured use count.
  const topUps = new Map<string, number>()
  const redis = {
    get: vi.fn(async (key: string): Promise<string | null> => topUps.get(key)?.toString() ?? null),
    set: vi.fn(async () => 'OK'),
    del: vi.fn(),
    incr: vi.fn(async (key: string) => {
      if (key.startsWith('quota:')) return opts.quotaUsed ?? 1
      topUps.set(key, (topUps.get(key) ?? 0) + 1)
      return topUps.get(key)!
    }),
    decr: vi.fn(async (key: string) => {
      topUps.set(key, (topUps.get(key) ?? 0) - 1)
      return topUps.get(key)!
    }),
    ttl: vi.fn(async () => 1500),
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
  return { app, prisma, redis, queues, topUps }
}

describe('generation routes with or without a Managed LLM configuration', () => {
  afterEach(() => {
    env.managedLlm = undefined
    getManagedLlmAdapter.mockClear()
  })

  it.each([false, true])(
    'requires BYOK for generation (Managed configured: %s)',
    async (configured) => {
      if (configured)
        env.managedLlm = {
          provider: 'OPENAI',
          model: 'change-me-managed-model',
          apiKey: 'change-me-managed-key',
        }
      const { app, prisma, queues } = await setup({ provider: 'GOOGLE', hasKey: false })
      const requests = [
        { url: '/generate/today?force=true', job: 'generateForUser' },
        { url: '/generate/more', payload: { count: 2 }, job: 'generateMoreForUser' },
        {
          url: '/generate/more',
          payload: { count: 2, fillShortfall: true },
          job: 'generateMoreForUser',
        },
      ]

      for (const { url, payload } of requests) {
        const res = await app.inject({ method: 'POST', url, payload })
        expect(res.statusCode).toBe(400)
        expect(res.json().message).toBe('LLM_API_KEY_MISSING:GOOGLE')
      }
      expect(queues.userGeneration.add).not.toHaveBeenCalled()

      prisma.llmApiKey.findUnique.mockResolvedValue({ id: 'byok-key-id' })
      for (const { url, payload, job } of requests) {
        const res = await app.inject({ method: 'POST', url, payload })
        expect(res.statusCode).toBe(202)
        expect(queues.userGeneration.add).toHaveBeenLastCalledWith(
          job,
          expect.objectContaining({ userId: 'u1' }),
        )
      }
      expect(prisma.llmApiKey.findUnique).toHaveBeenLastCalledWith({
        where: { userId_provider: { userId: 'u1', provider: 'GOOGLE' } },
      })
      expect(getManagedLlmAdapter).not.toHaveBeenCalled()
      await app.close()
    },
  )
})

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

describe('the hourly quota on POST /generate/today', () => {
  beforeEach(() => vi.clearAllMocks())

  const quotaCalls = (redis: { incr: { mock: { calls: unknown[][] } } }) =>
    redis.incr.mock.calls.filter(([key]) => String(key).startsWith('quota:'))
  const post = (app: Awaited<ReturnType<typeof setup>>['app'], query = '') =>
    app.inject({ method: 'POST', url: `/generate/today${query}` })

  it.each([
    ['no LLM provider is chosen', { provider: null, hasKey: false }],
    ['the provider has no key', { provider: 'GOOGLE', hasKey: false }],
    [
      'the target language is disabled',
      { provider: 'GOOGLE', hasKey: true, languageEnabled: false },
    ],
  ])('is not used up when %s', async (_reason, opts) => {
    const { app, redis, queues } = await setup(opts)

    expect((await post(app, '?force=true')).statusCode).toBe(400)

    expect(quotaCalls(redis)).toHaveLength(0)
    expect(queues.userGeneration.add).not.toHaveBeenCalled()
  })

  it('is not used up when today’s deck is already there', async () => {
    const { app, redis } = await setup({ provider: 'GOOGLE', hasKey: true })

    expect((await post(app)).statusCode).toBe(200)

    expect(quotaCalls(redis)).toHaveLength(0)
  })

  it('is used once per job actually queued, keyed by user and model', async () => {
    const { app, redis, queues } = await setup({ provider: 'GOOGLE', hasKey: true })

    expect((await post(app, '?force=true')).statusCode).toBe(202)

    expect(quotaCalls(redis)).toEqual([['quota:generate-today:u1:GOOGLE:default']])
    expect(queues.userGeneration.add).toHaveBeenCalledTimes(1)
  })

  it('refuses with 429 and says when to retry once it is spent, queueing nothing', async () => {
    const { app, queues } = await setup({ provider: 'GOOGLE', hasKey: true, quotaUsed: 1000 })

    const res = await post(app, '?force=true')

    expect(res.statusCode).toBe(429)
    expect(res.headers['retry-after']).toBe('1500')
    expect(queues.userGeneration.add).not.toHaveBeenCalled()
  })
})

describe('the hourly quota on POST /generate/more', () => {
  beforeEach(() => vi.clearAllMocks())

  const more = (app: Awaited<ReturnType<typeof setup>>['app']) =>
    app.inject({ method: 'POST', url: '/generate/more', payload: { count: 2 } })

  it('is not used up by a request that is refused before queueing', async () => {
    const { app, redis } = await setup({ provider: null, hasKey: false })

    expect((await more(app)).statusCode).toBe(400)

    expect(redis.incr.mock.calls.filter(([key]) => String(key).startsWith('quota:'))).toHaveLength(
      0,
    )
  })

  it('refuses with 429 and a retry time once it is spent', async () => {
    const { app, queues } = await setup({ provider: 'GOOGLE', hasKey: true, quotaUsed: 1000 })

    const res = await more(app)

    expect(res.statusCode).toBe(429)
    expect(res.headers['retry-after']).toBe('1500')
    expect(queues.userGeneration.add).not.toHaveBeenCalled()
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
    const topUpCounts = redis.incr.mock.calls.filter(([key]) => key.startsWith('gen:top-ups:'))
    expect(topUpCounts).toHaveLength(1)
    expect(queues.userGeneration.add).toHaveBeenCalledTimes(1)
  })

  const used = (topUps: Map<string, number>) => [...topUps.values()]

  it('refuses once the daily top-ups are used up', async () => {
    const { app, queues, topUps } = await setup({ provider: 'GOOGLE', hasKey: true })
    for (let i = 0; i < 3; i++) await post(app)

    const res = await post(app)

    expect(res.statusCode).toBe(409)
    expect(res.json().message).toBe('TOP_UP_LIMIT')
    expect(queues.userGeneration.add).toHaveBeenCalledTimes(3)
    expect(used(topUps)).toEqual([3])
  })

  it('holds the daily cap when requests arrive at once', async () => {
    const { app, prisma, queues } = await setup({ provider: 'GOOGLE', hasKey: true })
    // All five are let past the deck lookup together, so each reaches the cap check unaware.
    let waiting = 0
    let release = () => {}
    const allArrived = new Promise<void>((resolve) => {
      release = resolve
    })
    prisma.dailyGenerationLog.findUnique.mockImplementation(async () => {
      if (++waiting === 5) release()
      await allArrived
      return EXISTING_LOG
    })

    const codes = await Promise.all(
      Array.from({ length: 5 }, async () => (await post(app)).statusCode),
    )

    expect(codes.sort()).toEqual([202, 202, 202, 409, 409])
    expect(queues.userGeneration.add).toHaveBeenCalledTimes(3)
  })

  it('does not use up a top-up when the hourly quota refuses the request', async () => {
    const { app, topUps } = await setup({ provider: 'GOOGLE', hasKey: true, quotaUsed: 1000 })

    expect((await post(app)).statusCode).toBe(429)

    expect(used(topUps).every((n) => n === 0)).toBe(true)
  })

  it('does not use up a top-up when the job cannot be queued', async () => {
    const { app, queues, topUps } = await setup({ provider: 'GOOGLE', hasKey: true })
    queues.userGeneration.add.mockRejectedValueOnce(new Error('redis down'))

    expect((await post(app)).statusCode).toBe(500)

    expect(used(topUps).every((n) => n === 0)).toBe(true)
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
