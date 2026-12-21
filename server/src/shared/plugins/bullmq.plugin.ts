import { Queue } from 'bullmq'
import fp from 'fastify-plugin'
import { env } from '@/config/env.config.js'
import type { GenerationJobData } from '@/modules/generation/generation.jobs.js'

export const QUEUE_NAMES = {
  userGeneration: 'user-generation',
  refreshTokenCleanup: 'refresh-token-cleanup',
} as const

export const JOB_DEFAULTS = {
  userGeneration: {
    attempts: 2,
    backoff: { type: 'exponential', delay: 2000 },
    removeOnComplete: { count: 500 },
    removeOnFail: { count: 1000 },
  },
} as const

export default fp(async (app) => {
  const userGeneration = new Queue<GenerationJobData>(QUEUE_NAMES.userGeneration, {
    connection: { url: env.REDIS_URL },
    defaultJobOptions: JOB_DEFAULTS.userGeneration,
  })
  userGeneration.on('error', () => app.log.error({ queue: userGeneration.name }, 'queue error'))
  app.decorate('queues', { userGeneration })
  app.addHook('onClose', async () => userGeneration.close())
})
