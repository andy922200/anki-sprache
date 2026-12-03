// Only the transport is faked here: the real interceptor has to run, since the point
// is how many toasts it and the generation flow raise between them.
import { AxiosError, type AxiosAdapter } from 'axios'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAxios } from '@/composables/useAxios'
import { i18n } from '@/i18n'
import { useUiStore, type ToastKind } from '@/stores/ui.store'

vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }))

import DashboardPage from '../DashboardPage.vue'

type Failure = 429 | 500 | 'network'

const POLL_INTERVAL_MS = 1500

const responses: Record<string, unknown> = {
  '/me/settings': { dailyNewCount: 5, maxDueCards: 50, preferredLlmProvider: 'OPENAI' },
  '/me/llm-keys': [{ provider: 'OPENAI' }],
  '/cards/due': [],
  '/cards/today': [],
  '/generate/today': { jobId: 'j', status: 'queued' },
  '/generate/more': { jobId: 'j', status: 'queued' },
}

let deckDone = false
let failing: (url: string) => Failure | null = () => null

const adapter: AxiosAdapter = async (config) => {
  const url = config.url ?? ''
  const failure = failing(url)
  if (failure === 'network') {
    throw new AxiosError('Network Error', AxiosError.ERR_NETWORK, config)
  }
  const data =
    url === '/generate/status'
      ? { done: deckDone, cardIds: deckDone ? ['a'] : [], lastError: null, topUpsLeft: 3 }
      : responses[url]
  const response = { data, status: failure ?? 200, statusText: '', headers: {}, config }
  if (failure) {
    throw new AxiosError('failed', AxiosError.ERR_BAD_RESPONSE, config, null, response)
  }
  return response
}

const TOASTS: Record<Failure, string> = {
  429: 'Too many requests — slow down',
  500: 'Server error, please try again',
  network: 'Network error',
}
const FAILURES: Failure[] = [429, 500, 'network']

const ACTIONS = [
  { name: "today's deck", path: '/generate/today', button: "Generate today's words", done: false },
  { name: 'a top-up', path: '/generate/more', button: 'Generate 5 more', done: true },
]

let toast: ReturnType<typeof vi.fn<(kind: ToastKind, message: string) => void>>

async function mountAndPress(button: string, breakAfterLoad: () => void) {
  const wrapper = mount(DashboardPage, {
    global: { plugins: [i18n], stubs: { LlmSetupCard: true } },
  })
  await flushPromises()
  breakAfterLoad()
  await wrapper
    .findAll('button')
    .find((b) => b.text() === button)!
    .trigger('click')
  await flushPromises()
  return wrapper
}

const errorToasts = () =>
  toast.mock.calls.filter(([kind]) => kind === 'error').map(([, message]) => message)

enableAutoUnmount(afterEach)

describe('DashboardPage generation error toasts', () => {
  const originalAdapter = useAxios().defaults.adapter

  beforeEach(() => {
    setActivePinia(createPinia())
    vi.spyOn(console, 'error').mockImplementation(() => {})
    i18n.global.locale.value = 'en'
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    useAxios().defaults.adapter = adapter
    deckDone = false
    failing = () => null
    toast = vi.fn<(kind: ToastKind, message: string) => void>()
    useUiStore().toast = toast
  })
  afterEach(() => {
    useAxios().defaults.adapter = originalAdapter
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  describe.each(ACTIONS)('$name', ({ path, button, done }) => {
    beforeEach(() => {
      deckDone = done
    })

    it.each(FAILURES)('toasts once when the request hits %s', async (failure) => {
      await mountAndPress(button, () => {
        failing = (url) => (url === path ? failure : null)
      })

      expect(errorToasts()).toEqual([TOASTS[failure]])
    })

    it.each(FAILURES)('toasts once when polling hits %s', async (failure) => {
      await mountAndPress(button, () => {
        failing = (url) => (url === '/generate/status' ? failure : null)
      })
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)

      expect(errorToasts()).toEqual([TOASTS[failure]])
    })

    it.each(FAILURES)('toasts once when everything hits %s', async (failure) => {
      await mountAndPress(button, () => {
        failing = () => failure
      })

      expect(errorToasts()).toEqual([TOASTS[failure]])
      expect(useUiStore().isBusy).toBe(false)
    })
  })
})
