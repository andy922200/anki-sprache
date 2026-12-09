import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { toLlmRequestError } from '../../errors.js'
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

  it('counts thinking as output, which Google bills but reports apart', async () => {
    fetchMock.mockResolvedValueOnce(
      respond(200, {
        candidates: [{ content: { role: 'model', parts: [{ text: '{}' }] } }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 6, thoughtsTokenCount: 40 },
      }),
    )

    const result = await adapter().complete({ system: 'sys', user: 'usr' })

    expect(result.completionTokens).toBe(46)
  })

  it('asks the chosen model for a JSON reply with the key of the user', async () => {
    fetchMock.mockResolvedValueOnce(
      respond(200, { candidates: [{ content: { role: 'model', parts: [{ text: '{}' }] } }] }),
    )

    await adapter().complete({ system: 'sys', user: 'usr' })

    const request = new Request(...fetchMock.mock.calls[0]!)
    expect(request.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent',
    )
    expect(request.headers.get('x-goog-api-key')).toBe('test-key')
    expect(await request.json()).toMatchObject({
      contents: [{ role: 'user', parts: [{ text: 'usr' }] }],
      systemInstruction: { parts: [{ text: 'sys' }] },
      generationConfig: { temperature: 0.5, responseMimeType: 'application/json' },
    })
  })

  it('holds the reply to the JSON schema the caller gives', async () => {
    fetchMock.mockResolvedValueOnce(
      respond(200, { candidates: [{ content: { role: 'model', parts: [{ text: '{}' }] } }] }),
    )
    const jsonSchema = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] }

    await adapter().complete({ system: 'sys', user: 'usr', jsonSchema })

    const request = new Request(...fetchMock.mock.calls[0]!)
    expect(await request.json()).toMatchObject({
      generationConfig: { responseMimeType: 'application/json', responseJsonSchema: jsonSchema },
    })
  })

  it('sends no schema when the caller gives none', async () => {
    fetchMock.mockResolvedValueOnce(
      respond(200, { candidates: [{ content: { role: 'model', parts: [{ text: '{}' }] } }] }),
    )

    await adapter().complete({ system: 'sys', user: 'usr' })

    const request = new Request(...fetchMock.mock.calls[0]!)
    const body = (await request.json()) as { generationConfig: object }
    expect(body.generationConfig).not.toHaveProperty('responseJsonSchema')
  })

  it.each([
    [401, 'LLM_API_KEY_INVALID'],
    [429, 'LLM_RATE_LIMITED'],
  ])('reports a %i from Google as %s', async (status, code) => {
    fetchMock.mockResolvedValueOnce(respond(status, { error: { code: status, message: 'no' } }))

    const failure = await adapter()
      .complete({ system: 's', user: 'u', attempts: 1 })
      .catch((err: unknown) => toLlmRequestError(err))

    expect(failure).toMatchObject({ message: code })
  })

  it.each([
    ['the prompt is blocked', { promptFeedback: { blockReason: 'SAFETY' } }],
    ['the reply is blocked', { candidates: [{ finishReason: 'SAFETY' }] }],
  ])('fails instead of returning an empty reply when %s', async (_case, body) => {
    fetchMock.mockResolvedValueOnce(respond(200, body))

    await expect(adapter().complete({ system: 's', user: 'u' })).rejects.toThrow('SAFETY')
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
