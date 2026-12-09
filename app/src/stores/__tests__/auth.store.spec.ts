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

const networkError = () => new AxiosError('Network Error', AxiosError.ERR_NETWORK)

const user = { id: 'u1', email: '', displayName: '', avatarUrl: null, timezone: 'UTC' }

// hydrate() remembers its result for the life of the page, so each test gets a fresh module.
async function freshStore() {
  vi.resetModules()
  const { useAuthStore } = await import('@/stores/auth.store')
  setActivePinia(createPinia())
  return useAuthStore()
}

const stubLocks = (request: unknown) => vi.stubGlobal('navigator', { locks: { request } })

beforeEach(() => {
  vi.spyOn(axios, 'post').mockResolvedValue({ data: { accessToken: 'token-1' } })
  vi.spyOn(axios, 'get').mockResolvedValue({ data: user })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('hydrating the session on page load', () => {
  it('signs in when the refresh token is accepted', async () => {
    const auth = await freshStore()

    await auth.hydrate()

    expect(auth.IS_AUTHENTICATED).toBe(true)
    expect(auth.hydrated).toBe(true)
    expect(auth.hydrateFailed).toBe(false)
  })

  it('treats a refused refresh token as signed out, not as a failure', async () => {
    vi.spyOn(axios, 'post').mockRejectedValue(failure(401))
    const auth = await freshStore()

    await auth.hydrate()

    expect(auth.IS_AUTHENTICATED).toBe(false)
    expect(auth.hydrated).toBe(true)
    expect(auth.hydrateFailed).toBe(false)
  })

  it.each([
    ['the server fails', () => failure(500)],
    ['the refresh is rate limited', () => failure(429)],
    ['the network drops', networkError],
  ])('reports a failed check, not a sign-out, when %s', async (_, makeError) => {
    vi.spyOn(axios, 'post').mockRejectedValue(makeError())
    const auth = await freshStore()

    await auth.hydrate()

    expect(auth.hydrated).toBe(true)
    expect(auth.hydrateFailed).toBe(true)
    expect(auth.IS_AUTHENTICATED).toBe(false)
  })

  it('reports a failed check when loading the profile fails after a good refresh', async () => {
    vi.spyOn(axios, 'get').mockRejectedValue(failure(500))
    const auth = await freshStore()

    await auth.hydrate()

    expect(auth.hydrateFailed).toBe(true)
    expect(auth.accessToken).toBeNull()
  })

  it('signs out when the profile request says the token is not valid', async () => {
    vi.spyOn(axios, 'get').mockRejectedValue(failure(401))
    const auth = await freshStore()

    await auth.hydrate()

    expect(auth.hydrateFailed).toBe(false)
    expect(auth.IS_AUTHENTICATED).toBe(false)
  })

  it('signs in on a retry once the server is back', async () => {
    vi.spyOn(axios, 'post').mockRejectedValueOnce(failure(500))
    const auth = await freshStore()
    await auth.hydrate()

    await auth.retryHydrate()

    expect(auth.hydrateFailed).toBe(false)
    expect(auth.hydrated).toBe(true)
    expect(auth.IS_AUTHENTICATED).toBe(true)
  })
})

describe('ending the session', () => {
  it('tells the app the server ended it, unlike a sign-out by the user', async () => {
    const auth = await freshStore()
    await auth.hydrate()

    auth.clear()
    expect(auth.sessionExpired).toBe(false)

    auth.setUser(user)
    auth.expire()
    expect(auth.sessionExpired).toBe(true)
    expect(auth.IS_AUTHENTICATED).toBe(false)
  })

  it('forgets an old expiry once the user is signed in again', async () => {
    const auth = await freshStore()
    auth.expire()

    auth.setUser(user)

    expect(auth.sessionExpired).toBe(false)
  })
})

describe('renewing the session', () => {
  it('gives up on a refresh request that gets no answer', async () => {
    const auth = await freshStore()

    await auth.hydrate()

    expect(axios.post).toHaveBeenCalledWith(
      expect.stringContaining('/auth/refresh'),
      {},
      expect.objectContaining({ timeout: expect.any(Number) }),
    )
  })

  it('takes a lock shared by every tab so two tabs never rotate the same token', async () => {
    const request = vi.fn((_name: string, task: () => Promise<unknown>) => task())
    stubLocks(request)
    const auth = await freshStore()

    await auth.refresh()

    expect(request).toHaveBeenCalledOnce()
    expect(axios.post).toHaveBeenCalledOnce()
    expect(auth.accessToken).toBe('token-1')
  })

  it('does not send a second refresh while another one holds the lock', async () => {
    let held: Promise<unknown> = Promise.resolve()
    stubLocks((_name: string, task: () => Promise<unknown>) => {
      const run = held.then(task)
      held = run.catch(() => undefined)
      return run
    })
    let inFlight = 0
    let mostInFlight = 0
    vi.spyOn(axios, 'post').mockImplementation(async () => {
      inFlight += 1
      mostInFlight = Math.max(mostInFlight, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 5))
      inFlight -= 1
      return { data: { accessToken: 'token-1' } }
    })
    const auth = await freshStore()

    await Promise.all([auth.refresh(), auth.refresh()])

    expect(mostInFlight).toBe(1)
  })

  it('still refreshes where the browser has no lock support', async () => {
    vi.stubGlobal('navigator', {})
    const auth = await freshStore()

    await expect(auth.refresh()).resolves.toBe('token-1')
  })
})
