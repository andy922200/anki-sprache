import { type ChildProcess, fork } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { Redis } from 'ioredis'
import { describe, expect, it } from 'vitest'

const redisUrl = process.env.PHASE3_REDIS_TEST_URL
const key = 'managed-llm:requests'

describe.skipIf(!redisUrl)('Managed LLM across processes with Redis and HTTP', () => {
  it('shares a bounded counter across processes, restarts and uncertain responses', async () => {
    const endpoint = new URL(redisUrl!)
    expect(['127.0.0.1', '[::1]']).toContain(endpoint.hostname)
    expect(endpoint.pathname).toBe('/3')
    const redis = new Redis(redisUrl!)
    const children: ChildProcess[] = []
    let hits = 0
    let retryableResponses = 0
    const provider = createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        res.writeHead(404).end()
        return
      }
      req.resume()
      hits++
      res.setHeader('content-type', 'application/json')
      if (hits === 1) {
        retryableResponses++
        res.writeHead(503).end(JSON.stringify({ error: { message: 'Synthetic failure' } }))
        return
      }
      res.end(
        JSON.stringify({
          choices: [{ message: { content: '{}' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 2 },
        }),
      )
    })
    try {
      await redis.del(key)
      provider.listen(0, '127.0.0.1')
      await once(provider, 'listening')
      const address = provider.address()
      if (!address || typeof address === 'string') throw new Error('Expected loopback HTTP port')
      const start = async (url = redisUrl!) => {
        const child = fork(new URL('managedProcess.fixture.ts', import.meta.url), {
          execArgv: ['--import', 'tsx'],
          env: {
            PATH: process.env.PATH,
            NODE_ENV: 'test',
            DATABASE_URL: 'postgresql://fixture:fixture@127.0.0.1:1/unused',
            REDIS_URL: url,
            JWT_ACCESS_SECRET: 'change-me-access'.repeat(3),
            JWT_REFRESH_SECRET: 'change-me-refresh'.repeat(3),
            GOOGLE_CLIENT_ID: 'change-me-google',
            GOOGLE_TTS_API_KEY: 'change-me-tts',
            R2_ACCOUNT_ID: 'change-me-r2',
            R2_ACCESS_KEY_ID: 'change-me-r2-access',
            R2_SECRET_ACCESS_KEY: 'change-me-r2-secret',
            R2_BUCKET: 'fixture',
            R2_PUBLIC_URL: 'http://127.0.0.1:1',
            LLM_PROVIDER: 'OPENAI',
            LLM_MODEL: 'change-me-model',
            LLM_API_KEY: 'change-me-managed-key',
            LLM_DAILY_REQUEST_LIMIT: '5',
            OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
          },
          stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        })
        children.push(child)
        const [ready] = await once(child, 'message')
        expect(ready).toBe('ready')
        return child
      }
      const run = async (child: ChildProcess, count: number): Promise<string[]> => {
        const reply = once(child, 'message')
        child.send(count)
        const [results]: unknown[] = await reply
        if (!Array.isArray(results)) throw new Error('Invalid child process result')
        return results.map((result: unknown) => {
          if (typeof result !== 'string') throw new Error('Invalid child process result')
          return result
        })
      }
      const [first, second] = await Promise.all([start(), start()])
      expect(first.pid).not.toBe(second.pid)
      const results = (await Promise.all([run(first, 4), run(second, 4)])).flat()
      expect(results.filter((code) => code === 'ok')).toHaveLength(4)
      expect(results.filter((code) => code === 'MANAGED_LLM_DAILY_LIMIT_REACHED')).toHaveLength(4)
      expect(retryableResponses).toBe(1)
      expect(hits).toBe(5)
      expect(await redis.get(key)).toMatch(/^\d+:5$/)

      const stopped = once(first, 'exit')
      first.disconnect()
      await stopped
      const restarted = await start()
      expect(await run(restarted, 1)).toEqual(['MANAGED_LLM_DAILY_LIMIT_REACHED'])
      expect(hits).toBe(5)

      await redis.del(key)
      await redis.call('CLIENT', 'PAUSE', '2500', 'ALL')
      expect(await run(second, 1)).toEqual(['MANAGED_LLM_SAFETY_UNAVAILABLE'])
      expect(hits).toBe(5)

      const unreachable = await start(`redis://127.0.0.1:${address.port}/3`)
      expect(await run(unreachable, 1)).toEqual(['MANAGED_LLM_SAFETY_UNAVAILABLE'])
      expect(hits).toBe(5)
    } finally {
      for (const child of children) if (child.connected) child.kill()
      provider.close()
      await redis.del(key)
      await redis.quit()
    }
  }, 15000)
})
