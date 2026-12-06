import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createGoogleAdapter } from '../google.js'

// 用真正的 Google SDK，只替換網路層
const fetchMock = vi.fn<typeof fetch>()

function respond(status: number, body: object): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const unavailable = () => respond(503, { error: { code: 503, message: 'busy' } })

// A server that never answers: the request only ends when the SDK aborts it.
const hang = (_url: unknown, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
  })

function adapter() {
  vi.stubGlobal('fetch', fetchMock)
  return createGoogleAdapter('test-key', 'gemini-test')
}

beforeEach(() => vi.useFakeTimers())

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  fetchMock.mockReset()
})

describe('Google adapter', () => {
  it('returns the reply text with token usage', async () => {
    fetchMock.mockResolvedValueOnce(
      respond(200, {
        candidates: [{ content: { role: 'model', parts: [{ text: '{"a":1}' }] } }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 6 },
      }),
    )

    const result = await adapter().complete({ system: 'sys', user: 'usr' })

    expect(result).toEqual({ content: '{"a":1}', promptTokens: 5, completionTokens: 6 })
  })

  it('tries 3 times in total on a persistent 503', async () => {
    fetchMock.mockImplementation(async () => unavailable())

    const done = expect(adapter().complete({ system: 's', user: 'u' })).rejects.toThrow()
    await vi.runAllTimersAsync()
    await done

    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('tries only once when the caller asks to fail fast', async () => {
    fetchMock.mockImplementation(async () => unavailable())

    await expect(adapter().complete({ system: 's', user: 'u', attempts: 1 })).rejects.toThrow()

    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('gives up on a request that never answers after 45 seconds', async () => {
    fetchMock.mockImplementation(hang)
    let failed = false

    const done = adapter()
      .complete({ system: 's', user: 'u', attempts: 1 })
      .catch(() => {
        failed = true
      })
    await vi.advanceTimersByTimeAsync(44_000)
    expect(failed).toBe(false)
    await vi.advanceTimersByTimeAsync(2_000)
    await done

    expect(failed).toBe(true)
  })

  it('uses the timeout the caller asks for', async () => {
    fetchMock.mockImplementation(hang)
    let failed = false

    const done = adapter()
      .complete({ system: 's', user: 'u', attempts: 1, timeoutMs: 5_000 })
      .catch(() => {
        failed = true
      })
    await vi.advanceTimersByTimeAsync(6_000)
    await done

    expect(failed).toBe(true)
  })
})
