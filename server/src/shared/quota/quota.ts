import { randomUUID } from 'node:crypto'

export interface QuotaStore {
  eval(script: string, keys: number, ...args: (string | number)[]): Promise<unknown>
}

export interface QuotaLimit {
  max: number
  windowSeconds: number
}

export type QuotaResult =
  | { allowed: true; expiresAt: number; reservationId: string }
  | { allowed: false; retryAfterSeconds: number }

const SPEND = `
local used = redis.call('GET', KEYS[1])
if not used then
  redis.call('SET', KEYS[1], 1, 'EX', ARGV[2])
else
  if redis.call('PTTL', KEYS[1]) < 0 then
    redis.call('EXPIRE', KEYS[1], ARGV[2])
  end
  local count = tonumber(used)
  if count >= tonumber(ARGV[1]) then
    return -math.max(1, redis.call('TTL', KEYS[1]))
  end
  if count < 0 then redis.call('SET', KEYS[1], 1, 'KEEPTTL')
  else redis.call('INCR', KEYS[1]) end
end
return redis.call('PEXPIRETIME', KEYS[1])
`

const REFUND = `
if redis.call('PEXPIRETIME', KEYS[1]) ~= tonumber(ARGV[1]) then return 0 end
local count = tonumber(redis.call('GET', KEYS[1]) or '0')
if count <= 0 then return 0 end
if not redis.call('SET', KEYS[2], '1', 'PXAT', ARGV[1], 'NX') then return 0 end
return redis.call('DECR', KEYS[1])
`

export async function spendQuota(
  redis: QuotaStore,
  key: string,
  limit: QuotaLimit,
): Promise<QuotaResult> {
  const result = await redis.eval(SPEND, 1, key, limit.max, limit.windowSeconds)
  if (typeof result !== 'number' || result === 0) throw new Error('QUOTA_UNAVAILABLE')
  return result > 0
    ? { allowed: true, expiresAt: result, reservationId: randomUUID() }
    : { allowed: false, retryAfterSeconds: -result }
}

export async function refundQuota(
  redis: QuotaStore,
  key: string,
  reservation: { expiresAt: number; reservationId: string },
): Promise<void> {
  await redis.eval(
    REFUND,
    2,
    key,
    `${key}:refund:${reservation.reservationId}`,
    reservation.expiresAt,
  )
}
