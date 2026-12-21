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
  'zh-TW': { code: 'zh-TW', enabled: true },
}

const stored = {
  userId: 'u1',
  targetLanguageCode: 'de',
  nativeLanguageCode: 'zh-TW',
  cefrLevel: 'A1',
  dailyNewCount: 5,
  maxDueCards: 50,
  theme: 'SYSTEM',
  uiLanguage: 'ZH_TW',
}

// An account created before native language and UI language were fixed.
const legacy = { nativeLanguageCode: 'en', uiLanguage: 'EN' }

async function setup(current: Partial<typeof stored> = {}) {
  const prisma = {
    language: {
      findUnique: vi.fn(async ({ where }: { where: { code: string } }) => {
        return KNOWN_LANGUAGES[where.code] ?? null
      }),
    },
    userSettings: {
      findUniqueOrThrow: vi.fn(async () => ({ ...stored, ...current })),
      update: vi.fn(async ({ data }: { data: object }) => ({ ...stored, ...current, ...data })),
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

describe('GET /me/settings', () => {
  it('returns the fixed native language and UI language of a current account', async () => {
    const { app } = await setup()

    const res = await app.inject({ method: 'GET', url: '/me/settings' })

    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ nativeLanguageCode: 'zh-TW', uiLanguage: 'ZH_TW' })
  })

  it('still serializes an account created before the values were fixed', async () => {
    const { app } = await setup(legacy)

    const res = await app.inject({ method: 'GET', url: '/me/settings' })

    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ nativeLanguageCode: 'en', uiLanguage: 'EN' })
  })
})

describe('PATCH /me/settings fixed native language and UI language', () => {
  it('accepts the fixed values and does not look any language up for them', async () => {
    const { app, prisma, redis } = await setup()

    const res = await patch(app, { nativeLanguageCode: 'zh-TW', uiLanguage: 'ZH_TW' })

    expect(res.statusCode).toBe(200)
    expect(prisma.userSettings.update).toHaveBeenCalledOnce()
    expect(prisma.language.findUnique).not.toHaveBeenCalled()
    expect(redis.incr).not.toHaveBeenCalled()
  })

  it.each(['en', 'ja', 'xx'])('rejects native language %s and does not write', async (code) => {
    const { app, prisma } = await setup()

    const res = await patch(app, { nativeLanguageCode: code })

    expect(res.statusCode).toBe(400)
    expect(prisma.userSettings.update).not.toHaveBeenCalled()
  })

  it('rejects the English UI language and does not write', async () => {
    const { app, prisma } = await setup()

    const res = await patch(app, { uiLanguage: 'EN' })

    expect(res.statusCode).toBe(400)
    expect(prisma.userSettings.update).not.toHaveBeenCalled()
  })

  it('rejects the whole request when one field is valid and another is not', async () => {
    const { app, prisma } = await setup()

    const res = await patch(app, { dailyNewCount: 8, nativeLanguageCode: 'en' })

    expect(res.statusCode).toBe(400)
    expect(prisma.userSettings.update).not.toHaveBeenCalled()
  })

  // The old Settings page sent every field on every save. Such a client is rejected once the
  // server is deployed, until it reloads the new page or the account is moved to the fixed values.
  it('rejects the full form an old client sends from a legacy account', async () => {
    const { app, prisma } = await setup(legacy)

    const res = await patch(app, { ...legacy, targetLanguageCode: 'de', cefrLevel: 'B1' })

    expect(res.statusCode).toBe(400)
    expect(prisma.userSettings.update).not.toHaveBeenCalled()
  })

  it('accepts the full form an old client sends once the account has the fixed values', async () => {
    const { app, prisma } = await setup()

    const res = await patch(app, {
      nativeLanguageCode: 'zh-TW',
      uiLanguage: 'ZH_TW',
      targetLanguageCode: 'de',
      cefrLevel: 'B1',
    })

    expect(res.statusCode).toBe(200)
    expect(prisma.userSettings.update).toHaveBeenCalledOnce()
  })

  it('lets a legacy account save other fields without touching the two fixed ones', async () => {
    const { app, prisma } = await setup(legacy)

    const res = await patch(app, { cefrLevel: 'B1', dailyNewCount: 8 })

    expect(res.statusCode).toBe(200)
    expect(prisma.userSettings.update).toHaveBeenCalledOnce()
  })
})

describe('PATCH /me/settings retired preferences', () => {
  const legacyPreferences = { preferredLlmProvider: 'OPENAI', preferredLlmModel: 'old-model' }
  const emptyPreferences = { preferredLlmProvider: null, preferredLlmModel: null }

  it.each([legacyPreferences, emptyPreferences])(
    'discards retired preferences before updating valid settings',
    async (preferences) => {
      const { app, prisma } = await setup()
      const res = await patch(app, { ...preferences, dailyNewCount: 8 })

      expect(res.statusCode).toBe(200)
      expect(res.json()).not.toHaveProperty('preferredLlmProvider')
      expect(res.json()).not.toHaveProperty('preferredLlmModel')
      expect(prisma.userSettings.update).toHaveBeenCalledExactlyOnceWith({
        where: { userId: 'u1' },
        data: { dailyNewCount: 8 },
      })
      await app.close()
    },
  )

  it.each([legacyPreferences, emptyPreferences])(
    'returns the current settings without writing when only retired preferences are sent',
    async (preferences) => {
      const { app, prisma, redis } = await setup()
      const res = await patch(app, preferences)
      const current = await app.inject({ url: '/me/settings' })

      expect(res.statusCode).toBe(200)
      expect(res.json()).toEqual(current.json())
      expect(res.json()).not.toHaveProperty('preferredLlmProvider')
      expect(res.json()).not.toHaveProperty('preferredLlmModel')
      expect(prisma.userSettings.update).not.toHaveBeenCalled()
      expect(redis.incr).not.toHaveBeenCalled()
      await app.close()
    },
  )

  it('still rejects invalid learning settings in a legacy payload', async () => {
    const { app, prisma } = await setup()
    const res = await patch(app, { ...legacyPreferences, dailyNewCount: 0 })

    expect(res.statusCode).toBe(400)
    expect(prisma.userSettings.update).not.toHaveBeenCalled()
    await app.close()
  })
})

describe('PATCH /me/settings target language', () => {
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

  it('rejects switching the target to Traditional Chinese, the fixed native language', async () => {
    const { app, prisma } = await setup()

    const res = await patch(app, { targetLanguageCode: 'zh-TW' })

    expect(res.statusCode).toBe(400)
    expect(res.json().message).toBe('Language not available')
    expect(prisma.userSettings.update).not.toHaveBeenCalled()
  })

  it('accepts another enabled language as the target', async () => {
    const { app, prisma } = await setup()

    const res = await patch(app, { targetLanguageCode: 'en' })

    expect(res.statusCode).toBe(200)
    expect(prisma.userSettings.update).toHaveBeenCalledOnce()
  })

  it('rejects moving a legacy account to the fixed native language it already studies', async () => {
    const { app, prisma } = await setup({ ...legacy, targetLanguageCode: 'zh-TW' })

    const res = await patch(app, { nativeLanguageCode: 'zh-TW' })

    expect(res.statusCode).toBe(400)
    expect(prisma.userSettings.update).not.toHaveBeenCalled()
  })

  it('rejects a legacy account switching its target to its own native language', async () => {
    const { app, prisma } = await setup(legacy)

    const res = await patch(app, { targetLanguageCode: 'en' })

    expect(res.statusCode).toBe(400)
    expect(prisma.userSettings.update).not.toHaveBeenCalled()
  })

  it('lets an account that already studies Chinese change its other settings', async () => {
    const { app, prisma } = await setup({ targetLanguageCode: 'zh-TW' })

    const res = await patch(app, { targetLanguageCode: 'zh-TW', cefrLevel: 'B1' })

    expect(res.statusCode).toBe(200)
    expect(prisma.userSettings.update).toHaveBeenCalledOnce()
  })
})

describe('PATCH /me/settings due-card cache', () => {
  it.each<[string, object]>([
    ['target language', { targetLanguageCode: 'en' }],
    ['due cap', { maxDueCards: 20 }],
  ])('drops it when the %s changes', async (_name, payload) => {
    const { app, redis } = await setup()

    await patch(app, payload)

    expect(redis.incr).toHaveBeenCalledWith('cards:due-version:u1')
  })

  it('drops it when a legacy account moves to the fixed native language', async () => {
    const { app, redis } = await setup(legacy)

    await patch(app, { nativeLanguageCode: 'zh-TW' })

    expect(redis.incr).toHaveBeenCalledWith('cards:due-version:u1')
  })

  it('keeps it when nothing that shapes the list changes', async () => {
    const { app, redis } = await setup()

    await patch(app, { dailyNewCount: 8 })

    expect(redis.incr).not.toHaveBeenCalled()
  })
})
