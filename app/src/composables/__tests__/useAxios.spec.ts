import { AxiosError, AxiosHeaders } from 'axios'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'
import { toastRequestError } from '@/composables/useAxios'
import { i18n } from '@/i18n'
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
