import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { MAX_DAILY_NEW_COUNT, MAX_DUE_CARDS } from '@/config/limits.config.js'
import type { UserSettings } from '@/generated/prisma/client.js'
import { invalidateDueCards } from '@/shared/cache/dueCards.js'
import {
  cefrSchema,
  llmProviderSchema,
  themeSchema,
  uiLanguageSchema,
} from '@/shared/schemas/enums.js'

const settingsDto = z.object({
  targetLanguageCode: z.string(),
  nativeLanguageCode: z.string(),
  cefrLevel: cefrSchema,
  dailyNewCount: z.number().int().min(1).max(MAX_DAILY_NEW_COUNT),
  maxDueCards: z.number().int().min(1).max(MAX_DUE_CARDS),
  preferredLlmProvider: llmProviderSchema.nullable(),
  preferredLlmModel: z.string().nullable(),
  theme: themeSchema,
  uiLanguage: uiLanguageSchema,
})

const patchSettingsSchema = z.object({
  targetLanguageCode: z
    .string()
    .regex(/^[a-z]{2}(-[A-Z]{2})?$/)
    .optional(),
  // Native and UI language are fixed. The fixed value is still accepted so a client that sends
  // back what it read keeps working; anything else is rejected.
  nativeLanguageCode: z.literal('zh-TW').optional(),
  cefrLevel: cefrSchema.optional(),
  dailyNewCount: z.number().int().min(1).max(MAX_DAILY_NEW_COUNT).optional(),
  maxDueCards: z.number().int().min(1).max(MAX_DUE_CARDS).optional(),
  preferredLlmProvider: llmProviderSchema.nullable().optional(),
  preferredLlmModel: z.string().max(100).nullable().optional(),
  theme: themeSchema.optional(),
  uiLanguage: z.literal('ZH_TW').optional(),
})

export const settingsRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('onRequest', app.authenticate)

  app.get('/', { schema: { response: { 200: settingsDto } } }, async (req) => {
    const s = await app.prisma.userSettings.findUniqueOrThrow({
      where: { userId: req.user!.userId },
    })
    return toDto(s)
  })

  app.patch(
    '/',
    { schema: { body: patchSettingsSchema, response: { 200: settingsDto } } },
    async (req) => {
      const userId = req.user!.userId
      const prev = await app.prisma.userSettings.findUniqueOrThrow({ where: { userId } })
      const targetChanged =
        req.body.targetLanguageCode !== undefined &&
        req.body.targetLanguageCode !== prev.targetLanguageCode
      const nativeChanged =
        req.body.nativeLanguageCode !== undefined &&
        req.body.nativeLanguageCode !== prev.nativeLanguageCode
      // Only a changed target must be enabled: users may stay on one disabled since they chose it.
      if (targetChanged) {
        // Chinese is the fixed native language, so it can no longer be learned.
        if (req.body.targetLanguageCode === 'zh-TW') {
          throw app.httpErrors.badRequest('Language not available')
        }
        const lang = await app.prisma.language.findUnique({
          where: { code: req.body.targetLanguageCode },
        })
        if (!lang?.enabled) throw app.httpErrors.badRequest('Language not available')
      }
      // Checked on the resulting pair, and only when one of them changes, so an account that
      // already studies its native language can still save its other settings.
      if (
        (targetChanged || nativeChanged) &&
        (req.body.targetLanguageCode ?? prev.targetLanguageCode) ===
          (req.body.nativeLanguageCode ?? prev.nativeLanguageCode)
      ) {
        throw app.httpErrors.badRequest('Target language must differ from native language')
      }
      // Normalize empty strings to null so adapter defaults apply.
      const data = { ...req.body }
      if (typeof data.preferredLlmModel === 'string' && data.preferredLlmModel.trim() === '') {
        data.preferredLlmModel = null
      }
      const s = await app.prisma.userSettings.update({
        where: { userId },
        data,
      })
      const dueCacheStale =
        (req.body.targetLanguageCode && req.body.targetLanguageCode !== prev.targetLanguageCode) ||
        (req.body.nativeLanguageCode && req.body.nativeLanguageCode !== prev.nativeLanguageCode) ||
        (req.body.maxDueCards !== undefined && req.body.maxDueCards !== prev.maxDueCards)
      if (dueCacheStale) await invalidateDueCards(app.redis, userId)
      return toDto(s)
    },
  )
}

function toDto(s: UserSettings) {
  return {
    targetLanguageCode: s.targetLanguageCode,
    nativeLanguageCode: s.nativeLanguageCode,
    cefrLevel: s.cefrLevel,
    dailyNewCount: s.dailyNewCount,
    maxDueCards: s.maxDueCards,
    preferredLlmProvider: s.preferredLlmProvider,
    preferredLlmModel: s.preferredLlmModel,
    theme: s.theme,
    uiLanguage: s.uiLanguage,
  }
}
