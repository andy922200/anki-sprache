import { randomUUID } from 'node:crypto'
import type { FastifyReply } from 'fastify'
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { z } from 'zod'
import {
  MAX_DAILY_NEW_COUNT,
  MAX_DAILY_TOP_UPS,
  SHORT_STREAK_HINT_THRESHOLD,
} from '@/config/limits.config.js'
import { LLM_QUOTAS } from '@/config/rate-limit.config.js'
import { acquireLock } from '@/shared/lock/redisLock.js'
import { safeLlmErrorCode } from '@/shared/llm/errors.js'
import { refundQuota, spendQuota } from '@/shared/quota/quota.js'
import { llmProviderSchema } from '@/shared/schemas/enums.js'
import { generationDateFor, localDateFor } from '@/shared/time/localDay.js'
import {
  GENERATION_ACTIONS,
  type GenerationAction,
  type GenerationJobData,
  deckVersion,
} from './generation.jobs.js'
import { noNewWordsKey, shortStreakKey } from './generation.service.js'

const TOP_UP_COUNT_TTL_SECONDS = 2 * 24 * 60 * 60
const queuedSchema = z.object({ jobId: z.string(), status: z.literal('queued') })
const versionSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .optional()
const topUpsKey = (userId: string, day: string) => `gen:top-ups:${userId}:${day}`
const lemmasSchema = z.array(z.string().min(1).max(60)).max(8)

export const generationRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('onRequest', app.authenticate)

  async function loadDeck(userId: string) {
    const settings = await app.prisma.userSettings.findUniqueOrThrow({
      where: { userId },
      include: { targetLanguage: { select: { enabled: true } } },
    })
    const { timezone } = await app.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { timezone: true },
    })
    const now = new Date()
    const generationDate = generationDateFor(timezone, now)
    const log = await app.prisma.dailyGenerationLog.findUnique({
      where: {
        userId_generationDate_languageCode: {
          userId,
          generationDate,
          languageCode: settings.targetLanguageCode,
        },
      },
    })
    return { settings, generationDate, day: localDateFor(timezone, now), log }
  }

  async function enqueue(options: {
    userId: string
    action: GenerationAction
    count?: number
    expectedVersion?: string
    reply: FastifyReply
  }) {
    const { userId, action, count, expectedVersion, reply } = options
    const lockKey = `lock:generation-enqueue:${userId}`
    let lock = await acquireLock(app.redis, lockKey, 30)
    for (let retry = 0; !lock && retry < 5; retry++) {
      await new Promise((resolve) => setTimeout(resolve, 30))
      lock = await acquireLock(app.redis, lockKey, 30)
    }
    if (!lock) throw app.httpErrors.conflict('GENERATION_IN_PROGRESS')
    const reservations: { key: string; expiresAt: number; reservationId: string }[] = []
    let possiblyQueued = false
    try {
      const { settings, generationDate, day, log } = await loadDeck(userId)
      if (action === 'daily' && log?.cardIds.length) {
        reply.code(200)
        return {
          jobId: null,
          status: 'already-done' as const,
          cardIds: log.cardIds,
          provider: log.provider,
        }
      }
      if (!settings.targetLanguage.enabled)
        throw app.httpErrors.badRequest('TARGET_LANGUAGE_DISABLED')

      const queue = app.queues.userGeneration
      const dedupId = `generation:${userId}:${action}`
      const inFlight = await Promise.all(
        GENERATION_ACTIONS.map((kind) =>
          queue.getDeduplicationJobId(`generation:${userId}:${kind}`),
        ),
      )
      const sameId = inFlight[GENERATION_ACTIONS.indexOf(action)]
      if (sameId) {
        const sameJob = await queue.getJob(sameId)
        if (
          sameJob?.data.generationDate === generationDate.toISOString() &&
          sameJob.data.context?.languageCode === settings.targetLanguageCode &&
          sameJob.data.count === count &&
          (!expectedVersion || expectedVersion === deckVersion(sameJob.data.context.baseDeck))
        ) {
          reply.code(202)
          return { jobId: sameId, status: 'queued' as const }
        }
        throw app.httpErrors.conflict('GENERATION_IN_PROGRESS')
      }
      if (inFlight.some(Boolean)) throw app.httpErrors.conflict('GENERATION_IN_PROGRESS')
      if (expectedVersion && expectedVersion !== deckVersion(log)) {
        throw app.httpErrors.conflict('GENERATION_CONTEXT_CHANGED')
      }

      const additional = action === 'additional' || action === 'shortfall'
      if (additional && !log?.cardIds.length) throw app.httpErrors.badRequest('NO_DAILY_DECK')
      if (action === 'shortfall') {
        const key = topUpsKey(userId, day)
        const topUp = await spendQuota(app.redis, key, {
          max: MAX_DAILY_TOP_UPS,
          windowSeconds: TOP_UP_COUNT_TTL_SECONDS,
        })
        if (!topUp.allowed) throw app.httpErrors.conflict('TOP_UP_LIMIT')
        reservations.push({ key, ...topUp })
      }

      const quotaKey = `quota:${additional ? 'generate-more' : 'generate-today'}:${userId}`
      const taken = await spendQuota(
        app.redis,
        quotaKey,
        additional ? LLM_QUOTAS.generateMore : LLM_QUOTAS.generateToday,
      )
      if (!taken.allowed) {
        reply.header('retry-after', String(taken.retryAfterSeconds))
        throw app.httpErrors.tooManyRequests(
          `Rate limit exceeded, retry in ${taken.retryAfterSeconds}s`,
        )
      }
      reservations.push({ key: quotaKey, ...taken })
      await app.redis.del(noNewWordsKey(userId))
      const jobId = randomUUID()
      const data: GenerationJobData = {
        userId,
        generationDate: generationDate.toISOString(),
        mode: additional ? 'ADDITIONAL' : 'DAILY',
        count,
        replace: action === 'force',
        fillShortfall: action === 'shortfall',
        context: {
          languageCode: settings.targetLanguageCode,
          cefrLevel: settings.cefrLevel,
          nativeLanguageCode: settings.nativeLanguageCode,
          baseDeck: log ? { id: log.id, cardIds: log.cardIds } : null,
          resultLogId: `gen-${jobId}`,
        },
      }
      possiblyQueued = true
      try {
        const job = await queue.add(additional ? 'generateMoreForUser' : 'generateForUser', data, {
          jobId,
          deduplication: { id: dedupId },
        })
        if (job.id !== jobId) possiblyQueued = false
        reply.code(202)
        return { jobId: job.id!, status: 'queued' as const }
      } catch (err) {
        // These Redis replies reject the write itself. A transport error can arrive after commit.
        possiblyQueued = !(
          err instanceof Error &&
          err.name === 'ReplyError' &&
          /^(OOM |READONLY )/.test(err.message)
        )
        if (possiblyQueued) {
          const confirmed = await queue.getJob(jobId).catch(() => undefined)
          if (confirmed) {
            reply.code(202)
            return { jobId, status: 'queued' as const }
          }
        }
        throw app.httpErrors.serviceUnavailable('GENERATION_QUEUE_UNAVAILABLE')
      }
    } finally {
      if (!possiblyQueued) {
        for (const reservation of reservations) {
          await refundQuota(app.redis, reservation.key, reservation).catch(() => {
            app.log.warn('Could not return a generation quota reservation')
          })
        }
      }
      await lock.release()
    }
  }

  app.post(
    '/today',
    {
      schema: {
        querystring: z.object({
          force: z
            .string()
            .optional()
            .transform((value) => value === 'true'),
          deckVersion: versionSchema,
        }),
        response: {
          202: queuedSchema,
          200: z.object({
            jobId: z.null(),
            status: z.literal('already-done'),
            cardIds: z.array(z.string()),
            provider: llmProviderSchema.nullable(),
          }),
        },
      },
    },
    async (req, reply) =>
      enqueue({
        userId: req.user!.userId,
        action: req.query.force ? 'force' : 'daily',
        expectedVersion: req.query.deckVersion,
        reply,
      }),
  )

  app.get(
    '/status',
    {
      schema: {
        querystring: z.object({ jobId: z.string().min(1).max(128).optional() }),
        response: {
          200: z.object({
            done: z.boolean(),
            cardIds: z.array(z.string()),
            provider: llmProviderSchema.nullable(),
            lastError: z.string().nullable(),
            topUpsLeft: z.number().int(),
            suggestHigherLevel: z.boolean(),
            targetLanguageEnabled: z.boolean(),
            deckVersion: z.string(),
            job: z
              .object({
                state: z.enum(['pending', 'completed', 'failed', 'expired']),
                short: z.boolean().optional(),
                retainedDeck: z.boolean().optional(),
                unavailable: z.boolean().optional(),
                cardIds: z.array(z.string()).optional(),
                rejectedLemmas: lemmasSchema.optional(),
              })
              .optional(),
          }),
        },
      },
    },
    async (req) => {
      const userId = req.user!.userId
      const { settings, day, log } = await loadDeck(userId)
      const topUps = Number((await app.redis.get(topUpsKey(userId, day))) ?? 0)
      const streak = Number((await app.redis.get(shortStreakKey(userId))) ?? 0)
      const response = {
        done: !!log?.cardIds.length,
        cardIds: log?.cardIds ?? [],
        provider: log?.provider ?? null,
        lastError: null as string | null,
        topUpsLeft: Math.max(0, MAX_DAILY_TOP_UPS - Math.max(0, topUps)),
        suggestHigherLevel: streak >= SHORT_STREAK_HINT_THRESHOLD,
        targetLanguageEnabled: settings.targetLanguage.enabled,
        deckVersion: deckVersion(log),
      }
      const stored = req.query.jobId
        ? await app.queues.userGeneration.getJob(req.query.jobId)
        : undefined
      if (req.query.jobId && !stored) return { ...response, job: { state: 'expired' as const } }
      if (stored) {
        if (stored.data.userId !== userId || stored.data.automatic === true)
          throw app.httpErrors.notFound('Generation job not found')
        const state = await stored.getState()
        if (state === 'completed') {
          const result = stored.returnvalue
          const rejected = lemmasSchema.safeParse(result?.rejectedLemmas)
          return {
            ...response,
            job: {
              state,
              short: result?.short === true,
              retainedDeck: result?.retainedDeck === true,
              unavailable: result?.unavailable === true,
              cardIds: Array.isArray(result?.cardIds) ? result.cardIds : [],
              rejectedLemmas: rejected.success ? rejected.data : undefined,
            },
          }
        }
        if (state !== 'failed') return { ...response, job: { state: 'pending' as const } }
        const reason = stored.failedReason
        if (reason === 'NO_NEW_WORDS') {
          const cached = await app.redis.get(noNewWordsKey(userId))
          let words: string[] = []
          if (cached) {
            try {
              const parsed = lemmasSchema.safeParse(JSON.parse(cached))
              if (parsed.success) words = parsed.data
            } catch {
              // The cache can contain a payload from an older worker.
            }
          }
          return { ...response, lastError: 'NO_NEW_WORDS', job: { state, rejectedLemmas: words } }
        }
        return {
          ...response,
          lastError: reason === 'GENERATION_CONTEXT_CHANGED' ? reason : 'LLM_MATERIAL_UNAVAILABLE',
          job: { state },
        }
      }
      const failure = await app.prisma.llmUsageLog.findFirst({
        where: {
          userId,
          purpose: 'DAILY_GEN',
          success: false,
          createdAt: { gte: new Date(Date.now() - 60 * 60 * 1000) },
        },
        orderBy: { createdAt: 'desc' },
        select: { errorCode: true },
      })
      // A legacy row can contain arbitrary SDK text. No provider-account state is public.
      if (safeLlmErrorCode(failure?.errorCode)) response.lastError = 'LLM_MATERIAL_UNAVAILABLE'
      return response
    },
  )

  app.post(
    '/more',
    {
      schema: {
        body: z.object({
          count: z.number().int().min(1).max(MAX_DAILY_NEW_COUNT).default(5),
          fillShortfall: z.boolean().default(false),
          deckVersion: versionSchema,
        }),
        response: { 202: queuedSchema },
      },
    },
    async (req, reply) => {
      const result = await enqueue({
        userId: req.user!.userId,
        action: req.body.fillShortfall ? 'shortfall' : 'additional',
        count: req.body.count,
        expectedVersion: req.body.deckVersion,
        reply,
      })
      if (result.status !== 'queued') throw app.httpErrors.conflict('GENERATION_CONTEXT_CHANGED')
      return result
    },
  )
}
