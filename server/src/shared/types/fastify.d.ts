import type { PrismaClient } from '@/generated/prisma/client.js'
import type { Redis } from 'ioredis'
import type { Queue } from 'bullmq'
import type { GenerationJobData } from '@/modules/generation/generation.jobs.js'

declare module 'fastify' {
  interface FastifyInstance {
    prisma: PrismaClient
    redis: Redis
    queues: {
      userGeneration: Queue<GenerationJobData>
    }
    authenticate: (
      req: import('fastify').FastifyRequest,
      reply: import('fastify').FastifyReply,
    ) => Promise<void>
  }

  interface FastifyRequest {
    user?: {
      userId: string
      email: string
    }
  }
}
