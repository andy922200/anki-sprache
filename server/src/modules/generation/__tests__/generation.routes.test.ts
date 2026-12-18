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
        cefrLevel: 'A1',
        nativeLanguageCode: 'zh-TW',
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
  const used = new Map<string, number>()
  const expiresAt = 1893456000000
  const redis = {
    get: vi.fn(async (key: string): Promise<string | null> => topUps.get(key)?.toString() ?? null),
    set: vi.fn(async () => 'OK'),
    del: vi.fn(),
    eval: vi.fn(
      async (
        script: string,
        _keys: number,
        key: string,
        limit: number | string,
        _window?: number,
      ) => {
        if (!key.startsWith('quota:') && !key.startsWith('gen:top-ups:')) return 1
        const counter = key.startsWith('quota:') ? used : topUps
        const previous = counter.get(key) ?? 0
        if (script.includes("redis.call('DECR'") && String(limit).includes(':refund:')) {
          counter.set(key, Math.max(0, previous - 1))
          return 1
        }
        if (previous >= Number(limit) || (key.startsWith('quota:') && opts.quotaUsed === 1000))
          return -1500
        counter.set(key, previous + 1)
        return expiresAt
      },
    ),
  }
  const queues = {
    userGeneration: {
      add: vi.fn(async (_name: string, _data: unknown, options: { jobId: string }) => ({
        id: options.jobId,
      })),
      getDeduplicationJobId: vi.fn<(_: string) => Promise<string | null>>(async () => null),
      getJob: vi.fn<(_: string) => Promise<unknown>>(async () =>
        opts.jobInFlight
          ? { id: 'job1', data: { userId: 'u1' }, getState: async () => 'active' }
          : undefined,
      ),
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

describe('generation requests without BYOK', () => {
  it.each([false, true])(
    'queues each explicit action with no user key (preferred provider set: %s)',
    async (selected) => {
      const { app, prisma, queues } = await setup({
        provider: selected ? 'GOOGLE' : null,
        hasKey: false,
      })
      const requests = [
        { url: '/generate/today?force=true', payload: undefined },
        { url: '/generate/more', payload: { count: 2 } },
        { url: '/generate/more', payload: { count: 2, fillShortfall: true } },
      ]
      for (const { url, payload } of requests) {
        const res = await app.inject({ method: 'POST', url, payload })
        expect(res.statusCode).toBe(202)
      }
      expect(
        new Set(queues.userGeneration.add.mock.calls.map(([, , options]) => options.jobId)).size,
      ).toBe(3)
      expect(prisma.llmApiKey.findUnique).not.toHaveBeenCalled()
      expect(getManagedLlmAdapter).not.toHaveBeenCalled()
      await app.close()
    },
  )

  it('reuses the active daily job and rejects a concurrent distinct action', async () => {
    const { app, prisma, queues } = await setup({ provider: null, hasKey: false })
    prisma.dailyGenerationLog.findUnique.mockResolvedValue(null as never)
    const first = await app.inject({ method: 'POST', url: '/generate/today' })
    const queued = queues.userGeneration.add.mock.calls[0]
    const id = first.json().jobId
    queues.userGeneration.getDeduplicationJobId.mockImplementation(async (key) =>
      key.endsWith(':daily') ? id : null,
    )
    queues.userGeneration.getJob.mockResolvedValue({ data: queued?.[1] })
    expect((await app.inject({ method: 'POST', url: '/generate/today' })).json().jobId).toBe(id)
    expect(
      (await app.inject({ method: 'POST', url: '/generate/today?force=true' })).statusCode,
    ).toBe(409)
    expect(queues.userGeneration.add).toHaveBeenCalledTimes(1)

    queues.userGeneration.getDeduplicationJobId.mockResolvedValue(null)
    const next = await app.inject({ method: 'POST', url: '/generate/today' })
    expect(next.statusCode).toBe(202)
    expect(next.json().jobId).not.toBe(id)
  })

  it('never returns a foreign job or historical SDK text', async () => {
    const secret = 'change-me-history-authorization'
    const { app, queues } = await setup({ provider: null, hasKey: false, recentFailure: secret })
    queues.userGeneration.getJob.mockResolvedValue({
      data: { userId: 'someone-else' },
      failedReason: secret,
    })
    expect((await app.inject('/generate/status?jobId=foreign')).statusCode).toBe(404)
    const status = await app.inject('/generate/status')
    expect(status.body).not.toContain(secret)
    expect(status.json().lastError).toBe('LLM_MATERIAL_UNAVAILABLE')
    expect(queues.userGeneration.add).not.toHaveBeenCalled()
  })
})

describe('POST /generate/today?force=true', () => {
  beforeEach(() => vi.clearAllMocks())

  it('leaves today’s cards alone and asks the worker to replace them once preflight passes', async () => {
    const { app, prisma, queues } = await setup({ provider: 'GOOGLE', hasKey: true })
    const res = await app.inject({ method: 'POST', url: '/generate/today?force=true' })
    expect(res.statusCode).toBe(202)
    expect(res.json()).toEqual({ jobId: expect.any(String), status: 'queued' })
    // The old deck goes only when the new one exists, and that is the worker's call.
    expect(prisma.$transaction).not.toHaveBeenCalled()
    expect(prisma.userCardState.deleteMany).not.toHaveBeenCalled()
    expect(prisma.dailyGenerationLog.delete).not.toHaveBeenCalled()
    expect(queues.userGeneration.add).toHaveBeenCalledWith(
      'generateForUser',
      expect.objectContaining({ userId: 'u1', replace: true }),
      expect.objectContaining({ jobId: expect.any(String) }),
    )
  })
})

describe('GET /generate/status after a failed regenerate', () => {
  // The old deck stays on record while a regenerate runs, so the deck being there says nothing
  // about whether the new run worked.
  const status = async (opts: { recentFailure?: string; jobInFlight?: boolean }) => {
    const { app } = await setup({ provider: 'GOOGLE', hasKey: true, ...opts })
    return (
      await app.inject({
        method: 'GET',
        url: opts.jobInFlight ? '/generate/status?jobId=job1' : '/generate/status',
      })
    ).json()
  }

  it('reports the failure once no job is left to retry', async () => {
    const body = await status({ recentFailure: 'models/x is not found' })

    expect(body).toMatchObject({
      done: true,
      cardIds: ['c1', 'c2'],
      lastError: 'LLM_MATERIAL_UNAVAILABLE',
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

  const quotaCalls = (redis: { eval: { mock: { calls: unknown[][] } } }) =>
    redis.eval.mock.calls
      .filter(([, , key]) => String(key).startsWith('quota:'))
      .map(([, , key]) => [key])
  const post = (app: Awaited<ReturnType<typeof setup>>['app'], query = '') =>
    app.inject({ method: 'POST', url: `/generate/today${query}` })

  it('does not charge a disabled target language', async () => {
    const { app, redis, queues } = await setup({
      provider: 'GOOGLE',
      hasKey: false,
      languageEnabled: false,
    })
    expect((await post(app, '?force=true')).statusCode).toBe(400)
    expect(quotaCalls(redis)).toHaveLength(0)
    expect(queues.userGeneration.add).not.toHaveBeenCalled()
  })

  it('is not used up when today’s deck is already there', async () => {
    const { app, redis } = await setup({ provider: 'GOOGLE', hasKey: true })

    expect((await post(app)).statusCode).toBe(200)

    expect(quotaCalls(redis)).toHaveLength(0)
  })

  it('is used once per job actually queued, keyed by user', async () => {
    const { app, redis, queues } = await setup({ provider: 'GOOGLE', hasKey: true })

    expect((await post(app, '?force=true')).statusCode).toBe(202)

    expect(quotaCalls(redis)).toEqual([['quota:generate-today:u1']])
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
    const { app, redis } = await setup({ provider: null, hasKey: false, languageEnabled: false })

    expect((await more(app)).statusCode).toBe(400)

    expect(
      redis.eval.mock.calls.filter(([, , key]) => String(key).startsWith('quota:')),
    ).toHaveLength(0)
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
    const topUpCounts = redis.eval.mock.calls.filter(([, , key]) => key.startsWith('gen:top-ups:'))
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
    queues.userGeneration.add.mockRejectedValueOnce(
      Object.assign(new Error('READONLY fixture'), { name: 'ReplyError' }),
    )

    expect((await post(app)).statusCode).toBe(503)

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
      expect.objectContaining({ jobId: expect.any(String) }),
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
    expect(redis.eval).toHaveBeenCalledWith(
      expect.any(String),
      1,
      `gen:top-ups:u1:${day}`,
      3,
      172800,
    )
    expect(queues.userGeneration.add).toHaveBeenCalledWith(
      'generateMoreForUser',
      expect.objectContaining({ generationDate: generationDate.toISOString() }),
      expect.objectContaining({ jobId: expect.any(String) }),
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
    expect(
      redis.eval.mock.calls.filter(([, , key]) => key.startsWith('gen:top-ups:')),
    ).toHaveLength(0)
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
