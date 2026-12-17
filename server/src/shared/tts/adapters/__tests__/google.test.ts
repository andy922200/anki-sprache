import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/config/env.config.js', () => ({ isDev: true, env: { GOOGLE_TTS_API_KEY: 'k' } }))

const { createGoogleTtsAdapter } = await import('../google.js')

const fetchMock = vi.fn<typeof fetch>()

// A server that never answers: the request only ends when the abort signal fires.
const hang = (_url: unknown, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
  })

const synthesize = () =>
  createGoogleTtsAdapter().synthesize({ text: 'Haus', languageCode: 'de-DE' })

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  fetchMock.mockReset()
})

describe('Google TTS adapter', () => {
  it('returns the decoded audio', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ audioContent: Buffer.from('mp3').toString('base64') }), {
        status: 200,
      }),
    )

    expect((await synthesize()).toString()).toBe('mp3')
  })

  // The words and IPA asked of the LLM are those of Portugal, so the voice has to be too.
  it('speaks Portuguese with a voice from Portugal', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ audioContent: Buffer.from('mp3').toString('base64') }), {
        status: 200,
      }),
    )

    await createGoogleTtsAdapter().synthesize({ text: 'o autocarro', languageCode: 'pt-PT' })

    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]!.body)).voice).toEqual({
      languageCode: 'pt-PT',
      name: 'pt-PT-Wavenet-E',
    })
  })

  // AbortSignal.timeout runs on Node's own timer, which fake timers do not drive, so the
  // signal is replaced by one the test aborts by hand.
  it('ends a request that never answers when the 8-second signal fires', async () => {
    const timer = new AbortController()
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timer.signal)
    fetchMock.mockImplementation(hang)
    let failed = false

    const done = synthesize().catch(() => {
      failed = true
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(failed).toBe(false)
    timer.abort()
    await done

    expect(timeoutSpy).toHaveBeenCalledWith(8_000)
    expect(failed).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
