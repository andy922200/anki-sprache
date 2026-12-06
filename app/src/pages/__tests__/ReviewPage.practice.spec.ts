import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { i18n } from '@/i18n'
import { useCardsStore } from '@/stores/cards.store'
import type { CardDto } from '@/types/domain'

const mocks = vi.hoisted(() => ({
  query: {} as Record<string, string>,
  getDue: vi.fn(),
  getToday: vi.fn(),
  postReview: vi.fn(),
}))
vi.mock('vue-router', () => ({
  useRoute: () => ({ query: mocks.query }),
  useRouter: () => ({ push: vi.fn() }),
}))
vi.mock('@/api/cards.api', () => ({ getDue: mocks.getDue, getToday: mocks.getToday }))
vi.mock('@/api/reviews.api', () => ({ postReview: mocks.postReview }))

import ReviewPage from '../ReviewPage.vue'

const ready = (id: string): CardDto => ({
  id,
  languageCode: 'de',
  lemma: `lemma-${id}`,
  surfaceForm: null,
  partOfSpeech: null,
  gender: null,
  article: null,
  ipa: null,
  translation: `meaning-${id}`,
  cefrLevel: 'A1',
  audioUrl: null,
  examples: [{ id: `e-${id}`, text: 'x', translation: 'y', audioUrl: null, orderIndex: 0 }],
  state: null,
})

async function openReview(query: Record<string, string> = {}) {
  mocks.query = query
  const wrapper = mount(ReviewPage, {
    global: { plugins: [i18n], stubs: { FlipCard: true, RatingButtons: true } },
  })
  await flushPromises()
  return wrapper
}

const openPractice = () => openReview({ practice: 'true' })

async function rate() {
  window.dispatchEvent(new KeyboardEvent('keydown', { key: '3' }))
  await flushPromises()
}

const ratedIds = () => mocks.postReview.mock.calls.map(([input]) => input.cardId)

describe('ReviewPage moving between practice and formal review', () => {
  enableAutoUnmount(afterEach)

  beforeEach(() => {
    setActivePinia(createPinia())
    useCardsStore().reset()
    // Also drops one-off failures a test queued but never used.
    vi.resetAllMocks()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    i18n.global.locale.value = 'en'
    mocks.getToday.mockResolvedValue([ready('p1'), ready('p2'), ready('p3')])
    mocks.getDue.mockResolvedValue([ready('d1'), ready('d2')])
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('loads the due cards after practice was left halfway', async () => {
    const practice = await openPractice()
    await rate()
    practice.unmount()

    const formal = await openReview()
    expect(formal.text()).not.toContain('Practice mode')
    await rate()

    expect(ratedIds()).toEqual(['d1'])
  })

  it('never rates practice cards when loading the due cards fails after practice', async () => {
    const practice = await openPractice()
    practice.unmount()
    mocks.getDue.mockRejectedValueOnce(new Error('network'))

    const formal = await openReview()
    await formal.find('[role="alert"] button').trigger('click')
    await flushPromises()
    await rate()

    expect(ratedIds()).toEqual(['d1'])
  })

  it('keeps saving the formal queue after practice failed to load', async () => {
    const first = await openReview()
    first.unmount()
    mocks.getToday.mockRejectedValueOnce(new Error('network'))
    const practice = await openPractice()
    practice.unmount()

    const formal = await openReview()
    expect(formal.text()).not.toContain('Practice mode')
    await rate()

    expect(ratedIds()).toEqual(['d1'])
  })

  it('resumes a formal review left halfway without loading again', async () => {
    const first = await openReview()
    await rate()
    first.unmount()

    await openReview()
    await rate()

    expect(mocks.getDue).toHaveBeenCalledTimes(1)
    expect(ratedIds()).toEqual(['d1', 'd2'])
  })
})
