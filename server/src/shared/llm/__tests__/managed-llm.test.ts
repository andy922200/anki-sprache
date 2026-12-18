import { inspect } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Env } from '@/config/env.config.js'

const { constructors, decryptSecret } = vi.hoisted(() => ({
  constructors: { OPENAI: vi.fn(), ANTHROPIC: vi.fn(), GOOGLE: vi.fn() },
  decryptSecret: vi.fn(() => {
    throw new Error('Managed LLM must never decrypt BYOK credentials')
  }),
}))

let managedLlm: Env['managedLlm']
vi.mock('@/config/env.config.js', () => ({
  env: {
    get managedLlm() {
      return managedLlm
    },
  },
}))
vi.mock('@/shared/crypto/aesGcm.js', () => ({ decryptSecret }))
vi.mock('@/generated/prisma/client.js', () => {
  throw new Error('Managed LLM must not load Prisma Client')
})
vi.mock('ioredis', () => {
  throw new Error('Managed LLM must not load Redis')
})

vi.mock('openai', () => ({
  default: class {
    constructor(options: unknown) {
      constructors.OPENAI(options)
    }
  },
}))
vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    constructor(options: unknown) {
      constructors.ANTHROPIC(options)
    }
  },
}))
vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    constructor(options: unknown) {
      constructors.GOOGLE(options)
    }
  },
}))

const fetchMock = vi.fn(() => {
  throw new Error('Unexpected outbound request')
})
const config = {
  model: 'change-me-explicit-model',
  apiKey: 'change-me-managed-key',
  dailyRequestLimit: 10,
}
const loadEntry = () => import('../managed-llm.js')

beforeEach(() => {
  managedLlm = undefined
  vi.resetModules()
  for (const construct of Object.values(constructors)) construct.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  expect(fetchMock).not.toHaveBeenCalled()
  expect(decryptSecret).not.toHaveBeenCalled()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

describe('getManagedLlmAdapter', () => {
  it.each(['OPENAI', 'ANTHROPIC', 'GOOGLE'] as const)(
    'lazily constructs %s with the configured model and key, then reuses it',
    async (provider) => {
      managedLlm = { provider, ...config }
      const { getManagedLlmAdapter } = await loadEntry()

      for (const construct of Object.values(constructors)) expect(construct).not.toHaveBeenCalled()

      const [first, second] = await Promise.all([
        Promise.resolve().then(getManagedLlmAdapter),
        Promise.resolve().then(getManagedLlmAdapter),
      ])

      expect(first).toMatchObject({ provider, model: config.model, complete: expect.any(Function) })
      expect(second).toBe(first)
      expect(getManagedLlmAdapter()).toBe(first)
      expect(constructors[provider]).toHaveBeenCalledWith(
        expect.objectContaining({ apiKey: config.apiKey }),
      )
      expect(Object.values(constructors).flatMap((construct) => construct.mock.calls)).toHaveLength(
        1,
      )
    },
  )

  it('reports when Managed LLM is unset without constructing an Adapter', async () => {
    const { getManagedLlmAdapter, ManagedLlmError } = await loadEntry()

    expect(getManagedLlmAdapter).toThrow(ManagedLlmError)
    expect(getManagedLlmAdapter).toThrow(
      expect.objectContaining({ code: 'MANAGED_LLM_NOT_CONFIGURED' }),
    )
    for (const construct of Object.values(constructors)) expect(construct).not.toHaveBeenCalled()
  })

  it('redacts initialization errors and leaves the next call free to initialize', async () => {
    managedLlm = { provider: 'OPENAI', ...config }
    constructors.OPENAI.mockImplementationOnce(() => {
      throw new Error(`SDK rejected ${config.apiKey}`)
    })
    const { getManagedLlmAdapter } = await loadEntry()

    const getError = () => {
      try {
        return getManagedLlmAdapter()
      } catch (err) {
        return err
      }
    }
    const error = getError()
    expect(error).toMatchObject({ code: 'MANAGED_LLM_INITIALIZATION_FAILED' })
    expect(inspect(error)).not.toContain(config.apiKey)
    expect(error).not.toHaveProperty('cause')
    expect(constructors.OPENAI).toHaveBeenCalledTimes(1)

    const recovered = getManagedLlmAdapter()
    expect(recovered).toMatchObject({ provider: 'OPENAI', model: config.model })
    expect(getManagedLlmAdapter()).toBe(recovered)
    expect(constructors.OPENAI).toHaveBeenCalledTimes(2)
  })

  it('reads the new settings when a fresh module instance is loaded', async () => {
    managedLlm = { provider: 'OPENAI', ...config }
    const first = (await loadEntry()).getManagedLlmAdapter()

    managedLlm = { provider: 'GOOGLE', ...config, model: 'change-me-new-model' }
    vi.resetModules()
    const restarted = (await loadEntry()).getManagedLlmAdapter()

    expect(restarted).not.toBe(first)
    expect(restarted).toMatchObject({ provider: 'GOOGLE', model: 'change-me-new-model' })
  })
})
