import { randomUUID } from 'node:crypto'
import type { Redis } from 'ioredis'

// Both scripts act only while the key still holds our token, so a lock that expired and was
// taken by someone else is never extended or deleted by its former owner.
export const RELEASE_SCRIPT =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end"
export const EXTEND_SCRIPT =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('expire', KEYS[1], ARGV[2]) else return 0 end"

export interface RedisLock {
  release: () => Promise<void>
}

/**
 * `SET NX` lock that stays held as long as the work runs. The TTL is short and renewed every
 * third of it, so a crashed process frees the lock within one TTL while a slow one (an LLM
 * call can take minutes) keeps it. Returns null when someone else holds it.
 */
export async function acquireLock(
  redis: Redis,
  key: string,
  ttlSeconds: number,
): Promise<RedisLock | null> {
  const token = randomUUID()
  if (!(await redis.set(key, token, 'EX', ttlSeconds, 'NX'))) return null

  const heartbeat = setInterval(
    () => {
      redis
        .eval(EXTEND_SCRIPT, 1, key, token, ttlSeconds)
        // 0: the lock is no longer ours, so there is nothing left to keep alive.
        .then((extended) => {
          if (extended !== 1) clearInterval(heartbeat)
        })
        // A missed beat is covered by the rest of the TTL; the next one tries again.
        .catch(() => {})
    },
    (ttlSeconds * 1000) / 3,
  )
  // The lock must not keep a process that is shutting down alive.
  heartbeat.unref()

  return {
    async release() {
      clearInterval(heartbeat)
      // A failed release must not turn finished work into a failure; the TTL expires the lock.
      await redis.eval(RELEASE_SCRIPT, 1, key, token).catch(() => {})
    },
  }
}
