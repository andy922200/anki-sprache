import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { LlmOutputTruncatedError } from '../../errors.js'
import { createOpenAIAdapter } from '../openai.js'

// 用真正的 OpenAI SDK，只替換網路層
const fetchMock = vi.fn<typeof fetch>()

function respond(status: number, body: object): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const unavailable = () => respond(503, { error: { message: 'busy', type: 'server_error' } })

// A server that never answers: the request only ends when the SDK aborts it.
const hang = (_url: unknown, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
  })

function adapter(model?: string) {
  vi.stubGlobal('fetch', fetchMock)
  return createOpenAIAdapter('test-key', model)
}

beforeEach(() => vi.useFakeTimers())

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  fetchMock.mockReset()
})

describe('OpenAI adapter', () => {
  it('sends the prompt and returns the reply with token usage', async () => {
    fetchMock.mockResolvedValueOnce(
      respond(200, {
        id: 'c1',
        object: 'chat.completion',
        created: 0,
        model: 'gpt-test',
        choices: [
          { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '{"a":1}' } },
        ],
        usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
      }),
    )

    const result = await adapter().complete({ system: 'sys', user: 'usr' })

    expect(result).toEqual({ content: '{"a":1}', promptTokens: 3, completionTokens: 4 })
    const [url] = fetchMock.mock.calls[0] ?? []
    expect(String(url)).toBe('https://api.openai.com/v1/chat/completions')
  })

  it.each([
    { model: 'gpt-6-luna', expectedModel: 'gpt-6-luna', reasoning: { reasoning_effort: 'none' } },
    { model: undefined, expectedModel: 'gpt-4o-mini', reasoning: {} },
    { model: 'gpt-6-luna-2026-12-01', expectedModel: 'gpt-6-luna-2026-12-01', reasoning: {} },
  ])(
    'serializes the completion options for $expectedModel',
    async ({ model, expectedModel, reasoning }) => {
      fetchMock.mockResolvedValueOnce(
        respond(200, { choices: [{ finish_reason: 'stop', message: { content: '{}' } }] }),
      )
      await adapter(model).complete({ system: 'sys', user: 'usr', maxTokens: 2048 })

      const [, init] = fetchMock.mock.calls[0] ?? []
      expect(JSON.parse(String(init?.body))).toEqual({
        model: expectedModel,
        ...reasoning,
        response_format: { type: 'json_object' },
        max_completion_tokens: 2048,
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: 'usr' },
        ],
      })
      expect(init?.redirect).toBe('error')
      expect(init?.signal).toBeInstanceOf(AbortSignal)
    },
  )

  it('rejects truncated Luna JSON and preserves total completion usage', async () => {
    fetchMock.mockResolvedValueOnce(
      respond(200, {
        choices: [{ finish_reason: 'length', message: { content: '{"a":' } }],
        usage: {
          prompt_tokens: 8,
          completion_tokens: 2048,
          completion_tokens_details: { reasoning_tokens: 2048 },
        },
      }),
    )
    const result = adapter('gpt-6-luna').complete({ system: 'sys', user: 'usr' })

    await expect(result).rejects.toBeInstanceOf(LlmOutputTruncatedError)
    await expect(result).rejects.toMatchObject({
      code: 'LLM_INVALID_RESPONSE',
      usage: { promptTokens: 8, completionTokens: 2048 },
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it.each([
    [402, undefined, 'LLM_QUOTA_EXCEEDED'],
    [429, 'api_key_spend_limit_exceeded', 'LLM_QUOTA_EXCEEDED'],
    [429, 'project_spend_limit_exceeded', 'LLM_QUOTA_EXCEEDED'],
    [429, 'organization_spend_limit_exceeded', 'LLM_QUOTA_EXCEEDED'],
    [429, 'insufficient_quota', 'LLM_QUOTA_EXCEEDED'],
    [429, 'credit_balance_exhausted', 'LLM_QUOTA_EXCEEDED'],
    [429, 'organization_usage_limit_exceeded', 'LLM_RATE_LIMITED'],
  ] as const)('does not retry HTTP %i with code %s', async (status, code, expectedCode) => {
    fetchMock.mockResolvedValue(respond(status, { error: { code } }))
    const done = expect(
      adapter('gpt-6-luna').complete({ system: 'sys', user: 'usr' }),
    ).rejects.toMatchObject({ code: expectedCode, retryable: false })
    await vi.runAllTimersAsync()
    await done
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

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

    await expect(adapter().complete({ system: 's', user: 'u', attempts: 1 })).rejects.toMatchObject(
      { statusCode: 424, code: 'LLM_UPSTREAM_ERROR' },
    )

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
      const reply = respond(200, { choices: [{ message: { content: '{"call":"long"}' } }] })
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
    })
    const short = shared.complete({
      system: 'short system',
      user: 'short prompt',
      timeoutMs: 5_000,
      attempts: 1,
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
      expect.objectContaining({
        status: 'fulfilled',
        value: expect.objectContaining({ content: '{"call":"long"}' }),
      }),
    ])
    const calls = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).messages)
    const shortMessages = [
      { role: 'system', content: 'short system' },
      { role: 'user', content: 'short prompt' },
    ]
    const longMessages = [
      { role: 'system', content: 'long system' },
      { role: 'user', content: 'long prompt' },
    ]
    expect(calls.filter((messages) => messages[1]?.content === 'short prompt')).toEqual([
      shortMessages,
    ])
    expect(calls.filter((messages) => messages[1]?.content === 'long prompt')).toEqual([
      longMessages,
      longMessages,
    ])
    expect(calls).toHaveLength(3)
  })
})
