import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ManagedLlmError } from '../../errors.js'
import { createAnthropicAdapter } from '../anthropic.js'
import { createGoogleAdapter } from '../google.js'
import { createOpenAIAdapter } from '../openai.js'

const key = 'change-me-synthetic-authorization'
const response = (body: object, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
const success = {
  openai: { choices: [{ finish_reason: 'stop', message: { content: '{}' } }] },
  anthropic: {
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: '{}' }],
    usage: { input_tokens: 2, output_tokens: 3 },
  },
  google: { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{}' }] } }] },
}

const providers = [
  { make: createOpenAIAdapter, sdk: 'openai', model: 'gpt-4o-mini' },
  { make: createAnthropicAdapter, sdk: 'anthropic', model: 'claude-sonnet-4-6' },
  { make: createGoogleAdapter, sdk: 'google', model: 'gemini-2.5-flash' },
] as const

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe.each(providers)('Managed $sdk SDK', ({ make, sdk, model }) => {
  it('authorizes every dispatch including retries and always sends the finite output cap', async () => {
    const permit = vi.fn(async () => {})
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response({ error: { message: key } }, 503))
      .mockResolvedValueOnce(response(success[sdk]))
    vi.stubGlobal('fetch', fetchMock)
    const result = make(key, model, permit).complete({
      system: 'sys',
      user: 'user',
      maxTokens: 2500,
    })
    await vi.runAllTimersAsync()
    await expect(result).resolves.toMatchObject({ content: '{}' })
    expect(permit).toHaveBeenCalledTimes(2)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    for (const [url, init] of fetchMock.mock.calls) {
      const request = new Request(url, init)
      const payload = await request.json()
      const cap =
        sdk === 'openai'
          ? { max_completion_tokens: 2500 }
          : sdk === 'anthropic'
            ? { max_tokens: 2500 }
            : { generationConfig: { maxOutputTokens: 2500 } }
      expect(payload).toMatchObject(cap)
      expect(request.redirect).toBe('error')
    }
  })

  it('never sends an attempt after the guard refuses it', async () => {
    const permit = vi
      .fn(async () => {})
      .mockRejectedValueOnce(new ManagedLlmError('MANAGED_LLM_SAFETY_UNAVAILABLE'))
    const fetchMock = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetchMock)
    await expect(
      make(key, model, permit).complete({ system: 'sys', user: 'user' }),
    ).rejects.toMatchObject({ code: 'MANAGED_LLM_SAFETY_UNAVAILABLE' })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(permit).toHaveBeenCalledOnce()
  })

  it('never retries a permanent quota or forwards raw detail', async () => {
    const error =
      sdk === 'google'
        ? {
            code: 429,
            message: key,
            details: [
              {
                '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
                violations: [{ quotaId: 'GenerateRequestsPerDay' }],
              },
            ],
          }
        : { code: 'insufficient_quota', type: 'insufficient_quota', message: key }
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response({ error }, 429))
    vi.stubGlobal('fetch', fetchMock)
    const permit = vi.fn(async () => {})
    const failure = await make(key, model, permit)
      .complete({ system: 'sys', user: 'user' })
      .catch((err: unknown) => err)
    expect(failure).toMatchObject({ code: 'LLM_QUOTA_EXCEEDED', retryable: false })
    expect(String(failure)).not.toContain(key)
    expect(failure).not.toHaveProperty('cause')
    expect(permit).toHaveBeenCalledOnce()
    expect(fetchMock).toHaveBeenCalledOnce()
  })
})

it('does not follow a Google continuation checkpoint or treat it as a complete reply', async () => {
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
    response({
      candidates: [
        {
          finishReason: 'CONTINUATION',
          continuationToken: 'next',
          content: { parts: [{ text: '{}' }] },
        },
      ],
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4, thoughtsTokenCount: 5 },
    }),
  )
  vi.stubGlobal('fetch', fetchMock)
  const permit = vi.fn(async () => {})
  await expect(
    createGoogleAdapter(key, 'gemini-2.5-flash', permit).complete({ system: 's', user: 'u' }),
  ).rejects.toMatchObject({
    code: 'LLM_INVALID_RESPONSE',
    usage: { promptTokens: 3, completionTokens: 9 },
  })
  expect(fetchMock).toHaveBeenCalledOnce()
  expect(permit).toHaveBeenCalledOnce()
})
