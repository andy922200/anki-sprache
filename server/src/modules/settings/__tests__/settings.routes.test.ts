import sensible from '@fastify/sensible'
import Fastify from 'fastify'
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/config/env.config.js', () => ({ isDev: true, env: {} }))

const { settingsRoutes } = await import('../settings.routes.js')
const { default: errorHandlerPlugin } = await import('@/shared/plugins/errorHandler.js')

const KNOWN_LANGUAGES: Record<string, { code: string; enabled: boolean }> = {
  de: { code: 'de', enabled: true },
  en: { code: 'en', enabled: true },
  ja: { code: 'ja', enabled: false },
}

const stored = {
  userId: 'u1',
  targetLanguageCode: 'de',
  nativeLanguageCode: 'en',
  cefrLevel: 'A1',
  dailyNewCount: 5,
  maxDueCards: 50,
  preferredLlmProvider: null,
  preferredLlmModel: null,
  theme: 'SYSTEM',
  uiLanguage: 'EN',
}

async function setup(current: Partial<typeof stored> = {}) {
  const prisma = {
    language: {
      findUnique: vi.fn(async ({ where }: { where: { code: string } }) => {
        return KNOWN_LANGUAGES[where.code] ?? null
      }),
    },
    userSettings: {
      findUniqueOrThrow: vi.fn(async () => ({ ...stored, ...current })),
      update: vi.fn(async ({ data }: { data: object }) => ({ ...stored, ...data })),
    },
  }
  const redis = { incr: vi.fn() }

  const app = Fastify()
  app.setValidatorCompiler(validatorCompiler)
  app.setSerializerCompiler(serializerCompiler)
  await app.register(errorHandlerPlugin)
  await app.register(sensible)
  app.decorate('prisma', prisma as never)
  app.decorate('redis', redis as never)
  app.decorate('authenticate', async (req) => {
    Object.assign(req, { user: { userId: 'u1' } })
  })
  await app.register(settingsRoutes, { prefix: '/me/settings' })
  await app.ready()
  return { app, prisma, redis }
}

const patch = (app: Awaited<ReturnType<typeof setup>>['app'], payload: object) =>
  app.inject({ method: 'PATCH', url: '/me/settings', payload })

describe('PATCH /me/settings language codes', () => {
  it('rejects a native language that does not exist and does not write', async () => {
    const { app, prisma } = await setup()

    const res = await patch(app, { nativeLanguageCode: 'xx' })

    expect(res.statusCode).toBe(400)
    expect(prisma.userSettings.update).not.toHaveBeenCalled()
  })

  it('accepts a native language that exists, enabled or not', async () => {
    const { app, prisma } = await setup()

    const res = await patch(app, { nativeLanguageCode: 'ja' })

    expect(res.statusCode).toBe(200)
    expect(prisma.userSettings.update).toHaveBeenCalledOnce()
  })

  it('still rejects a target language that is disabled', async () => {
    const { app, prisma } = await setup()

    const res = await patch(app, { targetLanguageCode: 'ja' })

    expect(res.statusCode).toBe(400)
    expect(prisma.userSettings.update).not.toHaveBeenCalled()
  })

  it('lets a user keep a target language that was disabled since they chose it', async () => {
    const { app, prisma } = await setup({ targetLanguageCode: 'ja' })

    const res = await patch(app, { targetLanguageCode: 'ja', dailyNewCount: 8 })

    expect(res.statusCode).toBe(200)
    expect(prisma.userSettings.update).toHaveBeenCalledOnce()
  })

  it('does not look languages up when neither code changes', async () => {
    const { app, prisma } = await setup()

    const res = await patch(app, { dailyNewCount: 8 })

    expect(res.statusCode).toBe(200)
    expect(prisma.language.findUnique).not.toHaveBeenCalled()
  })
})

describe('PATCH /me/settings due-card cache', () => {
  it.each<[string, object]>([
    ['target language', { targetLanguageCode: 'en' }],
    ['native language', { nativeLanguageCode: 'ja' }],
    ['due cap', { maxDueCards: 20 }],
  ])('drops it when the %s changes', async (_name, payload) => {
    const { app, redis } = await setup()

    await patch(app, payload)

    expect(redis.incr).toHaveBeenCalledWith('cards:due-version:u1')
  })

  it('keeps it when nothing that shapes the list changes', async () => {
    const { app, redis } = await setup()

    await patch(app, { dailyNewCount: 8 })

    expect(redis.incr).not.toHaveBeenCalled()
  })
})
