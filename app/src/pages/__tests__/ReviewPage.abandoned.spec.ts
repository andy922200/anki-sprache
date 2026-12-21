import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { AxiosError, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as cardsApi from '@/api/cards.api'
import { useAxios } from '@/composables/useAxios'
import { i18n } from '@/i18n'
import { useCardsStore } from '@/stores/cards.store'
import { useUiStore } from '@/stores/ui.store'
import type { CardDto } from '@/types/domain'

const mocks = vi.hoisted(() => ({ query: {} as Record<string, string> }))
vi.mock('vue-router', () => ({
  useRoute: () => ({ query: mocks.query }),
  useRouter: () => ({ push: vi.fn() }),
}))

import ReviewPage from '../ReviewPage.vue'

// No examples yet, so opening the page asks for them.
const bareCard: CardDto = {
  id: 'a',
  languageCode: 'de',
  lemma: 'Haus',
  surfaceForm: null,
  partOfSpeech: null,
  gender: null,
  article: null,
  ipa: null,
  translation: '',
  cefrLevel: 'A1',
  audioUrl: null,
  examples: [],
  state: null,
}

interface PendingRequest {
  url: string
  succeed: (data: unknown) => Promise<void>
  // Without a status there is no response at all, as with a timeout.
  fail: (status?: number, message?: string) => Promise<void>
}

let requests: PendingRequest[] = []

const response = (
  config: InternalAxiosRequestConfig,
  status: number,
  data: unknown,
): AxiosResponse => ({ config, status, data, statusText: '', headers: {} })

// Only the network is faked: the real API modules and interceptors run.
useAxios().defaults.adapter = (config) =>
  new Promise((resolve, reject) => {
    requests.push({
      url: config.url ?? '',
      succeed: async (data) => {
        resolve(response(config, 200, data))
        await flushPromises()
      },
      fail: async (status, message) => {
        reject(
          status
            ? new AxiosError(
                'failed',
                'ERR_BAD_RESPONSE',
                config,
                {},
                response(config, status, { message }),
              )
            : new AxiosError('timeout', 'ECONNABORTED', config, {}),
        )
        await flushPromises()
      },
    })
  })

const toasts = () => useUiStore().toasts.map((toast) => toast.message)

async function openReview() {
  const wrapper = mount(ReviewPage, {
    global: { plugins: [i18n], stubs: { FlipCard: true, RatingButtons: true } },
  })
  await flushPromises()
  return wrapper
}

async function openWaitingForExamples() {
  const wrapper = await openReview()
  await requests[0]?.succeed([bareCard])
  expect(requests[1]?.url).toBe('/cards/a/examples/ensure')
  return wrapper
}

const failures = [
  { name: 'a timeout', status: undefined, toast: 'Network error' },
  { name: 'a 429', status: 429, toast: 'Too many requests — slow down' },
  { name: 'a 500', status: 500, toast: 'Server error, please try again' },
]

describe('ReviewPage requests that fail', () => {
  enableAutoUnmount(afterEach)

  beforeEach(() => {
    setActivePinia(createPinia())
    useCardsStore().reset()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    i18n.global.locale.value = 'en'
    mocks.query = {}
    requests = []
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it.each(failures)('says nothing when the examples hit $name after leaving', async (failure) => {
    const wrapper = await openWaitingForExamples()

    wrapper.unmount()
    await requests[1]?.fail(failure.status)

    expect(toasts()).toEqual([])
  })

  it.each(failures)('toasts once when the examples hit $name on the page', async (failure) => {
    await openWaitingForExamples()

    await requests[1]?.fail(failure.status)

    expect(toasts()).toEqual([failure.toast])
  })

  it.each(failures)('shows what the toast says when the examples hit $name', async (failure) => {
    const wrapper = await openWaitingForExamples()

    await requests[1]?.fail(failure.status)

    expect(wrapper.find('[role="alert"] p').text()).toBe(failure.toast)
  })

  it('still shows a readable flip card when the example service is unavailable', async () => {
    const wrapper = await openReview()
    await requests[0]?.succeed([{ ...bareCard, translation: 'house' }])
    await requests[1]?.fail(424, 'LLM_MATERIAL_UNAVAILABLE')
    expect(wrapper.find('flip-card-stub').exists()).toBe(true)
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  })

  it.each(failures)('says nothing when the due queue hits $name after leaving', async (failure) => {
    const wrapper = await openReview()

    wrapper.unmount()
    await requests[0]?.fail(failure.status)

    expect(toasts()).toEqual([])
  })

  it.each(failures)('toasts once when the due queue hits $name on the page', async (failure) => {
    await openReview()

    await requests[0]?.fail(failure.status)

    expect(toasts()).toEqual([failure.toast])
  })

  it('says nothing when the practice queue fails after leaving', async () => {
    mocks.query = { practice: 'true' }
    const wrapper = await openReview()
    expect(requests[0]?.url).toBe('/cards/today')

    wrapper.unmount()
    await requests[0]?.fail(500)

    expect(toasts()).toEqual([])
  })

  it('still tells a page that came back to wait for the same examples', async () => {
    const first = await openWaitingForExamples()
    first.unmount()
    const second = await openReview()
    expect(requests).toHaveLength(2)

    await requests[1]?.fail(500)

    expect(second.find('[role="alert"]').exists()).toBe(true)
    expect(toasts()).toEqual(['Server error, please try again'])
  })

  it('keeps an LLM error silent after leaving', async () => {
    const wrapper = await openWaitingForExamples()

    wrapper.unmount()
    await requests[1]?.fail(424, 'LLM_RATE_LIMITED:OPENAI')

    expect(toasts()).toEqual([])
  })

  // The dashboard calls these directly and relies on the global toast.
  it.each([cardsApi.getDue, cardsApi.getToday])(
    'leaves the global toast on for other callers of %o',
    async (call) => {
      const result = expect(call()).rejects.toThrow()
      await flushPromises()

      await requests[0]?.fail(500)

      await result
      expect(toasts()).toEqual(['Server error, please try again'])
    },
  )
})
