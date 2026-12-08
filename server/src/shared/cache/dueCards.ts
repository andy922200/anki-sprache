import type { Redis } from 'ioredis'

// No TTL: a counter that restarted could reach a number whose entries are still alive.
const versionKey = (userId: string) => `cards:due-version:${userId}`

/**
 * Key for one cached `/cards/due` answer. Get it before querying the database: an answer read
 * while a write was landing is then stored under the old version, which nothing reads again.
 */
export async function dueCardsCacheKey(
  redis: Redis,
  userId: string,
  variant: string,
): Promise<string> {
  const version = (await redis.get(versionKey(userId))) ?? '0'
  return `cards:due:${userId}:${version}:${variant}`
}

/** Retires every cached `/cards/due` answer of a user; the old entries expire on their own. */
export async function invalidateDueCards(redis: Redis, userId: string): Promise<void> {
  await redis.incr(versionKey(userId))
}
