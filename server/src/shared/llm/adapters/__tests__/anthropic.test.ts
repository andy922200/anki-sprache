import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createAnthropicAdapter } from '../anthropic.js'

// 用真正的 Anthropic SDK，只替換網路層
const fetchMock = vi.fn<typeof fetch>()

function respond(status: number, body: object): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function adapter() {
  vi.stubGlobal('fetch', fetchMock)
  return createAnthropicAdapter('test-key', 'claude-test')
}

afterEach(() => {
  vi.unstubAllGlobals()
  fetchMock.mockReset()
})

describe('Anthropic adapter', () => {
  it('sends the prompt and returns the joined text with token usage', async () => {
    fetchMock.mockResolvedValueOnce(
      respond(200, {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-test',
        content: [
          { type: 'text', text: '{"words":' },
          { type: 'text', text: '[]}' },
        ],
        stop_reason: 'end_turn',
        usage: { input_tokens: 11, output_tokens: 22 },
      }),
    )

    const result = await adapter().complete({ system: 'sys', user: 'usr' })

    expect(result).toEqual({ content: '{"words":[]}', promptTokens: 11, completionTokens: 22 })
    const [url, init] = fetchMock.mock.calls[0] ?? []
    expect(String(url)).toBe('https://api.anthropic.com/v1/messages')
    const headers = new Headers(init?.headers)
    expect(headers.get('authorization')).toBe('Bearer test-key')
    expect(headers.get('anthropic-version')).toBe('2026-10-21')
    expect(JSON.parse(String(init?.body))).toEqual({
      model: 'claude-test',
      max_tokens: 2048,
      system: 'sys\n\nAlways respond with a single JSON object and no prose.',
      messages: [{ role: 'user', content: 'usr' }],
    })
  })

  it('surfaces the HTTP status of a rejected key', async () => {
    fetchMock.mockResolvedValue(
      respond(401, { type: 'error', error: { type: 'authentication_error', message: 'bad key' } }),
    )

    await expect(adapter().complete({ system: 'sys', user: 'usr' })).rejects.toMatchObject({
      statusCode: 424,
      code: 'LLM_API_KEY_INVALID',
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  describe('output budget', () => {
    const reply = (stopReason: string, text: string) =>
      respond(200, {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-test',
        content: [{ type: 'text', text }],
        stop_reason: stopReason,
        usage: { input_tokens: 1, output_tokens: 1 },
      })

    it('refuses a reply that was cut off, instead of handing on half a JSON object', async () => {
      fetchMock.mockResolvedValueOnce(reply('max_tokens', '{"words":[{"lemma":"Stad'))

      await expect(adapter().complete({ system: 's', user: 'u' })).rejects.toMatchObject({
        name: 'LlmOutputTruncatedError',
      })
    })

    it('accepts a reply that ended on its own', async () => {
      fetchMock.mockResolvedValueOnce(reply('end_turn', '{"words":[]}'))

      const result = await adapter().complete({ system: 's', user: 'u' })

      expect(result.content).toBe('{"words":[]}')
    })

    it('uses the output budget the caller asks for', async () => {
      fetchMock.mockResolvedValueOnce(reply('end_turn', '{}'))

      await adapter().complete({ system: 's', user: 'u', maxTokens: 6000 })

      const [, init] = fetchMock.mock.calls[0] ?? []
      expect(JSON.parse(String(init?.body)).max_tokens).toBe(6000)
    })
  })

  describe('time and retry limits', () => {
    const unavailable = () =>
      respond(503, { type: 'error', error: { type: 'overloaded_error', message: 'busy' } })

    // A server that never answers: the request only ends when the SDK aborts it.
    const hang = (_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })

    beforeEach(() => vi.useFakeTimers())
    afterEach(() => vi.useRealTimers())

    it('tries 3 times in total on a persistent 503, not 3 x the SDK default', async () => {
      fetchMock.mockImplementation(async () => unavailable())

      const done = expect(adapter().complete({ system: 's', user: 'u' })).rejects.toMatchObject({
        statusCode: 424,
        code: 'LLM_UPSTREAM_ERROR',
      })
      await vi.runAllTimersAsync()
      await done

      expect(fetchMock).toHaveBeenCalledTimes(3)
    })

    it('tries only once when the caller asks to fail fast', async () => {
      fetchMock.mockImplementation(async () => unavailable())

      await expect(
        adapter().complete({ system: 's', user: 'u', attempts: 1 }),
      ).rejects.toMatchObject({ statusCode: 424, code: 'LLM_UPSTREAM_ERROR' })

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
      expect(fetchMock).toHaveBeenCalledTimes(1)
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

    it('isolates prompts, timeouts and retries across concurrent calls', async () => {
      let longRequests = 0
      fetchMock.mockImplementation(async (url, init) => {
        if (String(init?.body).includes('short prompt')) return hang(url, init)
        if (++longRequests === 1) return unavailable()
        const reply = respond(200, {
          content: [{ type: 'text', text: '{"call":"long"}' }],
          usage: { input_tokens: 3, output_tokens: 4 },
        })
        return Promise.race([
          hang(url, init),
          new Promise<Response>((resolve) => setTimeout(resolve, 7_000, reply)),
        ])
      })
      const shared = adapter()
      const long = shared.complete({
        system: 'long system',
        user: 'long prompt',
        timeoutMs: 20_000,
        attempts: 2,
        maxTokens: 200,
      })
      const short = shared.complete({
        system: 'short system',
        user: 'short prompt',
        timeoutMs: 5_000,
        attempts: 1,
        maxTokens: 100,
      })
      const results = Promise.allSettled([short, long])
      let timedOut = false
      void short.catch(() => {
        timedOut = true
      })

      await vi.advanceTimersByTimeAsync(4_000)
      expect(timedOut).toBe(false)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(timedOut).toBe(true)
      await vi.advanceTimersByTimeAsync(6_000)

      await expect(results).resolves.toEqual([
        expect.objectContaining({ status: 'rejected', reason: expect.any(Error) }),
        {
          status: 'fulfilled',
          value: { content: '{"call":"long"}', promptTokens: 3, completionTokens: 4 },
        },
      ])
      const calls = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))
      expect(calls.filter((body) => body.messages[0]?.content === 'short prompt')).toEqual([
        expect.objectContaining({
          system: expect.stringMatching(/^short system/),
          max_tokens: 100,
        }),
      ])
      expect(calls.filter((body) => body.messages[0]?.content === 'long prompt')).toEqual([
        expect.objectContaining({ system: expect.stringMatching(/^long system/), max_tokens: 200 }),
        expect.objectContaining({ system: expect.stringMatching(/^long system/), max_tokens: 200 }),
      ])
      expect(calls).toHaveLength(3)
    })
  })
})
