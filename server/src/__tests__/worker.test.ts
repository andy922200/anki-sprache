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
    context?: {
      languageCode: string
      cefrLevel: string
      nativeLanguageCode: string
      baseDeck: null
    }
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
    upsertJobScheduler: vi.fn(),
    removeJobScheduler: vi.fn(),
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
    close = vi.fn()
    upsertJobScheduler = mocks.upsertJobScheduler
    removeJobScheduler = mocks.removeJobScheduler
  },
  Worker: class {
    on = vi.fn()
    waitUntilReady = vi.fn()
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
  GenerationConflictError: class extends Error {},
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
      dailyRequestLimit: 10,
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
    const cleanup = workers.get('refresh-token-cleanup')!
    expect(run).toBeTypeOf('function')
    expect(cleanup).toBeTypeOf('function')
    expect(workers.has('daily-fanout')).toBe(false)
    expect(mocks.removeJobScheduler).toHaveBeenCalledWith('daily-fanout')
    expect(mocks.upsertJobScheduler).toHaveBeenCalledWith(
      'refresh-token-cleanup',
      { pattern: '0 * * * *' },
      expect.objectContaining({ name: 'deleteExpiredRefreshTokens' }),
    )

    const generationDate = '2026-12-17T00:00:00.000Z'
    const context = {
      languageCode: 'de-DE',
      cefrLevel: 'A1',
      nativeLanguageCode: 'zh-TW',
      baseDeck: null,
    } as const
    await expect(run({ data: { userId: 'u1', generationDate, automatic: true } })).rejects.toThrow(
      'LEGACY_GENERATION_RETIRED',
    )
    await expect(run({ data: { userId: 'u1', generationDate } })).rejects.toThrow(
      'LEGACY_GENERATION_RETIRED',
    )
    expect(mocks.generateForUser).not.toHaveBeenCalled()
    await expect(
      run({ data: { userId: 'u1', generationDate, replace: false, context } }),
    ).resolves.toEqual({ cardIds: ['daily-card'] })
    await expect(
      run({ data: { userId: 'u1', generationDate, replace: true, context } }),
    ).resolves.toEqual({ cardIds: ['daily-card'] })
    await expect(
      run({ data: { userId: 'u1', generationDate, mode: 'ADDITIONAL', count: 2, context } }),
    ).resolves.toEqual({ cardIds: ['extra-card'] })
    await expect(cleanup({ data: { userId: 'u1', generationDate } })).resolves.toEqual({
      expiredTokens: 0,
    })

    expect(mocks.deleteExpiredRefreshTokens).toHaveBeenCalledOnce()
    expect(mocks.generateForUser).toHaveBeenCalledTimes(2)
    expect(mocks.generateForUser).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), {
      userId: 'u1',
      generationDate: new Date(generationDate),
      replace: true,
      context,
    })
    expect(mocks.generateAdditionalForUser).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      {
        userId: 'u1',
        generationDate: new Date(generationDate),
        count: 2,
        context,
      },
    )
    mocks.generateForUser.mockRejectedValueOnce(new Error('change-me-sdk-key'))
    const failure = await run({
      data: { userId: 'u1', generationDate, replace: false, context },
    }).catch((err: Error) => err)
    expect(failure).toBeInstanceOf(Error)
    expect(String(failure)).toBe('Error: GENERATION_FAILED')
    if (failure instanceof Error) expect(failure.stack).not.toContain('change-me-sdk-key')
    expect(mocks.getManagedLlmAdapter).not.toHaveBeenCalled()
  } finally {
    for (const [index, signal] of signals.entries()) {
      for (const listener of process.listeners(signal)) {
        if (!existingListeners[index]!.includes(listener)) process.removeListener(signal, listener)
      }
    }
  }
})
