import { describe, expect, it, vi } from 'vitest'
import { refundQuota, spendQuota } from '../quota.js'

const LIMIT = { max: 3, windowSeconds: 3600 }

describe('spendQuota', () => {
  it('returns the actual Redis window identity when a slot is taken', async () => {
    const redis = { eval: vi.fn(async () => 1893456000000) }
    await expect(spendQuota(redis, 'quota:test:user', LIMIT)).resolves.toEqual({
      allowed: true,
      expiresAt: 1893456000000,
      reservationId: expect.any(String),
    })
    expect(redis.eval).toHaveBeenCalledWith(expect.any(String), 1, 'quota:test:user', 3, 3600)
  })

  it('reports the retry time without making an additional Redis call', async () => {
    const redis = { eval: vi.fn(async () => -1500) }
    await expect(spendQuota(redis, 'quota:test:user', LIMIT)).resolves.toEqual({
      allowed: false,
      retryAfterSeconds: 1500,
    })
    expect(redis.eval).toHaveBeenCalledTimes(1)
  })

  it('passes the original window identity when rolling back an unused reservation', async () => {
    const redis = { eval: vi.fn(async () => 0) }
    await refundQuota(redis, 'quota:test:user', {
      expiresAt: 1893456000000,
      reservationId: 'fixture',
    })
    expect(redis.eval).toHaveBeenCalledWith(
      expect.any(String),
      2,
      'quota:test:user',
      'quota:test:user:refund:fixture',
      1893456000000,
    )
  })
})
