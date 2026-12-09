import { defineStore } from 'pinia'
import axios from 'axios'

export interface AppUser {
  id: string
  email: string
  displayName: string
  avatarUrl: string | null
  timezone: string
}

interface AuthState {
  accessToken: string | null
  user: AppUser | null
  hydrated: boolean
  // The sign-in check got no answer (server error, network); the user may still be signed in.
  hydrateFailed: boolean
  // The server ended the session while the app was open (as opposed to the user signing out).
  sessionExpired: boolean
}

const REFRESH_TIMEOUT_MS = 15000
const REFRESH_LOCK_NAME = 'anki-sprache-auth-refresh'

// Module-scoped so concurrent hydrate() callers share the same in-flight
// promise; keeping it out of state avoids exposing it as a reactive ref.
let hydrationPromise: Promise<void> | null = null

// Every refresh rotates the token, so two tabs refreshing with the same cookie at once would leave
// the slower one with a revoked token. The lock makes the tabs take turns; the second then sends
// the cookie the first one just received.
function withRefreshLock<T>(task: () => Promise<T>): Promise<T> {
  return typeof navigator !== 'undefined' && navigator.locks
    ? navigator.locks.request(REFRESH_LOCK_NAME, task)
    : task()
}

const isUnauthorized = (error: unknown): boolean =>
  axios.isAxiosError(error) && error.response?.status === 401

export const useAuthStore = defineStore('auth', {
  state: (): AuthState => ({
    accessToken: null,
    user: null,
    hydrated: false,
    hydrateFailed: false,
    sessionExpired: false,
  }),
  getters: {
    IS_AUTHENTICATED: (state): boolean => !!state.accessToken && !!state.user,
  },
  actions: {
    setAccessToken(token: string | null) {
      this.accessToken = token
    },
    setUser(u: AppUser | null) {
      this.user = u
      if (u) this.sessionExpired = false
    },
    clear() {
      this.accessToken = null
      this.user = null
    },
    expire() {
      this.clear()
      this.sessionExpired = true
    },
    async refresh(): Promise<string> {
      const res = await withRefreshLock(() =>
        axios.post<{ accessToken: string }>(
          `${import.meta.env.VITE_API_BASE_URL}/auth/refresh`,
          {},
          { withCredentials: true, timeout: REFRESH_TIMEOUT_MS },
        ),
      )
      this.accessToken = res.data.accessToken
      return res.data.accessToken
    },
    async hydrate(): Promise<void> {
      if (hydrationPromise) return hydrationPromise
      hydrationPromise = (async () => {
        try {
          const token = await this.refresh()
          const me = await axios.get<AppUser>(`${import.meta.env.VITE_API_BASE_URL}/me`, {
            headers: { Authorization: `Bearer ${token}` },
            withCredentials: true,
            timeout: REFRESH_TIMEOUT_MS,
          })
          this.setUser(me.data)
        } catch (error) {
          this.clear()
          // Only a 401 says the session is over; anything else may pass on a later try.
          this.hydrateFailed = !isUnauthorized(error)
        } finally {
          this.hydrated = true
        }
      })()
      return hydrationPromise
    },
    async retryHydrate(): Promise<void> {
      hydrationPromise = null
      this.hydrated = false
      this.hydrateFailed = false
      return this.hydrate()
    },
  },
})
