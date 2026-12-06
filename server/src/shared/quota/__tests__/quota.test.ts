import { describe, expect, it, vi } from 'vitest'
import { spendQuota } from '../quota.js'

// A Redis stand-in holding one counter with an expiry, enough for SET NX / INCR / TTL.
function fakeRedis(ttlSeconds = 3600) {
  const counters = new Map<string, number>()
  return {
    counters,
    set: vi.fn(async (key: string, value: number, _ex: 'EX', _seconds: number, _nx: 'NX') => {
      if (counters.has(key)) return null
      counters.set(key, value)
      return 'OK'
    }),
    incr: vi.fn(async (key: string) => {
      const next = (counters.get(key) ?? 0) + 1
      counters.set(key, next)
      return next
    }),
    ttl: vi.fn(async () => ttlSeconds),
  }
}

const LIMIT = { max: 3, windowSeconds: 3600 }

describe('spendQuota', () => {
  it('lets requests through until the limit is used up', async () => {
    const redis = fakeRedis()

    const results = []
    for (let i = 0; i < 4; i++) results.push(await spendQuota(redis, 'q:u1', LIMIT))

    expect(results.map((r) => r.allowed)).toEqual([true, true, true, false])
  })

  it('says how long until the window resets when refusing', async () => {
    const redis = fakeRedis(1500)
    for (let i = 0; i < 3; i++) await spendQuota(redis, 'q:u1', LIMIT)

    expect(await spendQuota(redis, 'q:u1', LIMIT)).toEqual({
      allowed: false,
      retryAfterSeconds: 1500,
    })
  })

  it('starts the window when the counter is created, never leaving it without an expiry', async () => {
    const redis = fakeRedis()

    await spendQuota(redis, 'q:u1', LIMIT)

    expect(redis.set).toHaveBeenCalledWith('q:u1', 0, 'EX', 3600, 'NX')
  })

  it('keeps separate counters per key', async () => {
    const redis = fakeRedis()
    for (let i = 0; i < 3; i++) await spendQuota(redis, 'q:u1', LIMIT)

    expect((await spendQuota(redis, 'q:u2', LIMIT)).allowed).toBe(true)
  })

  it('never reports a retry time below one second', async () => {
    const redis = fakeRedis(0)
    for (let i = 0; i < 3; i++) await spendQuota(redis, 'q:u1', LIMIT)

    expect(await spendQuota(redis, 'q:u1', LIMIT)).toMatchObject({ retryAfterSeconds: 1 })
  })
})
