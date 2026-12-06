/** The few Redis commands a quota needs; an ioredis client satisfies it. */
export interface QuotaStore {
  set(key: string, value: number, expiry: 'EX', seconds: number, mode: 'NX'): Promise<unknown>
  incr(key: string): Promise<number>
  ttl(key: string): Promise<number>
}

export interface QuotaLimit {
  max: number
  windowSeconds: number
}

export type QuotaResult = { allowed: true } | { allowed: false; retryAfterSeconds: number }

/**
 * Uses one unit of a fixed-window quota. Unlike the route-wide rate limit, which counts every
 * request on arrival, a caller spends this only once it is committed to the costly step, so a
 * request that is refused earlier (a missing key, a deck that already exists) costs nothing.
 */
export async function spendQuota(
  redis: QuotaStore,
  key: string,
  limit: QuotaLimit,
): Promise<QuotaResult> {
  // Creating the counter together with its expiry means a crash between the two commands
  // can never leave a counter that never resets.
  await redis.set(key, 0, 'EX', limit.windowSeconds, 'NX')
  const used = await redis.incr(key)
  if (used <= limit.max) return { allowed: true }
  return { allowed: false, retryAfterSeconds: Math.max(1, await redis.ttl(key)) }
}
