import axios, {
  AxiosError,
  type AxiosInstance,
  type AxiosRequestConfig,
  type InternalAxiosRequestConfig,
} from 'axios'
import { useAuthStore } from '@/stores/auth.store'
import { useUiStore } from '@/stores/ui.store'
import { i18n } from '@/i18n'
import { retryAfterMinutes } from '@/utils/retryAfter'

// skipErrorToast: the caller reports the failure itself, and only while someone is still waiting.
export type ApiRequestConfig = AxiosRequestConfig & { skipErrorToast?: boolean }

const instance: AxiosInstance = axios.create({
  baseURL: import.meta.env.VITE_API_BASE_URL,
  withCredentials: true,
  timeout: 15000,
})

let refreshPromise: Promise<string> | null = null

async function refreshAccessToken(): Promise<string> {
  const res = await axios.post<{ accessToken: string }>(
    `${import.meta.env.VITE_API_BASE_URL}/auth/refresh`,
    {},
    { withCredentials: true },
  )
  const auth = useAuthStore()
  auth.setAccessToken(res.data.accessToken)
  return res.data.accessToken
}

// i18n key for a failure of our own API or the network; null when the caller has to explain it.
export function requestErrorKey(error: unknown): string | null {
  if (!axios.isAxiosError(error)) return null
  const status = error.response?.status
  if (status === 429) return 'errors.tooManyRequests'
  if (status && status >= 500) return 'errors.serverError'
  return error.response ? null : 'errors.networkError'
}

export function toastRequestError(error: unknown): void {
  const key = requestErrorKey(error)
  if (!key) return
  const minutes =
    key === 'errors.tooManyRequests' && axios.isAxiosError(error)
      ? retryAfterMinutes(error.response?.headers['retry-after'])
      : null
  const message =
    minutes === null
      ? i18n.global.t(key)
      : i18n.global.t('errors.tooManyRequestsRetry', { minutes })
  useUiStore().toast('error', message)
}

instance.interceptors.request.use((config: InternalAxiosRequestConfig) => {
  const auth = useAuthStore()
  if (auth.accessToken) {
    config.headers.set('Authorization', `Bearer ${auth.accessToken}`)
  }
  return config
})

type RetryableConfig = ApiRequestConfig & { _retry?: boolean }

instance.interceptors.response.use(
  (r) => r,
  async (error: AxiosError) => {
    const auth = useAuthStore()
    const original = error.config as RetryableConfig | undefined

    if (error.response?.status === 401 && original && !original._retry) {
      if (original.url?.endsWith('/auth/refresh')) {
        auth.clear()
        return Promise.reject(error)
      }
      original._retry = true
      try {
        refreshPromise ??= refreshAccessToken()
        const token = await refreshPromise
        original.headers = original.headers ?? {}
        ;(original.headers as Record<string, string>)['Authorization'] = `Bearer ${token}`
        return instance(original)
      } catch (refreshErr) {
        auth.clear()
        return Promise.reject(refreshErr)
      } finally {
        refreshPromise = null
      }
    }

    if (!original?.skipErrorToast) toastRequestError(error)
    return Promise.reject(error)
  },
)

export function useAxios(): AxiosInstance {
  return instance
}
