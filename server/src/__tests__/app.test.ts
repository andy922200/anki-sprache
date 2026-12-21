import type { FastifyInstance } from 'fastify'
import jwt from 'jsonwebtoken'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { buildApp } from '@/app.js'
import packageJson from '../../package.json' with { type: 'json' }

const mode = vi.hoisted(() => ({ isProd: false }))

vi.mock('@/config/env.config.js', () => ({
  isDev: false,
  get isProd() {
    return mode.isProd
  },
  env: {
    PORT: 3000,
    LOG_LEVEL: 'silent',
    CORS_ORIGIN: 'http://localhost:5173',
    COOKIE_DOMAIN: 'localhost',
    GOOGLE_CLIENT_ID: 'test-client',
    JWT_ACCESS_SECRET: 'change-me-test-access-secret-0000',
    R2_ACCOUNT_ID: 'test',
    R2_ACCESS_KEY_ID: 'test',
    R2_SECRET_ACCESS_KEY: 'test',
  },
}))

// 不連 DB / Redis：基礎設施 plugin 換成空殼，rate limit 因此改用記憶體 store
vi.mock('@/shared/plugins/prisma.plugin.js', async () => {
  const { default: fp } = await import('fastify-plugin')
  return { default: fp(async () => {}) }
})
vi.mock('@/shared/plugins/redis.plugin.js', async () => {
  const { default: fp } = await import('fastify-plugin')
  return { default: fp(async () => {}) }
})
vi.mock('@/shared/plugins/bullmq.plugin.js', async () => {
  const { default: fp } = await import('fastify-plugin')
  return { default: fp(async () => {}), QUEUE_NAMES: {} }
})
vi.mock('@/modules/auth/auth.service.js', () => ({
  verifyGoogleIdToken: vi.fn().mockRejectedValue(new Error('invalid token')),
  upsertUserFromGoogle: vi.fn(),
  issueTokenPairAndStore: vi.fn(),
  rotateRefreshToken: vi.fn(),
  revokeRefreshToken: vi.fn(),
}))

/** cloudflared 在 compose 內網的位址 */
const TUNNEL = '172.18.0.5'

let app: FastifyInstance

beforeAll(async () => {
  app = await buildApp()
  app.get('/test/ip', async (req) => req.ip)
  app.get('/test/id', async (req) => req.id)
  await app.ready()
})

afterAll(async () => {
  await app.close()
})

async function clientIp(remoteAddress: string, forwardedFor: string): Promise<string> {
  const res = await app.inject({
    url: '/test/ip',
    remoteAddress,
    headers: { 'x-forwarded-for': forwardedFor },
  })
  return res.body
}

async function loginStatus(forwardedFor: string): Promise<number> {
  const res = await app.inject({
    method: 'POST',
    url: '/auth/google',
    remoteAddress: TUNNEL,
    headers: { 'x-forwarded-for': forwardedFor },
    payload: { idToken: 'not-a-real-token' },
  })
  return res.statusCode
}

describe('client IP behind Cloudflare Tunnel', () => {
  it('takes the address Cloudflare appended, not what the visitor sent', async () => {
    expect(await clientIp(TUNNEL, '1.2.3.4, 203.0.113.7')).toBe('203.0.113.7')
  })

  it('is not fooled by a forged private address', async () => {
    expect(await clientIp(TUNNEL, '10.0.0.1, 203.0.113.7')).toBe('203.0.113.7')
  })

  it('resolves an IPv6 visitor', async () => {
    expect(await clientIp(TUNNEL, '2001:db8::1')).toBe('2001:db8::1')
  })

  it('ignores the header from a peer outside the private network', async () => {
    expect(await clientIp('198.51.100.9', '1.2.3.4')).toBe('198.51.100.9')
  })
})

describe('login rate limit', () => {
  it('cannot be bypassed by rotating X-Forwarded-For, and stays per visitor', async () => {
    const statuses: number[] = []
    for (let attempt = 1; attempt <= 11; attempt++) {
      statuses.push(await loginStatus(`192.0.2.${attempt}, 203.0.113.50`))
    }

    expect(statuses).toEqual([...Array<number>(10).fill(401), 429])
    expect(await loginStatus('203.0.113.51')).toBe(401)
  })
})

describe('API docs', () => {
  it('serves the UI page and its static assets', async () => {
    const page = await app.inject({ url: '/docs' })
    const css = await app.inject({ url: '/docs/static/swagger-ui.css' })
    const bundle = await app.inject({ url: '/docs/static/swagger-ui-bundle.js' })

    expect(page.statusCode).toBe(200)
    expect(page.headers['content-type']).toContain('text/html')
    expect(css.statusCode).toBe(200)
    expect(css.headers['content-type']).toContain('text/css')
    expect(bundle.statusCode).toBe(200)
  })

  it('lists the API routes in the OpenAPI document', async () => {
    const res = await app.inject({ url: '/docs/json' })

    expect(res.statusCode).toBe(200)
    expect(Object.keys(res.json<{ paths: object }>().paths)).toEqual(
      expect.arrayContaining(['/auth/google', '/me/', '/cards/today', '/generate/today']),
    )
  })

  it('describes request and response fields, not Zod internals', async () => {
    const { paths } = (await app.inject({ url: '/docs/json' })).json()

    expect(paths['/auth/google'].post.requestBody.content['application/json'].schema).toMatchObject(
      {
        type: 'object',
        required: ['idToken'],
        properties: { idToken: { type: 'string', minLength: 10 } },
      },
    )
    expect(paths['/me/'].get.responses['200'].content['application/json'].schema).toMatchObject({
      properties: { email: { type: 'string', format: 'email' } },
    })
    expect(Object.keys(paths).filter((path) => path.startsWith('/me/llm-keys'))).toEqual([])
    expect(paths['/generate/today'].post.parameters).toEqual([
      expect.objectContaining({ in: 'query', name: 'force', schema: { type: 'string' } }),
      expect.objectContaining({ in: 'query', name: 'deckVersion', required: false }),
    ])
  })

  it('documents the fixed native language and UI language as single values in the settings request', async () => {
    const { paths } = (await app.inject({ url: '/docs/json' })).json()

    const schema = paths['/me/settings/'].patch.requestBody.content['application/json'].schema

    expect(schema.properties).toMatchObject({
      nativeLanguageCode: { type: 'string', enum: ['zh-TW'] },
      uiLanguage: { type: 'string', enum: ['ZH_TW'] },
    })
    const settings = paths['/me/settings/']
    for (const properties of [
      schema.properties,
      settings.get.responses['200'].content['application/json'].schema.properties,
      settings.patch.responses['200'].content['application/json'].schema.properties,
    ]) {
      expect(properties).not.toHaveProperty('preferredLlmProvider')
      expect(properties).not.toHaveProperty('preferredLlmModel')
    }
  })

  it('reports the package version, which each release bumps', async () => {
    const { info } = (await app.inject({ url: '/docs/json' })).json<{ info: { version: string } }>()

    expect(info.version).toBe(packageJson.version)
  })

  it('serves the OpenAPI document as YAML too', async () => {
    const res = await app.inject({ url: '/docs/yaml' })

    expect(res.statusCode).toBe(200)
    expect(res.body).toMatch(/^openapi: 3\./)
  })
})

describe('retired key routes', () => {
  it.each(['GET', 'PUT', 'DELETE'] as const)(
    'returns 404 for %s without echoing a key',
    async (method) => {
      const marker = 'change-me-synthetic-retired-key'
      const token = jwt.sign(
        { userId: 'test-user', email: 'test@example.test', type: 'access' },
        'change-me-test-access-secret-0000',
      )
      for (const headers of [{}, { authorization: `Bearer ${token}` }]) {
        const res = await app.inject({
          method,
          url: method === 'GET' ? '/me/llm-keys' : '/me/llm-keys/OPENAI',
          headers,
          ...(method === 'PUT' ? { payload: { apiKey: marker } } : {}),
        })
        expect(res.statusCode).toBe(404)
        expect(res.body).not.toContain(marker)
        expect(res.json().error).toBe('NotFound')
      }
    },
  )
})

describe('API docs authorization', () => {
  type Security = Record<string, string[]>[]
  interface OpenApiDocument {
    security?: Security
    paths: Record<string, Record<string, { security?: Security }>>
  }

  const PUBLIC_OPERATIONS = ['GET /health', 'POST /auth/google', 'POST /auth/refresh']

  async function documentedOperations() {
    const doc = (await app.inject({ url: '/docs/json' })).json<OpenApiDocument>()
    return Object.entries(doc.paths)
      .filter(([path]) => !path.startsWith('/test/'))
      .flatMap(([path, methods]) =>
        Object.entries(methods).map(([method, operation]) => ({
          name: `${method.toUpperCase()} ${path}`,
          security: operation.security ?? doc.security ?? [],
        })),
      )
  }

  it('asks for the bearer token on every operation except the public ones', async () => {
    const operations = await documentedOperations()
    const open = operations.filter((o) => o.security.length === 0).map((o) => o.name)

    expect(open.sort()).toEqual(PUBLIC_OPERATIONS)
    for (const { name, security } of operations.filter((o) => !open.includes(o.name))) {
      expect(security, name).toEqual([{ bearerAuth: [] }])
    }
  })

  it('only marks operations that really reject anonymous calls', async () => {
    const urls = (await documentedOperations())
      .filter((o) => o.security.length > 0 && o.name.startsWith('GET ') && !o.name.includes('{'))
      .map((o) => o.name.slice('GET '.length))

    expect(urls.length).toBeGreaterThan(0)
    for (const url of urls) {
      expect((await app.inject({ url })).statusCode, url).toBe(401)
    }
  })
})

describe('anonymous requests', () => {
  // A caller without a token learns that, and nothing about what the request should look like.
  it('are turned away with 401 before their content is looked at', async () => {
    const doc = (await app.inject({ url: '/docs/json' })).json<{
      paths: Record<string, Record<string, { security?: unknown[] }>>
    }>()
    const protectedOperations = Object.entries(doc.paths)
      .filter(([path]) => !path.startsWith('/test/'))
      .flatMap(([path, methods]) =>
        Object.entries(methods)
          .filter(([, operation]) => operation.security?.length !== 0)
          .map(([method]) => ({ method: method.toUpperCase(), path })),
      )

    expect(protectedOperations.length).toBeGreaterThan(10)
    for (const { method, path } of protectedOperations) {
      const res = await app.inject({
        method: method as 'GET',
        url: `${path.replace(/\{[^}]+\}/g, 'x')}?limit=not-a-number`,
        headers: { origin: 'http://localhost:5173', 'content-type': 'application/json' },
        // Not even valid JSON, so a request that gets as far as parsing is told apart.
        ...(method === 'GET' ? {} : { payload: '{' }),
      })
      expect(res.statusCode, `${method} ${path}`).toBe(401)
      // The page has to be able to read the 401, or it never refreshes its token.
      expect(res.headers['access-control-allow-origin']).toBe('http://localhost:5173')
    }
  })
})

describe('API docs in production', () => {
  it('are not served, while the API itself still is', async () => {
    mode.isProd = true
    const prod = await buildApp()
    try {
      for (const url of ['/docs', '/docs/json', '/docs/yaml', '/docs/static/swagger-ui.css']) {
        expect((await prod.inject({ url })).statusCode, url).toBe(404)
      }
      expect((await prod.inject({ url: '/health' })).statusCode).toBe(200)
    } finally {
      mode.isProd = false
      await prod.close()
    }
  })
})

describe('request validation', () => {
  it('rejects an invalid body with the ValidationError shape', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/google',
      payload: { idToken: 'short' },
    })

    expect(res.statusCode).toBe(400)
    expect(res.json()).toMatchObject({
      error: 'ValidationError',
      message: 'Invalid request payload',
      issues: [expect.objectContaining({ instancePath: '/idToken' })],
    })
  })
})

describe('startup', () => {
  it('uses no deprecated Fastify options', async () => {
    const emitWarning = vi.spyOn(process, 'emitWarning')

    const another = await buildApp()
    await another.close()

    expect(emitWarning.mock.calls.filter((call) => String(call).includes('FSTDEP'))).toEqual([])
    emitWarning.mockRestore()
  })
})

describe('request id', () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

  it('gives each request its own id, the one its log lines carry', async () => {
    const first = await app.inject({ url: '/test/id' })
    const second = await app.inject({ url: '/test/id' })

    expect(first.body).toMatch(UUID)
    expect(first.headers['x-request-id']).toBe(first.body)
    expect(second.body).not.toBe(first.body)
  })

  it('is returned on failures too, and a cross-origin page may read it', async () => {
    const res = await app.inject({
      url: '/no-such-route',
      headers: { origin: 'http://localhost:5173' },
    })

    expect(res.statusCode).toBe(404)
    expect(res.headers['x-request-id']).toMatch(UUID)
    expect(res.headers['access-control-expose-headers']).toContain('x-request-id')
  })

  it('is not taken from the caller', async () => {
    const res = await app.inject({ url: '/test/id', headers: { 'request-id': 'forged' } })

    expect(res.body).toMatch(UUID)
  })
})
