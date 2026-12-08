import cookie from '@fastify/cookie'
import sensible from '@fastify/sensible'
import swagger from '@fastify/swagger'
import Fastify from 'fastify'
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/config/env.config.js', () => ({
  isDev: true,
  isProd: false,
  env: { COOKIE_DOMAIN: 'localhost', COOKIE_SECURE: false, COOKIE_SAMESITE: 'lax' },
}))

const user = {
  id: 'u1',
  email: 'a@example.com',
  displayName: 'Andy',
  avatarUrl: null,
  timezone: 'Asia/Taipei',
}

const service = vi.hoisted(() => ({
  verifyGoogleIdToken: vi.fn(),
  upsertUserFromGoogle: vi.fn(),
  issueTokenPairAndStore: vi.fn(),
  rotateRefreshToken: vi.fn(),
  revokeRefreshToken: vi.fn(),
}))
vi.mock('../auth.service.js', () => service)

const { authRoutes } = await import('../auth.routes.js')
const { InvalidRefreshTokenError } = await import('../auth.errors.js')
const { default: errorHandlerPlugin } = await import('@/shared/plugins/errorHandler.js')

async function setup(logLines: string[] = []) {
  service.verifyGoogleIdToken.mockResolvedValue({ sub: 'g1', email: user.email, name: 'Andy' })
  service.upsertUserFromGoogle.mockResolvedValue(user)
  service.issueTokenPairAndStore.mockResolvedValue({
    accessToken: 'access',
    refreshToken: 'refresh',
    refreshExpiresAt: new Date('2030-01-01'),
  })

  const app = Fastify({ logger: { stream: { write: (line: string) => logLines.push(line) } } })
  app.setValidatorCompiler(validatorCompiler)
  app.setSerializerCompiler(serializerCompiler)
  await app.register(errorHandlerPlugin)
  await app.register(sensible)
  await app.register(cookie)
  await app.register(swagger, { openapi: { info: { title: 'test', version: '0' } } })
  app.decorate('prisma', {} as never)
  app.decorate('authenticate', async () => {})
  await app.register(authRoutes, { prefix: '/auth' })
  await app.ready()
  return app
}

const login = (app: Awaited<ReturnType<typeof setup>>, payload: object) =>
  app.inject({ method: 'POST', url: '/auth/google', payload })

describe('POST /auth/google timezone', () => {
  it('passes the browser timezone on to the user creation', async () => {
    service.upsertUserFromGoogle.mockClear()
    const app = await setup()

    const res = await login(app, { idToken: 'x'.repeat(20), timezone: 'Asia/Taipei' })

    expect(res.statusCode).toBe(200)
    expect(res.json().user.timezone).toBe('Asia/Taipei')
    expect(service.upsertUserFromGoogle).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ sub: 'g1' }),
      'Asia/Taipei',
    )
  })

  it('still signs in when no timezone is sent', async () => {
    service.upsertUserFromGoogle.mockClear()
    const app = await setup()

    const res = await login(app, { idToken: 'x'.repeat(20) })

    expect(res.statusCode).toBe(200)
    expect(service.upsertUserFromGoogle).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      undefined,
    )
  })

  it('does not turn an unusable timezone into a failed login', async () => {
    service.upsertUserFromGoogle.mockClear()
    const app = await setup()

    const res = await login(app, { idToken: 'x'.repeat(20), timezone: 'UTC+8' })

    expect(res.statusCode).toBe(200)
  })

  it('rejects an over-long timezone as a malformed request', async () => {
    const app = await setup()

    const res = await login(app, { idToken: 'x'.repeat(20), timezone: 'A'.repeat(51) })

    expect(res.statusCode).toBe(400)
  })
})

describe('POST /auth/google failures', () => {
  // google-auth-library puts the token, or its claims, into the message after a colon.
  it('records why a sign-in was refused without writing the token to the log', async () => {
    const lines: string[] = []
    const app = await setup(lines)
    service.verifyGoogleIdToken.mockRejectedValue(
      new Error('Invalid token signature: eyJhbGciOi.secret-claims.signature'),
    )

    const res = await login(app, { idToken: 'x'.repeat(20) })

    expect(res.statusCode).toBe(401)
    expect(lines.join('')).toContain('Invalid token signature')
    expect(lines.join('')).not.toContain('secret-claims')
  })
})

const refresh = (app: Awaited<ReturnType<typeof setup>>) =>
  app.inject({ method: 'POST', url: '/auth/refresh', cookies: { refresh_token: 'old' } })

describe('POST /auth/refresh failures', () => {
  it('answers 401 for a token that is no longer good', async () => {
    const app = await setup()
    service.rotateRefreshToken.mockRejectedValue(new InvalidRefreshTokenError('revoked'))

    expect((await refresh(app)).statusCode).toBe(401)
  })

  it('does not blame the token when the database fails, and logs it', async () => {
    const lines: string[] = []
    const app = await setup(lines)
    service.rotateRefreshToken.mockRejectedValue(new Error('connection terminated'))

    const res = await refresh(app)

    expect(res.statusCode).toBe(500)
    expect(lines.join('')).toContain('connection terminated')
  })
})

describe('POST /auth/logout failures', () => {
  // The page signs out whatever the answer: a cookie left behind would sign it back in.
  it('still clears the cookie, but does not claim success', async () => {
    const app = await setup()
    service.revokeRefreshToken.mockRejectedValue(new Error('connection terminated'))

    const res = await app.inject({
      method: 'POST',
      url: '/auth/logout',
      cookies: { refresh_token: 'old' },
    })

    expect(res.statusCode).toBe(500)
    expect(res.cookies).toEqual([expect.objectContaining({ name: 'refresh_token', value: '' })])
  })
})
