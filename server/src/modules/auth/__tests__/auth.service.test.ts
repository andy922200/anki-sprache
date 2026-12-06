import { describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from '@/generated/prisma/client.js'

vi.mock('@/config/env.config.js', () => ({
  isDev: false,
  isProd: false,
  env: {
    GOOGLE_CLIENT_ID: 'test-client',
    JWT_ACCESS_SECRET: 'a'.repeat(32),
    JWT_REFRESH_SECRET: 'b'.repeat(32),
    ACCESS_TOKEN_TTL: '15m',
    REFRESH_TOKEN_TTL: '30d',
  },
}))

const { hashRefreshToken, rotateRefreshToken, signRefreshToken } = await import(
  '../auth.service.js'
)

interface TokenRow {
  id: string
  userId: string
  tokenHash: string
  expiresAt: Date
  revokedAt: Date | null
}

const user = { id: 'u1', email: 'a@example.com' }

/** A token table that honours `where` the way Postgres would, so lost updates show up. */
function setup() {
  const rows: TokenRow[] = []
  let nextId = 1
  const add = (token: string, expiresAt: Date) => {
    const row = {
      id: `t${nextId++}`,
      userId: user.id,
      tokenHash: hashRefreshToken(token),
      expiresAt,
      revokedAt: null,
    }
    rows.push(row)
    return row
  }

  const prisma = {
    refreshToken: {
      findUnique: vi.fn(async ({ where }: { where: { tokenHash: string } }) => {
        const row = rows.find((r) => r.tokenHash === where.tokenHash)
        return row ? { ...row } : null
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: object }) => {
        const row = rows.find((r) => r.id === where.id)!
        Object.assign(row, data)
        return { ...row }
      }),
      updateMany: vi.fn(
        async ({ where, data }: { where: { id: string; revokedAt?: null }; data: object }) => {
          const hit = rows.filter(
            (r) => r.id === where.id && (where.revokedAt === undefined || r.revokedAt === null),
          )
          for (const row of hit) Object.assign(row, data)
          return { count: hit.length }
        },
      ),
      create: vi.fn(async ({ data }: { data: Omit<TokenRow, 'id' | 'revokedAt'> }) => {
        const row = { id: `t${nextId++}`, revokedAt: null, ...data }
        rows.push(row)
        return { ...row }
      }),
    },
    user: { findUnique: vi.fn(async () => ({ ...user, displayName: 'Andy' })) },
    $transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(prisma)),
  }

  const issue = () => {
    const { token, expiresAt } = signRefreshToken(user)
    add(token, expiresAt)
    return token
  }
  return { rows, prisma, db: prisma as unknown as PrismaClient, issue }
}

describe('rotateRefreshToken', () => {
  it('swaps a live token for a new one and revokes the old', async () => {
    const { rows, db, issue } = setup()
    const token = issue()

    const rotated = await rotateRefreshToken(db, token)

    expect(rotated.refreshToken).not.toBe(token)
    expect(rows.find((r) => r.tokenHash === hashRefreshToken(token))?.revokedAt).not.toBeNull()
    expect(rows.filter((r) => r.revokedAt === null)).toHaveLength(1)
  })

  it('rejects a token that was already rotated', async () => {
    const { db, issue } = setup()
    const token = issue()
    await rotateRefreshToken(db, token)

    await expect(rotateRefreshToken(db, token)).rejects.toThrow('invalid or revoked')
  })

  it('lets only one of two simultaneous requests with the same token succeed', async () => {
    const { rows, db, issue } = setup()
    const token = issue()

    const results = await Promise.allSettled([
      rotateRefreshToken(db, token),
      rotateRefreshToken(db, token),
    ])

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(rows.filter((r) => r.revokedAt === null)).toHaveLength(1)
  })
})
