import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const defaults = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://test:test@127.0.0.1:5432/test',
  REDIS_URL: 'redis://127.0.0.1:6379',
  JWT_ACCESS_SECRET: 'change-me-access'.repeat(3),
  JWT_REFRESH_SECRET: 'change-me-refresh'.repeat(3),
  MASTER_KEY: undefined,
  GOOGLE_CLIENT_ID: 'change-me-client-id',
  R2_ACCOUNT_ID: 'change-me-account',
  R2_ACCESS_KEY_ID: 'change-me-access-key',
  R2_SECRET_ACCESS_KEY: 'change-me-secret-access-key',
  R2_BUCKET: 'test-bucket',
  R2_PUBLIC_URL: 'https://r2.example.test',
  GOOGLE_TTS_API_KEY: 'change-me-tts-only',
  LLM_PROVIDER: undefined,
  LLM_MODEL: undefined,
  LLM_API_KEY: undefined,
  LLM_DAILY_REQUEST_LIMIT: undefined,
}

const managed = {
  LLM_PROVIDER: 'OPENAI',
  LLM_MODEL: 'change-me-model',
  LLM_API_KEY: 'change-me-managed-key',
  LLM_DAILY_REQUEST_LIMIT: '10',
}

function stubEnv(values: Partial<Record<keyof typeof defaults, string | undefined>>) {
  for (const [key, value] of Object.entries(values)) vi.stubEnv(key, value)
}

const loadEnv = async () => (await import('../env.config.js')).env

beforeEach(() => {
  vi.resetModules()
  stubEnv(defaults)
})

afterEach(() => vi.unstubAllEnvs())

it.each([undefined, 'change-me-unvalidated-old-value'])(
  'starts with MASTER_KEY set to %s without exposing it in parsed configuration',
  async (masterKey) => {
    stubEnv({ MASTER_KEY: masterKey, ...managed })
    const env = await loadEnv()
    expect(env).not.toHaveProperty('MASTER_KEY')
    expect(env.managedLlm?.model).toBe(managed.LLM_MODEL)
  },
)

describe('Managed LLM environment', () => {
  it.each([
    ['unset', {}],
    ['empty', { LLM_PROVIDER: '', LLM_MODEL: '', LLM_API_KEY: '' }],
    ['whitespace mixed with unset', { LLM_PROVIDER: ' \t', LLM_API_KEY: '\n ' }],
  ] as const)('keeps Managed LLM off when the fields are %s', async (_case, values) => {
    stubEnv(values)
    const env = await loadEnv()
    expect(env.managedLlm).toBeUndefined()
    expect(env.GOOGLE_TTS_API_KEY).toBe(defaults.GOOGLE_TTS_API_KEY)
  })

  it.each(['OPENAI', 'ANTHROPIC', 'GOOGLE'])(
    'loads the explicit settings for %s',
    async (provider) => {
      stubEnv({
        LLM_PROVIDER: ` ${provider} `,
        LLM_MODEL: ` ${managed.LLM_MODEL} `,
        LLM_API_KEY: ` ${managed.LLM_API_KEY} `,
        LLM_DAILY_REQUEST_LIMIT: ` ${managed.LLM_DAILY_REQUEST_LIMIT} `,
      })
      expect((await loadEnv()).managedLlm).toEqual({
        provider,
        model: managed.LLM_MODEL,
        apiKey: managed.LLM_API_KEY,
        dailyRequestLimit: 10,
      })
    },
  )

  it.each([
    ['provider only', { LLM_PROVIDER: managed.LLM_PROVIDER }],
    ['model only', { LLM_MODEL: managed.LLM_MODEL }],
    ['key only', { LLM_API_KEY: managed.LLM_API_KEY }],
    ['limit only', { LLM_DAILY_REQUEST_LIMIT: '10' }],
    ['missing limit', { ...managed, LLM_DAILY_REQUEST_LIMIT: undefined }],
    ['provider and model', { ...managed, LLM_API_KEY: undefined }],
    ['provider and key', { ...managed, LLM_MODEL: undefined }],
    ['model and key', { ...managed, LLM_PROVIDER: undefined }],
    ['blank model', { ...managed, LLM_MODEL: ' \t' }],
    ['blank key', { ...managed, LLM_API_KEY: '\n ' }],
  ] as const)('rejects incomplete settings (%s)', async (_case, values) => {
    stubEnv(values)
    await expect(loadEnv()).rejects.toThrow(
      /LLM_PROVIDER, LLM_MODEL, LLM_API_KEY and LLM_DAILY_REQUEST_LIMIT must be set together/,
    )
  })

  it.each(['0', '-2', '1.5', 'abc', '1e2', '2147483648', '99999999999999999999'])(
    'rejects unsafe daily limit %s',
    async (limit) => {
      stubEnv({ ...managed, LLM_DAILY_REQUEST_LIMIT: limit })
      const error = await loadEnv().catch((err: unknown) => err)
      expect(String(error)).toContain('LLM_DAILY_REQUEST_LIMIT')
      expect(String(error)).not.toContain(managed.LLM_API_KEY)
    },
  )

  it('rejects an invalid provider without echoing input or secrets', async () => {
    stubEnv({ ...managed, LLM_PROVIDER: 'change-me-invalid-provider' })
    const error = await loadEnv().catch((err: unknown) => err)

    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({ issues: [expect.objectContaining({ path: ['LLM_PROVIDER'] })] })
    expect(String(error)).not.toContain('change-me-invalid-provider')
    expect(String(error)).not.toContain(managed.LLM_API_KEY)
    expect(JSON.stringify(error)).not.toContain(managed.LLM_API_KEY)
  })

  it.each([
    ['unset', {}],
    ['configured', managed],
  ] as const)(
    'still validates existing required fields when Managed LLM is %s',
    async (_case, values) => {
      stubEnv({ ...values, DATABASE_URL: undefined })
      await expect(loadEnv()).rejects.toThrow(/DATABASE_URL/)
    },
  )

  it('reports existing and Managed LLM validation issues together', async () => {
    stubEnv({ LLM_API_KEY: managed.LLM_API_KEY, DATABASE_URL: undefined })
    const error = await loadEnv().catch((err: unknown) => err)

    expect(String(error)).toContain('DATABASE_URL')
    expect(String(error)).toContain(
      'LLM_PROVIDER, LLM_MODEL, LLM_API_KEY and LLM_DAILY_REQUEST_LIMIT must be set together',
    )
    expect(String(error)).not.toContain(managed.LLM_API_KEY)
    expect(JSON.stringify(error)).not.toContain(managed.LLM_API_KEY)
  })
})
