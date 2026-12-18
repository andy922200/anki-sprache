import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import Fastify, { type FastifyInstance } from 'fastify'
import cors from '@fastify/cors'
import helmet from '@fastify/helmet'
import sensible from '@fastify/sensible'
import rateLimit from '@fastify/rate-limit'
import cookie from '@fastify/cookie'
import swagger from '@fastify/swagger'
import swaggerUi from '@fastify/swagger-ui'
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod'
import { z } from 'zod'

import { env, isDev, isProd } from '@/config/env.config.js'
import { RATE_LIMITS } from '@/config/rate-limit.config.js'
import prismaPlugin from '@/shared/plugins/prisma.plugin.js'
import redisPlugin from '@/shared/plugins/redis.plugin.js'
import bullmqPlugin from '@/shared/plugins/bullmq.plugin.js'
import authPlugin from '@/shared/plugins/auth.plugin.js'
import { closeManagedRequestLimit } from '@/shared/llm/managed-request-limit.js'
import errorHandlerPlugin from '@/shared/plugins/errorHandler.js'

import { authRoutes } from '@/modules/auth/auth.routes.js'
import { usersRoutes } from '@/modules/users/users.routes.js'
import { settingsRoutes } from '@/modules/settings/settings.routes.js'
import { llmKeysRoutes } from '@/modules/llmKeys/llmKeys.routes.js'
import { languagesRoutes } from '@/modules/languages/languages.routes.js'
import { audioRoutes } from '@/modules/audio/audio.routes.js'
import { cardsRoutes } from '@/modules/cards/cards.routes.js'
import { reviewsRoutes } from '@/modules/reviews/reviews.routes.js'
import { generationRoutes } from '@/modules/generation/generation.routes.js'

// Read at run time: package.json sits above `rootDir`, one level up from both src/ and dist/.
const { version } = z
  .object({ version: z.string() })
  .parse(createRequire(import.meta.url)('../package.json'))

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: env.LOG_LEVEL,
      transport: isDev
        ? { target: 'pino-pretty', options: { translateTime: 'HH:MM:ss Z' } }
        : undefined,
    },
    // Only the private network (cloudflared on the compose network) may speak for the client:
    // req.ip is then the rightmost public X-Forwarded-For entry, which Cloudflare appends itself.
    trustProxy: 'uniquelocal',
    // Unique across restarts, so an id a user reports points at one request in the logs.
    genReqId: () => randomUUID(),
  }).withTypeProvider<ZodTypeProvider>()

  app.setValidatorCompiler(validatorCompiler)
  app.setSerializerCompiler(serializerCompiler)

  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id)
  })

  // Security + core
  await app.register(helmet, { contentSecurityPolicy: false })
  await app.register(sensible)
  await app.register(cookie)
  await app.register(cors, {
    origin: env.CORS_ORIGIN.split(',').map((s) => s.trim()),
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    // The page lives on another origin and can only read these: when to retry a 429, and the
    // request id to quote when reporting a failure.
    exposedHeaders: ['retry-after', 'x-request-id'],
  })

  // Infra plugins
  await app.register(prismaPlugin)
  await app.register(redisPlugin)
  await app.register(bullmqPlugin)
  app.addHook('onClose', async () => closeManagedRequestLimit())

  // Global rate limit with Redis store. Run at preHandler so req.user (set by
  // authenticate) is populated when keyGenerator executes.
  await app.register(rateLimit, {
    ...RATE_LIMITS.global,
    hook: 'preHandler',
    redis: app.redis,
    keyGenerator: (req) => req.user?.userId ?? req.ip,
  })

  await app.register(authPlugin)
  await app.register(errorHandlerPlugin)

  // OpenAPI docs：只在非正式環境提供，避免公開整份 API 結構
  if (!isProd) {
    await app.register(swagger, {
      transform: jsonSchemaTransform,
      openapi: {
        info: { title: 'Anki-Sprache API', version },
        servers: [{ url: `http://localhost:${env.PORT}` }],
        components: {
          securitySchemes: {
            bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
          },
        },
        // 預設每個路由都要帶 token，公開路由在自己的 schema 用 `security: []` 排除
        security: [{ bearerAuth: [] }],
      },
    })
    await app.register(swaggerUi, { routePrefix: '/docs' })
  }

  // Health
  app.get('/health', { schema: { security: [] } }, async () => ({
    status: 'ok',
    ts: new Date().toISOString(),
  }))

  // Routes
  await app.register(authRoutes, { prefix: '/auth' })
  await app.register(usersRoutes, { prefix: '/me' })
  await app.register(settingsRoutes, { prefix: '/me/settings' })
  await app.register(llmKeysRoutes, { prefix: '/me/llm-keys' })
  await app.register(languagesRoutes, { prefix: '/languages' })
  await app.register(cardsRoutes, { prefix: '/cards' })
  await app.register(audioRoutes, { prefix: '/audio' })
  await app.register(reviewsRoutes, { prefix: '/reviews' })
  await app.register(generationRoutes, { prefix: '/generate' })

  return app
}
