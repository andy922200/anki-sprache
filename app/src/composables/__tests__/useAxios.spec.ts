import axios, { type AxiosAdapter, AxiosError, AxiosHeaders } from 'axios'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type ApiRequestConfig, toastRequestError, useAxios } from '@/composables/useAxios'
import { i18n } from '@/i18n'
import { useAuthStore } from '@/stores/auth.store'
import { useUiStore } from '@/stores/ui.store'

const failure = (status: number, headers: Record<string, string> = {}) =>
  new AxiosError('failed', String(status), undefined, undefined, {
    status,
    statusText: '',
    data: {},
    headers,
    config: { headers: new AxiosHeaders() },
  })

describe('toastRequestError', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    i18n.global.locale.value = 'en'
  })

  const lastToast = () => useUiStore().toasts.at(-1)?.message

  it('tells the user when a rate-limited request can be retried', () => {
    toastRequestError(failure(429, { 'retry-after': '1500' }))

    expect(lastToast()).toBe('Too many requests — try again in about 25 min')
  })

  it('falls back to the plain message when the server gave no retry time', () => {
    toastRequestError(failure(429))

    expect(lastToast()).toBe('Too many requests — slow down')
  })

  it('leaves other failures with their own messages', () => {
    toastRequestError(failure(500, { 'retry-after': '1500' }))

    expect(lastToast()).not.toContain('Too many requests')
  })
})

// Answers 401 until the request carries the renewed token, as an expired access token would.
const expiredTokenAdapter: AxiosAdapter = async (config) => {
  const response = { data: {}, statusText: '', headers: {}, config }
  if (config.headers.get('Authorization') === 'Bearer new-token') {
    return { ...response, status: 200 }
  }
  throw new AxiosError('failed', '401', config, undefined, { ...response, status: 401 })
}

describe('renewing an expired access token', () => {
  const api = useAxios()
  const originalAdapter = api.defaults.adapter

  beforeEach(() => {
    vi.useFakeTimers()
    setActivePinia(createPinia())
    i18n.global.locale.value = 'en'
    api.defaults.adapter = expiredTokenAdapter
    const auth = useAuthStore()
    auth.setAccessToken('old-token')
    auth.setUser({ id: 'u1', email: '', displayName: '', avatarUrl: null, timezone: 'UTC' })
  })

  afterEach(() => {
    api.defaults.adapter = originalAdapter
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  const toastMessages = () => useUiStore().toasts.map((toast) => toast.message)

  it.each([
    ['the server fails', failure(500), 'Server error, please try again'],
    ['the refresh is rate limited', failure(429), 'Too many requests — slow down'],
    ['the network drops', new AxiosError('Network Error', AxiosError.ERR_NETWORK), 'Network error'],
  ])('stays signed in and says why when %s', async (_, refreshError, message) => {
    vi.spyOn(axios, 'post').mockRejectedValue(refreshError)

    await expect(api.get('/me')).rejects.toBe(refreshError)

    expect(useAuthStore().IS_AUTHENTICATED).toBe(true)
    expect(toastMessages()).toEqual([message])
  })

  it('signs out when the refresh token is refused', async () => {
    vi.spyOn(axios, 'post').mockRejectedValue(failure(401))

    await expect(api.get('/me')).rejects.toThrow()

    expect(useAuthStore().IS_AUTHENTICATED).toBe(false)
    expect(toastMessages()).toEqual([])
  })

  it('leaves the message to a caller that reports failures itself', async () => {
    vi.spyOn(axios, 'post').mockRejectedValue(failure(500))
    const config: ApiRequestConfig = { skipErrorToast: true }

    await expect(api.get('/me', config)).rejects.toThrow()

    expect(toastMessages()).toEqual([])
  })

  it('renews on the next request after a failed attempt', async () => {
    vi.spyOn(axios, 'post')
      .mockRejectedValueOnce(failure(500))
      .mockResolvedValue({ data: { accessToken: 'new-token' } })

    await expect(api.get('/me')).rejects.toThrow()

    await expect(api.get('/me')).resolves.toMatchObject({ status: 200 })
    expect(useAuthStore().accessToken).toBe('new-token')
  })
})
