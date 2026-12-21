import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { i18n } from '@/i18n'
import { useCardsStore } from '@/stores/cards.store'
import { useUiStore } from '@/stores/ui.store'
import RatingButtons from '@/components/cards/RatingButtons.vue'
import type { CardDto } from '@/types/domain'

const mocks = vi.hoisted(() => ({
  query: { mode: 'choice' } as Record<string, string>,
  getDue: vi.fn(),
  ensureExamples: vi.fn(),
  postReview: vi.fn(),
}))
vi.mock('vue-router', () => ({
  useRoute: () => ({ query: mocks.query }),
  useRouter: () => ({ push: vi.fn() }),
}))
vi.mock('@/api/cards.api', () => ({
  getDue: mocks.getDue,
  ensureExamples: mocks.ensureExamples,
}))
vi.mock('@/api/reviews.api', () => ({ postReview: mocks.postReview }))

import ReviewPage from '../ReviewPage.vue'

const ready = (id: string, translation = `meaning-${id}`): CardDto => ({
  id,
  languageCode: 'de',
  lemma: `lemma-${id}`,
  surfaceForm: null,
  partOfSpeech: null,
  gender: null,
  article: null,
  ipa: null,
  translation,
  cefrLevel: 'A1',
  audioUrl: null,
  examples: [{ id: `e-${id}`, text: 'x', translation: 'y', audioUrl: null, orderIndex: 0 }],
  state: null,
})

// What a card looks like right after the native language was changed.
const untranslated = (id: string): CardDto => ({ ...ready(id, ''), examples: [] })

interface EnsureRequest {
  id: string
  succeed: (translation?: string) => Promise<void>
  fail: () => Promise<void>
}

// Every call to the LLM-backed endpoint, left open until the test settles it.
let requests: EnsureRequest[] = []

const requestedIds = () => requests.map((r) => r.id)

// The latest request for that card: a retry opens a second one.
async function finish(id: string) {
  await [...requests]
    .reverse()
    .find((r) => r.id === id)
    ?.succeed()
}

const mountReview = () =>
  mount(ReviewPage, {
    global: { plugins: [i18n], stubs: { FlipCard: true, RatingButtons: true, AudioButton: true } },
  })

async function openReview() {
  const wrapper = mountReview()
  await flushPromises()
  return wrapper
}

const options = (wrapper: ReturnType<typeof mountReview>) =>
  wrapper
    .findAll('li button')
    .map((button) => button.text())
    .sort()

const isPreparing = (wrapper: ReturnType<typeof mountReview>) =>
  wrapper.text().includes('Preparing example sentences')

const queueOf = (...ids: string[]) => [ready('a'), ...ids.map(untranslated)]

describe('ReviewPage multiple choice distractors', () => {
  enableAutoUnmount(afterEach)

  beforeEach(() => {
    setActivePinia(createPinia())
    // Also drops anything the store still holds from the previous test.
    useCardsStore().reset()
    vi.clearAllMocks()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    i18n.global.locale.value = 'en'
    mocks.query = { mode: 'choice' }
    requests = []
    mocks.ensureExamples.mockImplementation(
      (id: string) =>
        new Promise<CardDto>((resolve, reject) => {
          requests.push({
            id,
            succeed: async (translation) => {
              resolve(ready(id, translation))
              await flushPromises()
            },
            fail: async () => {
              reject({
                isAxiosError: true,
                response: { status: 424, data: { message: 'LLM_RATE_LIMITED:OPENAI' } },
              })
              await flushPromises()
            },
          })
        }),
    )
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('falls back to a flip card when there are not enough existing distractors', async () => {
    mocks.getDue.mockResolvedValue(queueOf('b', 'c', 'd', 'e', 'f'))
    const wrapper = await openReview()
    expect(options(wrapper)).toEqual([])
    expect(wrapper.find('flip-card-stub').exists()).toBe(true)
    expect(isPreparing(wrapper)).toBe(false)
    expect(requestedIds()).toEqual([])
  })

  it('offers translated cards only, without extra requests when there are enough', async () => {
    mocks.getDue.mockResolvedValue([
      ready('a'),
      untranslated('b'),
      untranslated('c'),
      ready('d'),
      ready('e'),
      ready('f'),
    ])
    const wrapper = await openReview()

    expect(options(wrapper)).toEqual(['meaning-a', 'meaning-d', 'meaning-e', 'meaning-f'])
    expect(requestedIds()).toEqual([])
  })

  it('does not fill distractors in flip mode', async () => {
    mocks.query = {}
    mocks.getDue.mockResolvedValue(queueOf('b', 'c', 'd', 'e'))
    await openReview()
    expect(requestedIds()).toEqual([])
  })

  it('stops asking the LLM once the page is left', async () => {
    mocks.getDue.mockResolvedValue([untranslated('a'), ready('b'), ready('c'), ready('d')])
    const wrapper = await openReview()

    wrapper.unmount()
    await finish('a')

    expect(requestedIds()).toEqual(['a'])
  })

  it('does not start preparing if left while the queue is loading', async () => {
    mocks.getDue.mockResolvedValue([untranslated('a'), untranslated('b')])
    const wrapper = mountReview()

    wrapper.unmount()
    await flushPromises()

    expect(requestedIds()).toEqual([])
  })

  it('does not start preparing if left while a rating is being saved', async () => {
    let saved: () => void = () => {}
    mocks.postReview.mockReturnValue(new Promise<void>((resolve) => (saved = resolve)))
    mocks.query = {}
    mocks.getDue.mockResolvedValue([ready('a'), ready('b'), ready('c'), untranslated('d')])
    const wrapper = await openReview()

    window.dispatchEvent(new KeyboardEvent('keydown', { key: '3' }))
    wrapper.unmount()
    saved()
    await flushPromises()

    expect(requestedIds()).toEqual([])
  })

  it('waits for the request still in flight after leaving and coming back', async () => {
    mocks.getDue.mockResolvedValue([untranslated('a'), ready('b'), ready('c'), ready('d')])
    const first = await openReview()
    first.unmount()

    const wrapper = await openReview()

    expect(requestedIds()).toEqual(['a'])
    expect(isPreparing(wrapper)).toBe(true)
    await finish('a')
    expect(options(wrapper)).toEqual(['meaning-a', 'meaning-b', 'meaning-c', 'meaning-d'])
    expect(requestedIds()).toEqual(['a'])
  })

  it('ignores a failure that arrives after the page is left', async () => {
    mocks.getDue.mockResolvedValue([untranslated('a'), ready('b'), ready('c'), ready('d')])
    const wrapper = await openReview()

    wrapper.unmount()
    await requests[0]?.fail()

    expect(useCardsStore().llmErrorKey).toBeNull()
    expect(useCardsStore().ensuring).toBe(false)
    expect(useUiStore().toasts).toHaveLength(0)
  })

  it('offers retry or skip when the current card cannot be read', async () => {
    mocks.getDue.mockResolvedValue([untranslated('a'), ready('b'), ready('c'), ready('d')])
    const wrapper = await openReview()
    await requests[0]?.fail()
    expect(wrapper.find('[role="alert"]').exists()).toBe(true)

    await wrapper.find('[role="alert"] button').trigger('click')
    await flushPromises()
    await finish('a')

    expect(options(wrapper)).toEqual(['meaning-a', 'meaning-b', 'meaning-c', 'meaning-d'])
  })

  it('does not interrupt an answered question or fetch upcoming examples', async () => {
    mocks.getDue.mockResolvedValue([
      ready('a'),
      { ...ready('b'), examples: [] },
      ready('c'),
      ready('d'),
    ])
    const wrapper = mount(ReviewPage, {
      global: { plugins: [i18n], stubs: { AudioButton: true } },
    })
    await flushPromises()
    await wrapper.find('li button').trigger('click')
    expect(wrapper.findComponent(RatingButtons).exists()).toBe(true)
    expect(requestedIds()).toEqual([])
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  })

  it('skips an unusable card without saving a review', async () => {
    mocks.getDue.mockResolvedValue([untranslated('a'), ready('b')])
    const wrapper = await openReview()
    await requests[0]?.fail()
    const skip = wrapper
      .findAll('[role="alert"] button')
      .find((button) => button.text() === 'Skip card')
    expect(skip).toBeDefined()
    await skip?.trigger('click')
    await flushPromises()
    expect(useCardsStore().CURRENT?.id).toBe('b')
    expect(mocks.postReview).not.toHaveBeenCalled()
  })

  it('does not let an old-language response into a queue loaded after a reset', async () => {
    mocks.getDue.mockResolvedValueOnce([untranslated('a')])
    const first = await openReview()
    first.unmount()
    // Saving a different native language in settings does this.
    useCardsStore().reset()

    mocks.getDue.mockResolvedValueOnce([untranslated('a')])
    await openReview()
    expect(requestedIds()).toEqual(['a', 'a'])
    await requests[1]?.succeed('new language')
    await requests[0]?.succeed('old language')

    expect(useCardsStore().CURRENT?.translation).toBe('new language')
  })
})
