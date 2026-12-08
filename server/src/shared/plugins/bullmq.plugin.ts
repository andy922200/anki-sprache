import fp from 'fastify-plugin'
import { Queue } from 'bullmq'
import { env } from '@/config/env.config.js'

export const QUEUE_NAMES = {
  userGeneration: 'user-generation',
  dailyFanout: 'daily-fanout',
} as const

/**
 * Job options for every producer of a queue. The API and the worker (whose fan-out queues the
 * daily jobs) both create these queues, so they share one definition: Redis never evicts, so
 * finished jobs must be trimmed, and a producer without these gets no retries at all.
 */
export const JOB_DEFAULTS = {
  userGeneration: {
    attempts: 2,
    backoff: { type: 'exponential', delay: 2000 },
    removeOnComplete: { count: 500 },
    removeOnFail: { count: 1000 },
  },
  dailyFanout: {
    attempts: 2,
    removeOnComplete: { count: 100 },
    removeOnFail: { count: 200 },
  },
} as const

export default fp(async (app) => {
  const connection = { url: env.REDIS_URL }

  const userGeneration = new Queue(QUEUE_NAMES.userGeneration, {
    connection,
    defaultJobOptions: JOB_DEFAULTS.userGeneration,
  })

  const dailyFanout = new Queue(QUEUE_NAMES.dailyFanout, {
    connection,
    defaultJobOptions: JOB_DEFAULTS.dailyFanout,
  })

  // Connection errors (e.g. Redis down) reach no log unless someone listens.
  for (const queue of [userGeneration, dailyFanout]) {
    queue.on('error', (err) => app.log.error({ err, queue: queue.name }, 'queue error'))
  }

  app.decorate('queues', { userGeneration, dailyFanout })

  app.addHook('onClose', async () => {
    await Promise.all([userGeneration.close(), dailyFanout.close()])
  })
})
