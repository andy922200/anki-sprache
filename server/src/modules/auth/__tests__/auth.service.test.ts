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

const {
  deleteExpiredRefreshTokens,
  hashRefreshToken,
  revokeRefreshToken,
  rotateRefreshToken,
  signRefreshToken,
  upsertUserFromGoogle,
} = await import('../auth.service.js')
const { InvalidRefreshTokenError } = await import('../auth.errors.js')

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
    const row: TokenRow = {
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
      deleteMany: vi.fn(async ({ where }: { where: { expiresAt: { lt: Date } } }) => {
        const gone = rows.filter((r) => r.expiresAt < where.expiresAt.lt)
        for (const row of gone) rows.splice(rows.indexOf(row), 1)
        return { count: gone.length }
      }),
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
  return { rows, prisma, db: prisma as unknown as PrismaClient, add, issue }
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

describe('refresh token failures', () => {
  it.each([
    ['a token that is not one of ours', () => 'not-a-jwt'],
    ['a token the database does not have', () => signRefreshToken(user).token],
  ])('calls %s invalid', async (_label, token) => {
    const { db } = setup()

    await expect(rotateRefreshToken(db, token())).rejects.toBeInstanceOf(InvalidRefreshTokenError)
  })

  it('passes a database failure on as it is', async () => {
    const { db, prisma, issue } = setup()
    const token = issue()
    const outage = new Error('connection terminated')
    prisma.refreshToken.findUnique.mockRejectedValue(outage)

    await expect(rotateRefreshToken(db, token)).rejects.toBe(outage)
  })
})

describe('deleteExpiredRefreshTokens', () => {
  it('removes expired tokens, revoked or not, and keeps the rest', async () => {
    const { rows, db, add } = setup()
    const now = new Date('2026-12-09T00:00:00Z')
    const past = new Date('2026-12-08T23:59:59Z')
    const later = new Date('2026-12-09T00:00:01Z')
    add('expired', past)
    Object.assign(add('expired-and-revoked', past), { revokedAt: past })
    const live = add('live', later)
    const revoked = Object.assign(add('revoked', later), { revokedAt: past })

    await expect(deleteExpiredRefreshTokens(db, now)).resolves.toBe(2)

    expect(rows.map((r) => r.id)).toEqual([live.id, revoked.id])
  })
})

describe('revokeRefreshToken', () => {
  const dbWith = (updateMany: () => Promise<{ count: number }>) =>
    ({ refreshToken: { updateMany: vi.fn(updateMany) } }) as unknown as PrismaClient

  it('is fine with a token that is already gone', async () => {
    await expect(
      revokeRefreshToken(
        dbWith(async () => ({ count: 0 })),
        't',
      ),
    ).resolves.toBe(undefined)
  })

  it('fails when the database does, rather than reporting the token revoked', async () => {
    const db = dbWith(async () => {
      throw new Error('connection terminated')
    })

    await expect(revokeRefreshToken(db, 't')).rejects.toThrow('connection terminated')
  })
})

describe('upsertUserFromGoogle timezone', () => {
  const profile = { sub: 'g1', email: 'a@example.com', name: 'Andy' }

  function setupUpsert(existingAccount: { user: object } | null = null) {
    const tx = {
      user: { upsert: vi.fn(async () => ({ id: 'u1', email: profile.email })) },
      oAuthAccount: { create: vi.fn(async () => ({})) },
      userSettings: { upsert: vi.fn(async () => ({})) },
    }
    const prisma = {
      oAuthAccount: { findUnique: vi.fn(async () => existingAccount) },
      $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
    }
    return { tx, prisma: prisma as unknown as PrismaClient }
  }

  const createdWith = (tx: ReturnType<typeof setupUpsert>['tx']) =>
    (tx.user.upsert.mock.calls[0] as unknown as [{ create: object; update: object }])[0]

  it('creates a new user in the browser timezone', async () => {
    const { tx, prisma } = setupUpsert()

    await upsertUserFromGoogle(prisma, profile, 'Asia/Taipei')

    expect(createdWith(tx).create).toMatchObject({ timezone: 'Asia/Taipei' })
  })

  it.each([
    ['none was sent', undefined],
    ['an empty string', ''],
    ['a fixed offset', 'UTC+8'],
    ['an Etc/GMT zone', 'Etc/GMT-8'],
    ['an unknown zone', 'Asia/Nowhere'],
  ])('leaves the default when %s', async (_label, timezone) => {
    const { tx, prisma } = setupUpsert()

    await upsertUserFromGoogle(prisma, profile, timezone)

    expect(createdWith(tx).create).not.toHaveProperty('timezone')
  })

  it('does not overwrite the timezone of a user who signs in again', async () => {
    const existing = { id: 'u1', email: profile.email, timezone: 'Europe/Berlin' }
    const { tx, prisma } = setupUpsert({ user: existing })

    const user = await upsertUserFromGoogle(prisma, profile, 'Asia/Taipei')

    expect(user).toBe(existing)
    expect(tx.user.upsert).not.toHaveBeenCalled()
  })

  it('does not overwrite the timezone of an existing email linking a new Google account', async () => {
    const { tx, prisma } = setupUpsert()

    await upsertUserFromGoogle(prisma, profile, 'Asia/Taipei')

    expect(createdWith(tx).update).not.toHaveProperty('timezone')
  })
})

describe('upsertUserFromGoogle default settings', () => {
  const profile = { sub: 'g1', email: 'a@example.com', name: 'Andy' }

  function setupUpsert(existingAccount: { user: object } | null = null) {
    const tx = {
      user: { upsert: vi.fn(async () => ({ id: 'u1', email: profile.email })) },
      oAuthAccount: { create: vi.fn(async () => ({})) },
      userSettings: { upsert: vi.fn(async () => ({})) },
    }
    const prisma = {
      oAuthAccount: { findUnique: vi.fn(async () => existingAccount) },
      $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
    }
    return { tx, prisma: prisma as unknown as PrismaClient }
  }

  const settingsUpsert = (tx: ReturnType<typeof setupUpsert>['tx']) =>
    (
      tx.userSettings.upsert.mock.calls[0] as unknown as [
        { create: Record<string, unknown>; update: object },
      ]
    )[0]

  it('creates a new account with a Traditional Chinese native language and UI', async () => {
    const { tx, prisma } = setupUpsert()

    await upsertUserFromGoogle(prisma, profile)

    expect(settingsUpsert(tx).create).toMatchObject({
      nativeLanguageCode: 'zh-TW',
      uiLanguage: 'ZH_TW',
    })
  })

  it('never starts a new account learning its own native language', async () => {
    const { tx, prisma } = setupUpsert()

    await upsertUserFromGoogle(prisma, profile)

    const { create } = settingsUpsert(tx)
    expect(create.targetLanguageCode).not.toBe(create.nativeLanguageCode)
  })

  it('does not overwrite the settings of an existing email linking a new Google account', async () => {
    const { tx, prisma } = setupUpsert()

    await upsertUserFromGoogle(prisma, profile)

    expect(settingsUpsert(tx).update).toEqual({})
  })

  it('does not touch the settings of a user who signs in again', async () => {
    const { tx, prisma } = setupUpsert({ user: { id: 'u1', email: profile.email } })

    await upsertUserFromGoogle(prisma, profile)

    expect(tx.userSettings.upsert).not.toHaveBeenCalled()
  })
})
