import { describe, expect, it, vi } from 'vitest'

vi.mock('@/config/env.config.js', () => ({ env: {}, isDev: false, isProd: false }))

const { scheduleDailyFanout } = await import('../generation.service.js')

/** Schedules by key, as Redis keeps them. */
function setup(existing: string[]) {
  const keys = new Set(existing)
  const queue = {
    upsertJobScheduler: vi.fn(async (key: string) => {
      keys.add(key)
    }),
    getJobSchedulers: vi.fn(async () => [...keys].map((key) => ({ key }))),
    removeJobScheduler: vi.fn(async (key: string) => keys.delete(key)),
  }
  return { keys, queue }
}

describe('scheduleDailyFanout', () => {
  it('runs the fan-out every hour', async () => {
    const { queue } = setup([])

    await scheduleDailyFanout(queue)

    expect(queue.upsertJobScheduler).toHaveBeenCalledWith(
      'daily-fanout',
      { pattern: '0 * * * *' },
      { name: 'fanOutDaily' },
    )
  })

  // The `repeat` option used before stored its schedule under a hash; left there it fans out twice.
  it('leaves no other schedule behind', async () => {
    const { keys, queue } = setup(['c389a87ff2f3b04268fb712ad2082807', 'daily-fanout'])

    await scheduleDailyFanout(queue)

    expect([...keys]).toEqual(['daily-fanout'])
  })
})
