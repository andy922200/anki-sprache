import { Queue } from 'bullmq'
import { Redis } from 'ioredis'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { refundQuota, spendQuota } from '@/shared/quota/quota.js'

vi.mock('@/config/env.config.js', () => ({ env: {} as { REDIS_URL?: string } }))
const { env } = await import('@/config/env.config.js')
const { authorizeManagedAttempt, closeManagedRequestLimit } = await import(
  '@/shared/llm/managed-request-limit.js'
)
const redisUrl = process.env.PHASE2_REDIS_TEST_URL
if (redisUrl && new URL(redisUrl).hostname !== '127.0.0.1')
  throw new Error('Loopback fixture required')

describe.skipIf(!redisUrl)('Phase 2 with actual Redis 7', () => {
  let clients: Redis[]
  const managedKey = 'managed-llm:requests'
  const quotaKey = 'phase2-tests:daily-quota'
  // A refund leaves this marker until its window ends; a back-to-back run must not inherit it.
  const refundMarker = `${quotaKey}:refund:fixture`

  beforeAll(async () => {
    clients = Array.from({ length: 4 }, () => new Redis(redisUrl!, { maxRetriesPerRequest: 0 }))
    await Promise.all(clients.map((client) => client.ping()))
    await clients[0]!.del(quotaKey, refundMarker)
  })
  afterAll(async () => {
    await clients[0]?.del(managedKey, quotaKey, refundMarker)
    await Promise.all(clients.map((client) => client.quit()))
  })

  it('shares the cap across clients under contention and resets at the Redis UTC boundary', async () => {
    const redis = clients[0]!
    await redis.del(managedKey)
    const now = Number((await redis.time())[0])
    const day = Math.floor(now / 86400)
    await redis.set(managedKey, `${day - 1}:10`, 'EX', 120)
    const results = await Promise.allSettled(
      Array.from({ length: 80 }, (_, i) =>
        authorizeManagedAttempt(10, clients[i % clients.length]),
      ),
    )
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(10)
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(70)
    expect(await redis.get(managedKey)).toBe(`${day}:10`)
    expect(await redis.expiretime(managedKey)).toBe((day + 1) * 86400)
    await expect(authorizeManagedAttempt(10, clients[1])).rejects.toMatchObject({
      code: 'MANAGED_LLM_DAILY_LIMIT_REACHED',
    })
  })

  // The tests above inject connected clients. These use the connection the guard builds itself.
  it('lets simultaneous first requests share one lazily opened connection', async () => {
    const redis = clients[0]!
    await redis.del(managedKey)
    env.REDIS_URL = redisUrl!
    closeManagedRequestLimit()
    try {
      const results = await Promise.allSettled(
        Array.from({ length: 4 }, () => authorizeManagedAttempt(100)),
      )
      expect(results.map((result) => result.status)).toEqual(Array(4).fill('fulfilled'))
      expect((await redis.get(managedKey))?.split(':')[1]).toBe('4')
    } finally {
      closeManagedRequestLimit()
    }
  })

  it('fails closed while the first connection cannot open and recovers once it can', async () => {
    const redis = clients[0]!
    await redis.del(managedKey)
    closeManagedRequestLimit()
    try {
      env.REDIS_URL = 'redis://127.0.0.1:1'
      const refused = await Promise.allSettled(
        Array.from({ length: 4 }, () => authorizeManagedAttempt(100)),
      )
      for (const result of refused) {
        expect(result).toMatchObject({
          status: 'rejected',
          reason: { code: 'MANAGED_LLM_SAFETY_UNAVAILABLE' },
        })
      }
      expect(await redis.get(managedKey)).toBeNull()

      env.REDIS_URL = redisUrl!
      const recovered = await Promise.allSettled(
        Array.from({ length: 4 }, () => authorizeManagedAttempt(100)),
      )
      expect(recovered.map((result) => result.status)).toEqual(Array(4).fill('fulfilled'))
      expect((await redis.get(managedKey))?.split(':')[1]).toBe('4')
    } finally {
      closeManagedRequestLimit()
    }
  })

  it('treats a lost acknowledgement as denied even if Redis already counted it', async () => {
    const redis = clients[0]!
    await redis.del(managedKey)
    const unknownOutcome = {
      async eval(script: string, keyCount: number, key: string, max: number) {
        await redis.eval(script, keyCount, key, max)
        throw new Error('fixture lost acknowledgement')
      },
    }
    await expect(authorizeManagedAttempt(1, unknownOutcome)).rejects.toMatchObject({
      code: 'MANAGED_LLM_SAFETY_UNAVAILABLE',
    })
    await expect(authorizeManagedAttempt(1, clients[1])).rejects.toMatchObject({
      code: 'MANAGED_LLM_DAILY_LIMIT_REACHED',
    })
  })

  it('never exceeds a fixed user quota or refunds from a different/expired window', async () => {
    const redis = clients[0]!
    const limit = { max: 3, windowSeconds: 3 }
    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        spendQuota(clients[i % clients.length]!, quotaKey, limit),
      ),
    )
    expect(results.filter((result) => result.allowed)).toHaveLength(3)
    expect(await redis.get(quotaKey)).toBe('3')
    const expiresAt = await redis.pexpiretime(quotaKey)
    const reservation = { expiresAt, reservationId: 'fixture' }
    await refundQuota(redis, quotaKey, { ...reservation, expiresAt: expiresAt - 1000 })
    expect(await redis.get(quotaKey)).toBe('3')
    await refundQuota(redis, quotaKey, reservation)
    await refundQuota(redis, quotaKey, reservation)
    expect(await redis.get(quotaKey)).toBe('2')
    expect(await redis.pexpiretime(quotaKey)).toBe(expiresAt)
    await redis.pexpire(quotaKey, 1)
    await new Promise((resolve) => setTimeout(resolve, 25))
    await refundQuota(redis, quotaKey, reservation)
    expect(await redis.exists(quotaKey)).toBe(0)
    expect((await spendQuota(redis, quotaKey, limit)).allowed).toBe(true)
    expect(await redis.get(quotaKey)).toBe('1')
    expect(await redis.ttl(quotaKey)).toBeGreaterThan(0)
  })

  it('removes only the named scheduler and retains manual work', async () => {
    const queue = new Queue('daily-fanout', {
      connection: { url: redisUrl! },
      prefix: 'phase2-live',
    })
    try {
      await queue.upsertJobScheduler(
        'daily-fanout',
        { pattern: '0 * * * *' },
        { name: 'fanOutDaily' },
      )
      await queue.upsertJobScheduler('unrelated', { pattern: '0 * * * *' }, { name: 'unrelated' })
      const manual = await queue.add('manual', { manual: true })
      expect(await queue.removeJobScheduler('daily-fanout')).toBe(true)
      expect(await queue.removeJobScheduler('daily-fanout')).toBe(false)
      expect(await queue.getJobScheduler('daily-fanout')).toBeUndefined()
      expect(await queue.getJobScheduler('unrelated')).toBeDefined()
      expect(await queue.getJob(manual.id!)).toBeDefined()
    } finally {
      await queue.close()
    }
  })
})
