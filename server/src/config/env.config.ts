import { z } from 'zod'
import { llmProviderSchema } from '@/shared/schemas/enums.js'

const baseEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  DATABASE_URL: z.url(),
  REDIS_URL: z.url(),

  CORS_ORIGIN: z.string().default('http://localhost:5173'),
  COOKIE_DOMAIN: z.string().default('localhost'),
  COOKIE_SECURE: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  // 'none' is required when frontend & backend are on different sites
  // Browsers enforce that sameSite=none also be secure, so production must pair this with COOKIE_SECURE=true.
  COOKIE_SAMESITE: z.enum(['lax', 'strict', 'none']).default('lax'),

  JWT_ACCESS_SECRET: z.string().min(32),
  JWT_REFRESH_SECRET: z.string().min(32),
  ACCESS_TOKEN_TTL: z.string().default('15m'),
  REFRESH_TOKEN_TTL: z.string().default('30d'),

  MASTER_KEY: z
    .string()
    .refine((v) => Buffer.from(v, 'base64').length === 32, 'MASTER_KEY must decode to 32 bytes'),

  GOOGLE_CLIENT_ID: z.string().min(1),

  // Cloudflare R2 (S3-compatible) for TTS audio storage
  R2_ACCOUNT_ID: z.string().min(1),
  R2_ACCESS_KEY_ID: z.string().min(1),
  R2_SECRET_ACCESS_KEY: z.string().min(1),
  R2_BUCKET: z.string().min(1),
  R2_PUBLIC_URL: z.url(),

  // Google Cloud Text-to-Speech REST API key (restricted to TTS)
  GOOGLE_TTS_API_KEY: z.string().min(1),
})

const managedLlmEnvSchema = z
  .object({
    LLM_PROVIDER: z.string().trim().optional(),
    LLM_MODEL: z.string().trim().optional(),
    LLM_API_KEY: z.string().trim().optional(),
    LLM_DAILY_REQUEST_LIMIT: z.string().trim().optional(),
  })
  .transform(({ LLM_PROVIDER, LLM_MODEL, LLM_API_KEY, LLM_DAILY_REQUEST_LIMIT }, ctx) => {
    if (!LLM_PROVIDER && !LLM_MODEL && !LLM_API_KEY && !LLM_DAILY_REQUEST_LIMIT)
      return { managedLlm: undefined }

    if (!LLM_PROVIDER || !LLM_MODEL || !LLM_API_KEY || !LLM_DAILY_REQUEST_LIMIT) {
      ctx.addIssue({
        code: 'custom',
        message:
          'LLM_PROVIDER, LLM_MODEL, LLM_API_KEY and LLM_DAILY_REQUEST_LIMIT must be set together',
      })
      return z.NEVER
    }

    const provider = llmProviderSchema.safeParse(LLM_PROVIDER)
    if (!provider.success) {
      ctx.addIssue({
        code: 'custom',
        path: ['LLM_PROVIDER'],
        message: `LLM_PROVIDER must be one of ${llmProviderSchema.options.join(', ')}`,
      })
      return z.NEVER
    }

    const dailyRequestLimit = Number(LLM_DAILY_REQUEST_LIMIT)
    if (
      !/^[0-9]+$/.test(LLM_DAILY_REQUEST_LIMIT) ||
      !Number.isSafeInteger(dailyRequestLimit) ||
      dailyRequestLimit < 1 ||
      dailyRequestLimit > 2147483647
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['LLM_DAILY_REQUEST_LIMIT'],
        message: 'LLM_DAILY_REQUEST_LIMIT must be a positive integer of at most 2147483647',
      })
      return z.NEVER
    }
    return {
      managedLlm: {
        provider: provider.data,
        model: LLM_MODEL,
        apiKey: LLM_API_KEY,
        dailyRequestLimit,
      },
    }
  })

const envSchema = z.intersection(baseEnvSchema, managedLlmEnvSchema)

export type Env = z.infer<typeof envSchema>

export const env: Env = envSchema.parse(process.env)

export const isProd = env.NODE_ENV === 'production'
export const isDev = env.NODE_ENV === 'development'
