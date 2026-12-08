import sensible from '@fastify/sensible'
import Fastify from 'fastify'
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/config/env.config.js', () => ({ isDev: false, env: {} }))

const { llmKeysRoutes } = await import('../llmKeys.routes.js')
const { default: errorHandlerPlugin } = await import('@/shared/plugins/errorHandler.js')

async function remove(deleteMany: () => Promise<{ count: number }>) {
  const llmApiKey = { deleteMany: vi.fn(deleteMany) }
  const app = Fastify()
  app.setValidatorCompiler(validatorCompiler)
  app.setSerializerCompiler(serializerCompiler)
  await app.register(sensible)
  await app.register(errorHandlerPlugin)
  app.decorate('prisma', { llmApiKey } as never)
  app.decorate('authenticate', async (req) => {
    req.user = { userId: 'u1', email: 'a@example.com' }
  })
  await app.register(llmKeysRoutes, { prefix: '/me/llm-keys' })

  const res = await app.inject({ method: 'DELETE', url: '/me/llm-keys/GOOGLE' })
  return { res, llmApiKey }
}

describe('DELETE /me/llm-keys/:provider', () => {
  it("removes only this user's key, and is fine when there is none", async () => {
    const { res, llmApiKey } = await remove(async () => ({ count: 0 }))

    expect(res.statusCode).toBe(200)
    expect(llmApiKey.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'u1', provider: 'GOOGLE' },
    })
  })

  it('does not report a key as deleted when the database fails', async () => {
    const { res } = await remove(async () => {
      throw new Error('connection terminated')
    })

    expect(res.statusCode).toBe(500)
  })
})
