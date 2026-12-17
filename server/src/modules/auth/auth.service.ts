import { createHash, randomBytes } from 'node:crypto'
import { OAuth2Client } from 'google-auth-library'
import jwt from 'jsonwebtoken'
import { env } from '@/config/env.config.js'
import type { PrismaClient, User } from '@/generated/prisma/client.js'
import { isValidTimezone } from '@/shared/time/timezone.js'
import { InvalidRefreshTokenError } from './auth.errors.js'

const googleClient = new OAuth2Client(env.GOOGLE_CLIENT_ID)

export interface VerifiedGoogleProfile {
  sub: string
  email: string
  name: string
  picture?: string
}

export async function verifyGoogleIdToken(idToken: string): Promise<VerifiedGoogleProfile> {
  const ticket = await googleClient.verifyIdToken({
    idToken,
    audience: env.GOOGLE_CLIENT_ID,
  })
  const payload = ticket.getPayload()
  if (!payload?.sub || !payload.email) {
    throw new Error('Invalid Google ID token payload')
  }
  if (!payload.email_verified) {
    throw new Error('Google email is not verified')
  }
  return {
    sub: payload.sub,
    email: payload.email,
    name: payload.name ?? payload.email.split('@')[0]!,
    picture: payload.picture,
  }
}

export async function upsertUserFromGoogle(
  prisma: PrismaClient,
  profile: VerifiedGoogleProfile,
  timezone?: string,
): Promise<User> {
  const existing = await prisma.oAuthAccount.findUnique({
    where: { provider_providerAccountId: { provider: 'GOOGLE', providerAccountId: profile.sub } },
    include: { user: true },
  })
  if (existing) return existing.user

  // First-time login: create user + OAuthAccount + default settings in a transaction
  const user = await prisma.$transaction(async (tx) => {
    const u = await tx.user.upsert({
      where: { email: profile.email },
      update: { displayName: profile.name, avatarUrl: profile.picture ?? null },
      create: {
        email: profile.email,
        displayName: profile.name,
        avatarUrl: profile.picture ?? null,
        // Only a new user takes the browser's zone; an existing one keeps what they chose.
        ...(timezone && isValidTimezone(timezone) ? { timezone } : {}),
      },
    })
    await tx.oAuthAccount.create({
      data: { userId: u.id, provider: 'GOOGLE', providerAccountId: profile.sub },
    })
    await tx.userSettings.upsert({
      where: { userId: u.id },
      update: {},
      create: {
        userId: u.id,
        targetLanguageCode: 'de-DE',
        nativeLanguageCode: 'zh-TW',
        uiLanguage: 'ZH_TW',
        cefrLevel: 'A1',
      },
    })
    return u
  })
  return user
}

export function signAccessToken(user: Pick<User, 'id' | 'email'>): string {
  return jwt.sign({ userId: user.id, email: user.email, type: 'access' }, env.JWT_ACCESS_SECRET, {
    expiresIn: env.ACCESS_TOKEN_TTL as jwt.SignOptions['expiresIn'],
  })
}

export function signRefreshToken(user: Pick<User, 'id' | 'email'>): {
  token: string
  expiresAt: Date
} {
  const rawId = randomBytes(32).toString('hex')
  const token = jwt.sign(
    { userId: user.id, email: user.email, type: 'refresh', jti: rawId },
    env.JWT_REFRESH_SECRET,
    { expiresIn: env.REFRESH_TOKEN_TTL as jwt.SignOptions['expiresIn'] },
  )
  const expiresAt = decodeExpiry(token) ?? new Date(Date.now() + 30 * 24 * 3600 * 1000)
  return { token, expiresAt }
}

export function hashRefreshToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function decodeExpiry(token: string): Date | null {
  const decoded = jwt.decode(token)
  if (!decoded || typeof decoded !== 'object' || !decoded.exp) return null
  return new Date(decoded.exp * 1000)
}

export function verifyRefreshToken(token: string): { userId: string; email: string } {
  let payload: { userId: string; email: string; type: string }
  try {
    payload = jwt.verify(token, env.JWT_REFRESH_SECRET) as typeof payload
  } catch (cause) {
    throw new InvalidRefreshTokenError('Refresh token failed verification', { cause })
  }
  if (payload.type !== 'refresh') throw new InvalidRefreshTokenError('Wrong token type')
  return { userId: payload.userId, email: payload.email }
}

export async function issueTokenPairAndStore(
  prisma: PrismaClient,
  user: User,
  userAgent?: string,
  ip?: string,
): Promise<{ accessToken: string; refreshToken: string; refreshExpiresAt: Date }> {
  const accessToken = signAccessToken(user)
  const { token: refreshToken, expiresAt } = signRefreshToken(user)
  await prisma.refreshToken.create({
    data: {
      userId: user.id,
      tokenHash: hashRefreshToken(refreshToken),
      expiresAt,
      userAgent: userAgent ?? null,
      ip: ip ?? null,
    },
  })
  return { accessToken, refreshToken, refreshExpiresAt: expiresAt }
}

export async function rotateRefreshToken(
  prisma: PrismaClient,
  oldToken: string,
  userAgent?: string,
  ip?: string,
): Promise<{ accessToken: string; refreshToken: string; refreshExpiresAt: Date; user: User }> {
  const payload = verifyRefreshToken(oldToken)
  const oldHash = hashRefreshToken(oldToken)

  const stored = await prisma.refreshToken.findUnique({ where: { tokenHash: oldHash } })
  if (!stored || stored.revokedAt || stored.expiresAt < new Date()) {
    throw new InvalidRefreshTokenError('Refresh token is invalid or revoked')
  }
  if (stored.userId !== payload.userId) {
    throw new InvalidRefreshTokenError('Refresh token user mismatch')
  }

  const user = await prisma.user.findUnique({ where: { id: payload.userId } })
  if (!user) throw new InvalidRefreshTokenError('User not found')

  const issued = await prisma.$transaction(async (tx) => {
    // Claim the token in the write itself: a concurrent request that read it as live loses here.
    const claimed = await tx.refreshToken.updateMany({
      where: { id: stored.id, revokedAt: null },
      data: { revokedAt: new Date() },
    })
    if (claimed.count === 0)
      throw new InvalidRefreshTokenError('Refresh token is invalid or revoked')
    const pair = await issueTokenPairAndStoreTx(tx, user, userAgent, ip)
    return pair
  })

  return { ...issued, user }
}

type Tx = Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]

async function issueTokenPairAndStoreTx(
  tx: Tx,
  user: User,
  userAgent?: string,
  ip?: string,
): Promise<{ accessToken: string; refreshToken: string; refreshExpiresAt: Date }> {
  const accessToken = signAccessToken(user)
  const { token: refreshToken, expiresAt } = signRefreshToken(user)
  await tx.refreshToken.create({
    data: {
      userId: user.id,
      tokenHash: hashRefreshToken(refreshToken),
      expiresAt,
      userAgent: userAgent ?? null,
      ip: ip ?? null,
    },
  })
  return { accessToken, refreshToken, refreshExpiresAt: expiresAt }
}

/**
 * Every login and refresh adds a row; once past `expiresAt` a token is refused on its signature
 * alone, so the row is of no further use.
 */
export async function deleteExpiredRefreshTokens(prisma: PrismaClient, now: Date): Promise<number> {
  const { count } = await prisma.refreshToken.deleteMany({ where: { expiresAt: { lt: now } } })
  return count
}

export async function revokeRefreshToken(prisma: PrismaClient, token: string): Promise<void> {
  const hash = hashRefreshToken(token)
  // updateMany: a token that is already gone is fine, a failing database is not.
  await prisma.refreshToken.updateMany({
    where: { tokenHash: hash, revokedAt: null },
    data: { revokedAt: new Date() },
  })
}
