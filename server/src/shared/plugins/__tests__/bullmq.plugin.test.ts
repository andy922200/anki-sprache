import type { EventEmitter } from 'node:events'
import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/config/env.config.js', () => ({ env: { REDIS_URL: 'redis://test' } }))
vi.mock('bullmq', async () => {
  const { EventEmitter } = await import('node:events')
  class Queue extends EventEmitter {
    constructor(readonly name: string) {
      super()
    }
    async close() {}
  }
  return { Queue }
})

const { default: bullmqPlugin, QUEUE_NAMES } = await import('../bullmq.plugin.js')

describe('bullmq plugin', () => {
  it.each(['userGeneration', 'dailyFanout'] as const)(
    'logs connection errors of the %s queue',
    async (name) => {
      const lines: string[] = []
      const app = Fastify({ logger: { stream: { write: (line: string) => lines.push(line) } } })
      await app.register(bullmqPlugin)

      const queue = app.queues[name] as unknown as EventEmitter
      queue.emit('error', new Error('connect ECONNREFUSED'))

      expect(lines.join('')).toContain('connect ECONNREFUSED')
      expect(lines.join('')).toContain(QUEUE_NAMES[name])
      await app.close()
    },
  )
})
