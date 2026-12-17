import { setImmediate } from 'node:timers/promises'
import { afterEach, expect, it, vi } from 'vitest'
import type { Env } from '@/config/env.config.js'

type GenerationJob = {
  data: {
    userId: string
    generationDate: string
    automatic?: boolean
    replace?: boolean
    mode?: 'ADDITIONAL'
    count?: number
  }
}

type Processor = (job: GenerationJob) => Promise<unknown>

const { env, mocks } = vi.hoisted(() => ({
  env: {
    DATABASE_URL: 'postgresql://test:test@127.0.0.1:5432/test',
    REDIS_URL: 'redis://127.0.0.1:6379',
    LOG_LEVEL: 'silent',
    managedLlm: undefined,
  } as Pick<Env, 'DATABASE_URL' | 'REDIS_URL' | 'LOG_LEVEL' | 'managedLlm'>,
  mocks: {
    registerWorker: vi.fn<(name: string, processor: Processor) => void>(),
    generateForUser: vi.fn(async () => ({ cardIds: ['daily-card'] })),
    generateAdditionalForUser: vi.fn(async () => ({ cardIds: ['extra-card'] })),
    scheduleDailyFanout: vi.fn(),
    fanOutDailyGeneration: vi.fn(async () => 1),
    deleteExpiredRefreshTokens: vi.fn(async () => 0),
    getManagedLlmAdapter: vi.fn(() => {
      throw new Error('unexpected Managed LLM call')
    }),
  },
}))

vi.mock('@/config/env.config.js', () => ({ env, isDev: false }))
vi.mock('@/shared/llm/managed-llm.js', () => ({ getManagedLlmAdapter: mocks.getManagedLlmAdapter }))
vi.mock('@/generated/prisma/client.js', () => ({
  PrismaClient: class {
    async $connect() {}
  },
}))
vi.mock('@prisma/adapter-pg', () => ({ PrismaPg: class {} }))
vi.mock('ioredis', () => ({
  Redis: class {
    on = vi.fn()
  },
}))
vi.mock('bullmq', () => ({
  Queue: class {
    on = vi.fn()
  },
  Worker: class {
    on = vi.fn()
    constructor(name: string, processor: Processor) {
      mocks.registerWorker(name, processor)
    }
  },
  UnrecoverableError: class extends Error {},
}))
vi.mock('@/modules/auth/auth.service.js', () => ({
  deleteExpiredRefreshTokens: mocks.deleteExpiredRefreshTokens,
}))
vi.mock('@/modules/generation/generation.service.js', () => ({
  generateForUser: mocks.generateForUser,
  generateAdditionalForUser: mocks.generateAdditionalForUser,
  scheduleDailyFanout: mocks.scheduleDailyFanout,
  fanOutDailyGeneration: mocks.fanOutDailyGeneration,
  NoNewWordsError: class extends Error {},
}))

afterEach(() => {
  env.managedLlm = undefined
  vi.clearAllMocks()
})

it.each([false, true])('keeps worker job dispatch (Managed configured: %s)', async (configured) => {
  if (configured)
    env.managedLlm = {
      provider: 'OPENAI',
      model: 'change-me-managed-model',
      apiKey: 'change-me-managed-key',
    }
  vi.resetModules()
  const signals = ['SIGINT', 'SIGTERM'] as const
  const existingListeners = signals.map((signal) => process.listeners(signal))

  try {
    await import('../worker.js')
    // The entry point starts asynchronously and registers its handlers after connecting the fakes.
    await setImmediate()

    const workers = new Map(mocks.registerWorker.mock.calls)
    const run = workers.get('user-generation')!
    const fanout = workers.get('daily-fanout')!
    expect(run).toBeTypeOf('function')
    expect(fanout).toBeTypeOf('function')

    const generationDate = '2026-12-17T00:00:00.000Z'
    await expect(run({ data: { userId: 'u1', generationDate, automatic: true } })).resolves.toEqual(
      { cardIds: ['daily-card'] },
    )
    await expect(run({ data: { userId: 'u1', generationDate, replace: true } })).resolves.toEqual({
      cardIds: ['daily-card'],
    })
    await expect(
      run({ data: { userId: 'u1', generationDate, mode: 'ADDITIONAL', count: 2 } }),
    ).resolves.toEqual({ cardIds: ['extra-card'] })
    await expect(fanout({ data: { userId: 'u1', generationDate } })).resolves.toEqual({
      enqueued: 1,
    })

    expect(mocks.generateForUser).toHaveBeenCalledTimes(2)
    expect(mocks.generateForUser).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), {
      userId: 'u1',
      generationDate: new Date(generationDate),
      replace: true,
    })
    expect(mocks.generateAdditionalForUser).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      {
        userId: 'u1',
        generationDate: new Date(generationDate),
        count: 2,
      },
    )
    expect(mocks.getManagedLlmAdapter).not.toHaveBeenCalled()
  } finally {
    for (const [index, signal] of signals.entries()) {
      for (const listener of process.listeners(signal)) {
        if (!existingListeners[index]!.includes(listener)) process.removeListener(signal, listener)
      }
    }
  }
})
