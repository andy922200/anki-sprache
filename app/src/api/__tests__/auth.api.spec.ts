import type { InternalAxiosRequestConfig } from 'axios'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAxios } from '@/composables/useAxios'
import { googleLogin } from '../auth.api'

const sent: InternalAxiosRequestConfig[] = []

describe('googleLogin', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    sent.length = 0
    useAxios().defaults.adapter = async (config) => {
      sent.push(config)
      return { data: {}, status: 200, statusText: 'OK', headers: {}, config }
    }
  })
  afterEach(() => vi.restoreAllMocks())

  it('sends the browser timezone along with the ID token', async () => {
    vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(
      () =>
        ({
          resolvedOptions: () => ({ timeZone: 'Asia/Taipei' }),
        }) as unknown as Intl.DateTimeFormat,
    )

    await googleLogin('token')

    expect(JSON.parse(sent[0]?.data)).toEqual({ idToken: 'token', timezone: 'Asia/Taipei' })
  })
})
