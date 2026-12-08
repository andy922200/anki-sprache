import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeWithin } from '../shutdown.js'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('closeWithin', () => {
  it('reports success once everything has closed', async () => {
    const onFailure = vi.fn()

    await expect(closeWithin(async () => {}, 8000, onFailure)).resolves.toBe(0)
    expect(onFailure).not.toHaveBeenCalled()
  })

  // What BullMQ does when Redis is gone: close() never settles.
  it('gives up at the deadline on something that never closes', async () => {
    const onFailure = vi.fn()
    let code: number | undefined

    const done = closeWithin(() => new Promise<void>(() => {}), 8000, onFailure).then((c) => {
      code = c
    })
    await vi.advanceTimersByTimeAsync(7999)
    expect(code).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    await done

    expect(code).toBe(1)
    expect(onFailure).toHaveBeenCalledWith(new Error('Still closing after 8000 ms'))
  })

  it('reports a close that fails', async () => {
    const onFailure = vi.fn()
    const error = new Error('disconnect failed')

    await expect(closeWithin(() => Promise.reject(error), 8000, onFailure)).resolves.toBe(1)
    expect(onFailure).toHaveBeenCalledWith(error)
  })
})
