import axios, { AxiosError, AxiosHeaders } from 'axios'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const failure = (status: number) =>
  new AxiosError('failed', String(status), undefined, undefined, {
    status,
    statusText: '',
    data: {},
    headers: {},
    config: { headers: new AxiosHeaders() },
  })

// The guard hydrates once per page load, so each test loads the router fresh.
async function freshRouter() {
  vi.resetModules()
  setActivePinia(createPinia())
  const { router } = await import('@/router')
  return router
}

beforeEach(() => {
  window.history.replaceState({}, '', '/')
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('route guard', () => {
  it('sends a signed-out visitor to the login page', async () => {
    vi.spyOn(axios, 'post').mockRejectedValue(failure(401))
    const router = await freshRouter()

    await router.push('/logbook')

    expect(router.currentRoute.value.name).toBe('login')
    expect(router.currentRoute.value.query.redirect).toBe('/logbook')
  })

  it('keeps the page when the sign-in check fails for a reason that says nothing about the session', async () => {
    vi.spyOn(axios, 'post').mockRejectedValue(failure(500))
    const router = await freshRouter()

    await router.push('/logbook')

    expect(router.currentRoute.value.fullPath).toBe('/logbook')
  })
})
