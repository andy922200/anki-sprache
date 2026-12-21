import sensible from '@fastify/sensible'
import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'
import { toLlmRequestError } from '@/shared/llm/errors.js'

vi.mock('@/config/env.config.js', () => ({ isDev: false, env: {} }))

const { default: errorHandlerPlugin } = await import('../errorHandler.js')

interface LogLine {
  level: number
  msg?: string
  [key: string]: unknown
}

const PINO_WARN = 40
const PINO_ERROR = 50

async function setup(fail: () => never) {
  const lines: LogLine[] = []
  const app = Fastify({
    logger: { level: 'info', stream: { write: (line: string) => lines.push(JSON.parse(line)) } },
  })
  await app.register(sensible)
  await app.register(errorHandlerPlugin)
  app.get('/boom', async () => fail())
  await app.ready()
  return { app, lines }
}

describe('errorHandler', () => {
  it('logs a 5xx raised with a status code and hides its message from the client', async () => {
    const { app, lines } = await setup(() => {
      throw errorWithStatus(503, 'redis password is hunter2')
    })

    const res = await app.inject({ method: 'GET', url: '/boom' })

    expect(res.statusCode).toBe(503)
    expect(res.json().message).toBe('Something went wrong')
    expect(res.body).not.toContain('hunter2')
    const logged = lines.find((l) => l.level >= PINO_ERROR)
    expect(logged).toBeDefined()
    expect(JSON.stringify(logged)).toContain('hunter2')
  })

  it('still returns the message of a 4xx and does not log it as an error', async () => {
    const { app, lines } = await setup(() => {
      throw errorWithStatus(409, 'EXAMPLES_GENERATION_IN_PROGRESS')
    })

    const res = await app.inject({ method: 'GET', url: '/boom' })

    expect(res.statusCode).toBe(409)
    expect(res.json().message).toBe('EXAMPLES_GENERATION_IN_PROGRESS')
    expect(lines.some((l) => l.level >= PINO_ERROR)).toBe(false)
  })

  it('answers 404 when Prisma cannot find the record', async () => {
    const { app } = await setup(() => {
      throw Object.assign(new Error('No record found'), { code: 'P2025' })
    })

    const res = await app.inject({ method: 'GET', url: '/boom' })

    expect(res.statusCode).toBe(404)
    expect(res.json().error).toBe('NotFound')
  })

  it('records why an LLM call failed without changing the 424 body', async () => {
    const upstream = Object.assign(new Error('change-me-leaked-sdk-header'), { status: 503 })
    const { app, lines } = await setup(() => {
      throw toLlmRequestError(upstream)
    })

    const res = await app.inject({ method: 'GET', url: '/boom' })

    expect(res.statusCode).toBe(424)
    expect(res.json().message).toBe('LLM_MATERIAL_UNAVAILABLE')
    const logged = lines.find((l) => l.level === PINO_WARN)
    expect(logged).toMatchObject({ code: 'LLM_UPSTREAM_ERROR' })
    expect(JSON.stringify(lines)).not.toContain('change-me-leaked-sdk-header')
  })
})

function errorWithStatus(statusCode: number, message: string) {
  return Object.assign(new Error(message), { statusCode })
}
