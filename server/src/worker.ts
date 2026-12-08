import { Queue, UnrecoverableError, Worker, type Job } from 'bullmq'
import { PrismaPg } from '@prisma/adapter-pg'
import { Redis } from 'ioredis'
import pino from 'pino'
import { PrismaClient } from './generated/prisma/client.js'
import { env, isDev } from './config/env.config.js'
import { closeWithin, SHUTDOWN_DEADLINE_MS } from './shared/process/shutdown.js'
import { JOB_DEFAULTS, QUEUE_NAMES } from './shared/plugins/bullmq.plugin.js'
import {
  isAutomaticRetryPending,
  NO_NEW_WORDS_TTL_SECONDS,
  NoNewWordsError,
  fanOutDailyGeneration,
  generateForUser,
  generateAdditionalForUser,
  noNewWordsKey,
  recordShortStreak,
  type GenerateForUserInput,
} from './modules/generation/generation.service.js'
import { deleteExpiredRefreshTokens } from './modules/auth/auth.service.js'

interface GenerationJobData {
  userId: string
  generationDate: string
  /** Queued by the daily fan-out rather than by a person. */
  automatic?: boolean
  mode?: 'DAILY' | 'ADDITIONAL'
  count?: number
  replace?: boolean
}

const log = pino({
  level: env.LOG_LEVEL,
  transport: isDev
    ? { target: 'pino-pretty', options: { translateTime: 'HH:MM:ss Z' } }
    : undefined,
})

async function main() {
  const adapter = new PrismaPg({ connectionString: env.DATABASE_URL })
  const prisma = new PrismaClient({ adapter })
  await prisma.$connect()
  const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null })
  const connection = { url: env.REDIS_URL }

  const userGenerationQueue = new Queue(QUEUE_NAMES.userGeneration, {
    connection,
    defaultJobOptions: JOB_DEFAULTS.userGeneration,
  })

  // Stored on a short deck too, so the UI can offer a top-up that skips these lemmas.
  async function rememberRejected(userId: string, lemmas: string[] = []) {
    if (!lemmas.length) return
    await redis.set(noNewWordsKey(userId), JSON.stringify(lemmas), 'EX', NO_NEW_WORDS_TTL_SECONDS)
  }

  async function trackShortStreak(userId: string, short: boolean | undefined) {
    if (short !== undefined) await recordShortStreak(redis, userId, short)
  }

  async function runGenerationJob(job: Job<GenerationJobData>) {
    const date = new Date(job.data.generationDate)
    if (job.data.mode === 'ADDITIONAL') {
      log.info(
        { jobId: job.id, userId: job.data.userId, count: job.data.count },
        'generateAdditionalForUser: start',
      )
      const result = await generateAdditionalForUser(prisma, redis, {
        userId: job.data.userId,
        generationDate: date,
        count: job.data.count ?? 5,
      })
      log.info({ jobId: job.id, ...result }, 'generateAdditionalForUser: done')
      await rememberRejected(job.data.userId, result.rejectedLemmas)
      await trackShortStreak(job.data.userId, result.short)
      return result
    }
    const input: GenerateForUserInput = {
      userId: job.data.userId,
      generationDate: date,
      replace: job.data.replace,
    }
    log.info({ jobId: job.id, userId: input.userId }, 'generateForUser: start')
    const result = await generateForUser(prisma, redis, input)
    log.info({ jobId: job.id, ...result }, 'generateForUser: done')
    await rememberRejected(input.userId, result.rejectedLemmas)
    await trackShortStreak(input.userId, result.short)
    return result
  }

  const userGenerationWorker = new Worker<GenerationJobData>(
    QUEUE_NAMES.userGeneration,
    async (job: Job<GenerationJobData>) => {
      try {
        return await runGenerationJob(job)
      } catch (err) {
        if (!(err instanceof NoNewWordsError)) throw err
        // A daily job nobody is watching tries again later, now with the refused words
        // remembered for its prompt; only its last failure is reported like a click's.
        if (isAutomaticRetryPending(job)) throw err
        log.warn(
          { jobId: job.id, userId: job.data.userId, rejectedLemmas: err.rejectedLemmas },
          'generation: LLM returned only words the user already has',
        )
        await recordShortStreak(redis, job.data.userId, true)
        await redis.set(
          noNewWordsKey(job.data.userId),
          JSON.stringify(err.rejectedLemmas),
          'EX',
          NO_NEW_WORDS_TTL_SECONDS,
        )
        // Retrying would just ask the same LLM again; the user decides whether to try once more.
        throw new UnrecoverableError(err.message)
      }
    },
    { connection, concurrency: 4 },
  )

  const fanoutWorker = new Worker(
    QUEUE_NAMES.dailyFanout,
    async () => {
      const enqueued = await fanOutDailyGeneration(prisma, userGenerationQueue, new Date())
      // Housekeeping rides on this hourly run; failing it must not repeat the fan-out.
      const expiredTokens = await deleteExpiredRefreshTokens(prisma, new Date()).catch((err) => {
        log.error({ err }, 'dailyFanout: could not delete expired refresh tokens')
        return 0
      })
      log.info({ enqueued, expiredTokens }, 'dailyFanout: done')
      return { enqueued }
    },
    { connection, concurrency: 1 },
  )

  // Register repeatable fanout job (runs every hour)
  const fanoutQueue = new Queue(QUEUE_NAMES.dailyFanout, {
    connection,
    defaultJobOptions: JOB_DEFAULTS.dailyFanout,
  })
  await fanoutQueue.add(
    'fanOutDaily',
    {},
    { repeat: { pattern: '0 * * * *' }, jobId: 'daily-fanout-cron' },
  )

  userGenerationWorker.on('failed', (job, err) => {
    log.error({ jobId: job?.id, err }, 'user-generation job failed')
  })
  fanoutWorker.on('failed', (job, err) => {
    log.error({ jobId: job?.id, err }, 'daily-fanout job failed')
  })

  // Connection errors (e.g. Redis down) reach nobody unless someone listens.
  redis.on('error', (err) => log.error({ err }, 'redis error'))
  userGenerationWorker.on('error', (err) => log.error({ err }, 'user-generation worker error'))
  fanoutWorker.on('error', (err) => log.error({ err }, 'daily-fanout worker error'))
  userGenerationQueue.on('error', (err) => log.error({ err }, 'user-generation queue error'))
  fanoutQueue.on('error', (err) => log.error({ err }, 'daily-fanout queue error'))

  log.info('Workers started')

  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, async () => {
      log.info(`Received ${sig}, shutting down workers`)
      const exitCode = await closeWithin(
        async () => {
          await Promise.all([
            userGenerationWorker.close(),
            fanoutWorker.close(),
            userGenerationQueue.close(),
            fanoutQueue.close(),
          ])
          await prisma.$disconnect()
          await redis.quit()
        },
        SHUTDOWN_DEADLINE_MS,
        (err) => log.error({ err }, 'shutdown did not finish cleanly'),
      )
      process.exit(exitCode)
    })
  }
}

main().catch((err) => {
  console.error('Worker failed to start', err)
  process.exit(1)
})
