import { Queue, UnrecoverableError, Worker, type Job } from 'bullmq'
import { PrismaPg } from '@prisma/adapter-pg'
import { Redis } from 'ioredis'
import pino from 'pino'
import { PrismaClient } from './generated/prisma/client.js'
import { env, isDev } from './config/env.config.js'
import { closeWithin, SHUTDOWN_DEADLINE_MS } from './shared/process/shutdown.js'
import { QUEUE_NAMES } from './shared/plugins/bullmq.plugin.js'
import { LlmRequestError } from './shared/llm/errors.js'
import { closeManagedRequestLimit } from './shared/llm/managed-request-limit.js'
import type { GenerationJobData } from './modules/generation/generation.jobs.js'
import {
  GenerationConflictError,
  NO_NEW_WORDS_TTL_SECONDS,
  NoNewWordsError,
  generateForUser,
  generateAdditionalForUser,
  noNewWordsKey,
  recordShortStreak,
} from './modules/generation/generation.service.js'
import { deleteExpiredRefreshTokens } from './modules/auth/auth.service.js'

const log = pino({
  level: env.LOG_LEVEL,
  transport: isDev
    ? { target: 'pino-pretty', options: { translateTime: 'HH:MM:ss Z' } }
    : undefined,
})

async function runGenerationJob(job: Job<GenerationJobData>, prisma: PrismaClient, redis: Redis) {
  if (
    job.data.automatic === true ||
    (job.data.mode !== 'ADDITIONAL' && typeof job.data.replace !== 'boolean' && !job.data.context)
  ) {
    throw new UnrecoverableError('LEGACY_GENERATION_RETIRED')
  }

  const { userId, replace, count, mode } = job.data
  const generationDate = new Date(job.data.generationDate)
  if (!Number.isFinite(generationDate.getTime()))
    throw new UnrecoverableError('GENERATION_CONTEXT_CHANGED')

  try {
    let context = job.data.context
    if (!context) {
      // A legacy Force/append already picked up by an old worker has no snapshot to
      // prove whether it committed. Keep its record and let the user request it anew.
      if ((replace || mode === 'ADDITIONAL') && job.attemptsStarted > 1) {
        throw new GenerationConflictError()
      }
      const settings = await prisma.userSettings.findUniqueOrThrow({ where: { userId } })
      const deck = await prisma.dailyGenerationLog.findUnique({
        where: {
          userId_generationDate_languageCode: {
            userId,
            generationDate,
            languageCode: settings.targetLanguageCode,
          },
        },
        select: { id: true, cardIds: true },
      })
      context = {
        languageCode: settings.targetLanguageCode,
        cefrLevel: settings.cefrLevel,
        nativeLanguageCode: settings.nativeLanguageCode,
        baseDeck: deck,
        resultLogId: `gen-${job.id}`,
      }
      await job.updateData({ ...job.data, context })
    }
    const result =
      mode === 'ADDITIONAL'
        ? await generateAdditionalForUser(prisma, redis, {
            userId,
            generationDate,
            count: count ?? 5,
            context,
          })
        : await generateForUser(prisma, redis, { userId, generationDate, replace, context })

    if (result.short !== undefined && !result.replayed)
      await recordShortStreak(redis, userId, result.short)
    log.info(
      { jobId: job.id, createdNew: result.createdNew, reusedExisting: result.reusedExisting },
      'user-generation job completed',
    )
    return result
  } catch (err) {
    if (err instanceof LlmRequestError) {
      log.warn(
        { jobId: job.id, code: err.code, statusCode: err.statusCode },
        'Managed LLM could not complete generation',
      )
      throw new UnrecoverableError(err.code)
    }
    if (err instanceof GenerationConflictError) throw new UnrecoverableError(err.message)
    if (err instanceof NoNewWordsError) {
      try {
        await recordShortStreak(redis, userId, true)
        await redis.set(
          noNewWordsKey(userId),
          JSON.stringify(err.rejectedLemmas),
          'EX',
          NO_NEW_WORDS_TTL_SECONDS,
        )
      } catch {
        log.warn({ jobId: job.id }, 'Could not record generation hints')
      }
      throw new UnrecoverableError('NO_NEW_WORDS')
    }
    // BullMQ stores the thrown message and stack. Keep raw dependency errors at this boundary.
    throw new Error('GENERATION_FAILED')
  }
}

async function main() {
  const adapter = new PrismaPg({ connectionString: env.DATABASE_URL })
  const prisma = new PrismaClient({ adapter })
  await prisma.$connect()
  const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null })
  const connection = { url: env.REDIS_URL }
  redis.on('error', () => log.error('Worker Redis connection error'))

  const legacy = new Queue('daily-fanout', { connection })
  legacy.on('error', () => log.error('Legacy fan-out queue connection error'))
  try {
    await legacy.removeJobScheduler('daily-fanout')
  } finally {
    await legacy.close()
  }

  const cleanupQueue = new Queue(QUEUE_NAMES.refreshTokenCleanup, { connection })
  cleanupQueue.on('error', () => log.error('Refresh token cleanup queue connection error'))
  await cleanupQueue.upsertJobScheduler(
    'refresh-token-cleanup',
    { pattern: '0 * * * *' },
    {
      name: 'deleteExpiredRefreshTokens',
      opts: { attempts: 2, removeOnComplete: { count: 100 }, removeOnFail: { count: 200 } },
    },
  )

  const userGenerationWorker = new Worker<GenerationJobData>(
    QUEUE_NAMES.userGeneration,
    (job) => runGenerationJob(job, prisma, redis),
    { connection, concurrency: 4 },
  )
  userGenerationWorker.on('failed', (job) =>
    log.error({ jobId: job?.id }, 'User generation job failed'),
  )
  userGenerationWorker.on('error', () => log.error('User generation worker error'))

  const cleanupWorker = new Worker(
    QUEUE_NAMES.refreshTokenCleanup,
    async () => {
      try {
        const expiredTokens = await deleteExpiredRefreshTokens(prisma, new Date())
        log.info({ expiredTokens }, 'Expired refresh tokens deleted')
        return { expiredTokens }
      } catch {
        throw new Error('REFRESH_TOKEN_CLEANUP_FAILED')
      }
    },
    { connection, concurrency: 1 },
  )
  cleanupWorker.on('failed', (job) =>
    log.error({ jobId: job?.id }, 'Refresh token cleanup job failed'),
  )
  cleanupWorker.on('error', () => log.error('Refresh token cleanup worker error'))
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, async () => {
      log.info(`Received ${sig}, shutting down workers`)
      const exitCode = await closeWithin(
        async () => {
          await Promise.all([
            userGenerationWorker.close(),
            cleanupWorker.close(),
            cleanupQueue.close(),
          ])
          closeManagedRequestLimit()
          await prisma.$disconnect()
          await redis.quit()
        },
        SHUTDOWN_DEADLINE_MS,
        () => log.error('Worker shutdown did not finish cleanly'),
      )
      process.exit(exitCode)
    })
  }

  await Promise.all([userGenerationWorker.waitUntilReady(), cleanupWorker.waitUntilReady()])
  // Deployment needs this signal even when LOG_LEVEL suppresses informational logs.
  console.info('Workers started')
}

main().catch(() => {
  console.error('Worker failed to start')
  process.exit(1)
})
