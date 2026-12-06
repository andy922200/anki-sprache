import type { Redis } from 'ioredis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { acquireLock, EXTEND_SCRIPT, RELEASE_SCRIPT } from '../redisLock.js'

/** The few commands the lock uses, with Redis's expiry and compare-then-act scripts. */
function fakeRedis() {
  const store = new Map<string, { value: string; expiresAt: number }>()
  const live = (key: string) => {
    const entry = store.get(key)
    if (entry && entry.expiresAt <= Date.now()) store.delete(key)
    return store.get(key)
  }
  const redis = {
    set: vi.fn(async (key: string, value: string, _ex: 'EX', ttl: number, _nx: 'NX') => {
      if (live(key)) return null
      store.set(key, { value, expiresAt: Date.now() + ttl * 1000 })
      return 'OK'
    }),
    eval: vi.fn(async (script: string, _n: number, key: string, token: string, ttl?: number) => {
      const entry = live(key)
      if (!entry || entry.value !== token) return 0
      if (script === RELEASE_SCRIPT) return store.delete(key) ? 1 : 0
      if (script === EXTEND_SCRIPT) {
        entry.expiresAt = Date.now() + Number(ttl) * 1000
        return 1
      }
      throw new Error('unexpected script')
    }),
  }
  return { redis, store, client: redis as unknown as Redis }
}

const TTL = 60

describe('acquireLock', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('lets only one holder in at a time', async () => {
    const { client } = fakeRedis()

    const first = await acquireLock(client, 'k', TTL)
    const second = await acquireLock(client, 'k', TTL)

    expect(first).not.toBeNull()
    expect(second).toBeNull()
  })

  it('can be taken again once released', async () => {
    const { client } = fakeRedis()

    await (await acquireLock(client, 'k', TTL))!.release()

    expect(await acquireLock(client, 'k', TTL)).not.toBeNull()
  })

  it('stays held far past its TTL while the work is still running', async () => {
    const { client } = fakeRedis()
    const lock = await acquireLock(client, 'k', TTL)

    // Five minutes: about what two LLM requests of three tries each can take.
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000)

    expect(await acquireLock(client, 'k', TTL)).toBeNull()
    await lock!.release()
    expect(await acquireLock(client, 'k', TTL)).not.toBeNull()
  })

  it('frees itself within one TTL when the holder dies without releasing', async () => {
    const { redis, client } = fakeRedis()
    await acquireLock(client, 'k', TTL)
    // A dead process stops beating: the same state as the lock having been left behind.
    redis.eval.mockRejectedValue(new Error('connection lost'))

    await vi.advanceTimersByTimeAsync(TTL * 1000 + 1)

    expect(await acquireLock(client, 'k', TTL)).not.toBeNull()
  })

  it('never deletes a lock that expired and now belongs to someone else', async () => {
    const { store, client } = fakeRedis()
    const stale = await acquireLock(client, 'k', TTL)
    store.delete('k')
    const current = await acquireLock(client, 'k', TTL)
    const currentToken = store.get('k')?.value

    await stale!.release()

    expect(store.get('k')?.value).toBe(currentToken)
    expect(await acquireLock(client, 'k', TTL)).toBeNull()
    await current!.release()
  })

  it('does not extend a lock that now belongs to someone else, and stops trying', async () => {
    const { redis, store, client } = fakeRedis()
    await acquireLock(client, 'k', TTL)
    const theirs = { value: 'other-holder', expiresAt: Date.now() + 10 * 60 * 1000 }
    store.set('k', theirs)

    await vi.advanceTimersByTimeAsync(TTL * 1000)

    expect(store.get('k')).toEqual(theirs)
    const beatsAfterLoss = redis.eval.mock.calls.length
    await vi.advanceTimersByTimeAsync(TTL * 1000)
    expect(redis.eval.mock.calls.length).toBe(beatsAfterLoss)
  })

  it('stops renewing once released', async () => {
    const { redis, client } = fakeRedis()
    const lock = await acquireLock(client, 'k', TTL)
    await lock!.release()
    const calls = redis.eval.mock.calls.length

    await vi.advanceTimersByTimeAsync(TTL * 1000)

    expect(redis.eval.mock.calls.length).toBe(calls)
  })

  it('does not turn a failed release into an error for the caller', async () => {
    const { redis, client } = fakeRedis()
    const lock = await acquireLock(client, 'k', TTL)
    redis.eval.mockRejectedValue(new Error('connection lost'))

    await expect(lock!.release()).resolves.toBeUndefined()
  })

  it('releases with the token it took the lock with', async () => {
    const { redis, client } = fakeRedis()
    const lock = await acquireLock(client, 'k', TTL)
    const token = redis.set.mock.calls[0]?.[1]

    await lock!.release()

    expect(redis.set).toHaveBeenCalledWith('k', token, 'EX', TTL, 'NX')
    expect(redis.eval).toHaveBeenCalledWith(RELEASE_SCRIPT, 1, 'k', token)
  })
})
