import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import type { FastifyReply, FastifyRequest } from 'fastify'
import type { Queue } from 'bullmq'
import { z } from 'zod'
import { QUEUE_NAMES } from '@/shared/plugins/bullmq.plugin.js'
import {
  MAX_DAILY_NEW_COUNT,
  MAX_DAILY_TOP_UPS,
  SHORT_STREAK_HINT_THRESHOLD,
} from '@/config/limits.config.js'
import { LLM_QUOTAS } from '@/config/rate-limit.config.js'
import { spendQuota, type QuotaLimit } from '@/shared/quota/quota.js'
import { llmProviderSchema } from '@/shared/schemas/enums.js'
import { generationDateFor, localDateFor } from '@/shared/time/localDay.js'
import { noNewWordsKey, shortStreakKey } from './generation.service.js'

/**
 * True if the user has a user-generation job currently queued, active, or
 * sitting in a retry backoff window. Used by the status endpoint to avoid
 * reporting a failed LLM call while BullMQ may still succeed on retry.
 *
 * Pass `mode` to restrict to a specific job mode (e.g. `ADDITIONAL`).
 * Omit it to match any daily/additional job for the user.
 */
async function isUserGenerationJobInFlight(
  queue: Queue,
  userId: string,
  mode?: 'DAILY' | 'ADDITIONAL',
): Promise<boolean> {
  const jobs = await queue.getJobs(['active', 'waiting', 'delayed', 'prioritized'], 0, 50, false)
  return jobs.some((j) => {
    const data = j.data as { userId?: string; mode?: string } | undefined
    if (data?.userId !== userId) return false
    if (!mode) return true
    // Daily jobs have no explicit mode field; treat undefined as 'DAILY'.
    return (data?.mode ?? 'DAILY') === mode
  })
}

/** Outlives the local day it counts, whatever the user's timezone. */
const TOP_UP_COUNT_TTL_SECONDS = 2 * 24 * 60 * 60

export const generationRoutes: FastifyPluginAsyncZod = async (app) => {
  app.decorateRequest('llmRateKey', '')
  app.addHook('preHandler', app.authenticate)

  const topUpsKey = (userId: string, day: string) => `gen:top-ups:${userId}:${day}`
  const topUpsLeft = async (userId: string, day: string) =>
    Math.max(0, MAX_DAILY_TOP_UPS - Number((await app.redis.get(topUpsKey(userId, day))) ?? 0))

  /** The user's current local day: `day` for Redis keys, `generationDate` for the DB and jobs. */
  const todayFor = async (userId: string) => {
    const { timezone } = await app.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { timezone: true },
    })
    const now = new Date()
    return { day: localDateFor(timezone, now), generationDate: generationDateFor(timezone, now) }
  }

  // Scope LLM-facing rate limit buckets by the user's currently selected
  // provider+model so switching model gives the user a fresh bucket.
  const attachLlmRateKey = async (req: FastifyRequest) => {
    const s = await app.prisma.userSettings.findUnique({
      where: { userId: req.user!.userId },
      select: { preferredLlmProvider: true, preferredLlmModel: true },
    })
    req.llmRateKey = `${s?.preferredLlmProvider ?? 'NONE'}:${s?.preferredLlmModel ?? 'default'}`
  }

  /**
   * Spends one unit of a per-user, per-model quota, refusing with 429 and `Retry-After` when it
   * is gone. Called right before queueing, so requests refused earlier don't use it up.
   */
  const spendLlmQuota = async (
    req: FastifyRequest,
    reply: FastifyReply,
    name: string,
    limit: QuotaLimit,
  ) => {
    const result = await spendQuota(
      app.redis,
      `quota:${name}:${req.user!.userId}:${req.llmRateKey}`,
      limit,
    )
    if (result.allowed) return
    reply.header('retry-after', String(result.retryAfterSeconds))
    throw app.httpErrors.tooManyRequests(
      `Rate limit exceeded, retry in ${result.retryAfterSeconds}s`,
    )
  }

  app.post(
    '/today',
    {
      preHandler: attachLlmRateKey,
      schema: {
        querystring: z.object({
          force: z
            .string()
            .optional()
            .transform((v) => v === 'true'),
        }),
        response: {
          202: z.object({ jobId: z.string(), status: z.literal('queued') }),
          200: z.object({
            jobId: z.null(),
            status: z.literal('already-done'),
            cardIds: z.array(z.string()),
            provider: llmProviderSchema.nullable(),
          }),
        },
      },
    },
    async (req, reply) => {
      const userId = req.user!.userId
      const force = req.query.force === true
      const { generationDate } = await todayFor(userId)

      const settings = await app.prisma.userSettings.findUniqueOrThrow({
        where: { userId },
        include: { targetLanguage: { select: { enabled: true } } },
      })
      const existing = await app.prisma.dailyGenerationLog.findUnique({
        where: {
          userId_generationDate_languageCode: {
            userId,
            generationDate,
            languageCode: settings.targetLanguageCode,
          },
        },
      })
      if (existing && !force) {
        reply.code(200)
        return {
          jobId: null as null,
          status: 'already-done' as const,
          cardIds: existing.cardIds,
          provider: existing.provider,
        }
      }

      // Preflight: we can only generate if user has a preferred LLM provider
      // AND has uploaded an API key for that provider. Surface the reason
      // synchronously so the UI can guide the user.
      if (!settings.targetLanguage.enabled) {
        throw app.httpErrors.badRequest('TARGET_LANGUAGE_DISABLED')
      }
      if (!settings.preferredLlmProvider) {
        throw app.httpErrors.badRequest('LLM_PROVIDER_NOT_SET')
      }
      const key = await app.prisma.llmApiKey.findUnique({
        where: {
          userId_provider: { userId, provider: settings.preferredLlmProvider },
        },
      })
      if (!key) {
        throw app.httpErrors.badRequest(`LLM_API_KEY_MISSING:${settings.preferredLlmProvider}`)
      }

      // No deterministic jobId — BullMQ treats existing jobIds as no-op,
      // which would silently swallow retries after a previous failure.
      // Idempotency is enforced in generation.service.ts via the
      // DailyGenerationLog unique constraint + Redis lock.
      // A forced regenerate leaves today's deck alone here: the worker swaps it for the new one
      // only after that one exists, so a failed run never leaves the user without a deck.
      await spendLlmQuota(req, reply, 'generate-today', LLM_QUOTAS.generateToday)
      await app.redis.del(noNewWordsKey(userId))
      const job = await app.queues.userGeneration.add('generateForUser', {
        userId,
        generationDate: generationDate.toISOString(),
        replace: force,
      })
      reply.code(202)
      return { jobId: job.id!, status: 'queued' as const }
    },
  )

  app.get(
    '/status',
    {
      schema: {
        response: {
          200: z.object({
            done: z.boolean(),
            cardIds: z.array(z.string()),
            provider: llmProviderSchema.nullable(),
            lastError: z.string().nullable(),
            topUpsLeft: z.number().int(),
            suggestHigherLevel: z.boolean(),
            targetLanguageEnabled: z.boolean(),
          }),
        },
      },
    },
    async (req) => {
      const userId = req.user!.userId
      const settings = await app.prisma.userSettings.findUniqueOrThrow({
        where: { userId },
        include: { targetLanguage: { select: { enabled: true } } },
      })
      const { day, generationDate } = await todayFor(userId)
      const topUps = await topUpsLeft(userId, day)
      const streak = Number((await app.redis.get(shortStreakKey(userId))) ?? 0)
      const suggestHigherLevel = streak >= SHORT_STREAK_HINT_THRESHOLD
      const targetLanguageEnabled = settings.targetLanguage.enabled
      const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000)

      const log = await app.prisma.dailyGenerationLog.findUnique({
        where: {
          userId_generationDate_languageCode: {
            userId,
            generationDate,
            languageCode: settings.targetLanguageCode,
          },
        },
      })

      const noNewWords = await app.redis.get(noNewWordsKey(userId))
      const noNewWordsError = noNewWords
        ? `NO_NEW_WORDS:${(JSON.parse(noNewWords) as string[]).join(',')}`
        : null

      // The most recent failed LLM call, so the UI can show the real error instead of spinning.
      const recentFailure = async () =>
        (
          await app.prisma.llmUsageLog.findFirst({
            where: { userId, purpose: 'DAILY_GEN', success: false, createdAt: { gte: oneHourAgo } },
            orderBy: { createdAt: 'desc' },
          })
        )?.errorCode ?? null

      if (log) {
        // A regenerate keeps the old deck on record until the new one is ready, so a deck being
        // here does not mean the latest run worked: once no job is left to retry, say why it failed.
        const stillRunning = await isUserGenerationJobInFlight(app.queues.userGeneration, userId)
        return {
          done: true,
          cardIds: log.cardIds,
          provider: log.provider,
          lastError: noNewWordsError ?? (stillRunning ? null : await recentFailure()),
          topUpsLeft: topUps,
          suggestHigherLevel,
          targetLanguageEnabled,
        }
      }

      // If there's still a daily/additional job in flight (active,
      // delayed/retrying, or waiting) for this user, don't surface transient
      // LLM errors — BullMQ may still succeed on a subsequent attempt.
      const dailyInFlight = await isUserGenerationJobInFlight(app.queues.userGeneration, userId)
      if (dailyInFlight) {
        return {
          done: false,
          cardIds: [],
          provider: null,
          lastError: null,
          topUpsLeft: topUps,
          suggestHigherLevel,
          targetLanguageEnabled,
        }
      }

      if (noNewWordsError) {
        return {
          done: false,
          cardIds: [],
          provider: null,
          lastError: noNewWordsError,
          topUpsLeft: topUps,
          suggestHigherLevel,
          targetLanguageEnabled,
        }
      }

      // Not yet done AND no job in flight — surface the most recent failed
      // LLM call so the UI can show the real error instead of silently
      // spinning forever.
      return {
        done: false,
        cardIds: [],
        provider: null,
        lastError: await recentFailure(),
        topUpsLeft: topUps,
        suggestHigherLevel,
        targetLanguageEnabled,
      }
    },
  )

  app.post(
    '/more',
    {
      preHandler: attachLlmRateKey,
      schema: {
        body: z.object({
          count: z.number().int().min(1).max(MAX_DAILY_NEW_COUNT).default(5),
          fillShortfall: z.boolean().default(false),
        }),
        response: { 202: z.object({ jobId: z.string(), status: z.literal('queued') }) },
      },
    },
    async (req, reply) => {
      const userId = req.user!.userId
      const settings = await app.prisma.userSettings.findUniqueOrThrow({
        where: { userId },
        include: { targetLanguage: { select: { enabled: true } } },
      })
      if (!settings.targetLanguage.enabled) {
        throw app.httpErrors.badRequest('TARGET_LANGUAGE_DISABLED')
      }
      if (!settings.preferredLlmProvider) {
        throw app.httpErrors.badRequest('LLM_PROVIDER_NOT_SET')
      }
      const key = await app.prisma.llmApiKey.findUnique({
        where: { userId_provider: { userId, provider: settings.preferredLlmProvider } },
      })
      if (!key) {
        throw app.httpErrors.badRequest(`LLM_API_KEY_MISSING:${settings.preferredLlmProvider}`)
      }

      // Must have a daily deck already so we know what to extend
      const { day, generationDate } = await todayFor(userId)
      const existing = await app.prisma.dailyGenerationLog.findUnique({
        where: {
          userId_generationDate_languageCode: {
            userId,
            generationDate,
            languageCode: settings.targetLanguageCode,
          },
        },
      })
      if (!existing) {
        throw app.httpErrors.badRequest('NO_DAILY_DECK')
      }

      // The top-up is taken before anything else happens, so requests arriving together cannot
      // all find the last one free; it is handed back if nothing gets queued after all.
      const topUp = req.body.fillShortfall ? topUpsKey(userId, day) : null
      if (topUp) {
        const taken = await spendQuota(app.redis, topUp, {
          max: MAX_DAILY_TOP_UPS,
          windowSeconds: TOP_UP_COUNT_TTL_SECONDS,
        })
        if (!taken.allowed) {
          await app.redis.decr(topUp)
          throw app.httpErrors.conflict('TOP_UP_LIMIT')
        }
      }

      try {
        await spendLlmQuota(req, reply, 'generate-more', LLM_QUOTAS.generateMore)
        await app.redis.del(noNewWordsKey(userId))
        const job = await app.queues.userGeneration.add('generateMoreForUser', {
          userId,
          generationDate: generationDate.toISOString(),
          mode: 'ADDITIONAL',
          count: req.body.count,
        })
        reply.code(202)
        return { jobId: job.id!, status: 'queued' as const }
      } catch (err) {
        if (topUp) await app.redis.decr(topUp)
        throw err
      }
    },
  )

  // mark unused import as referenced to silence linters if any
  void QUEUE_NAMES
}
