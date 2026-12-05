import { afterEach, describe, expect, it, vi } from 'vitest'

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
    expect(new Headers(init?.headers).get('x-api-key')).toBe('test-key')
    expect(JSON.parse(String(init?.body))).toEqual({
      model: 'claude-test',
      max_tokens: 2048,
      temperature: 0.5,
      system: 'sys\n\nAlways respond with a single JSON object and no prose.',
      messages: [{ role: 'user', content: 'usr' }],
    })
  })

  it('surfaces the HTTP status of a rejected key', async () => {
    fetchMock.mockResolvedValue(
      respond(401, { type: 'error', error: { type: 'authentication_error', message: 'bad key' } }),
    )

    await expect(adapter().complete({ system: 'sys', user: 'usr' })).rejects.toMatchObject({
      status: 401,
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
