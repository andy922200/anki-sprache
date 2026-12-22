import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { i18n } from '@/i18n'
import { useCardsStore } from '@/stores/cards.store'
import type { CardDto } from '@/types/domain'

const mocks = vi.hoisted(() => ({ getDue: vi.fn(), postReview: vi.fn() }))
vi.mock('vue-router', () => ({
  useRoute: () => ({ query: {} }),
  useRouter: () => ({ push: vi.fn() }),
}))
vi.mock('@/api/cards.api', () => ({ getDue: mocks.getDue }))
vi.mock('@/api/reviews.api', () => ({ postReview: mocks.postReview }))

import ReviewPage from '../ReviewPage.vue'

const readyCard: CardDto = {
  id: 'a',
  languageCode: 'de',
  lemma: 'Haus',
  surfaceForm: null,
  partOfSpeech: null,
  gender: null,
  article: null,
  ipa: null,
  translation: 'house',
  cefrLevel: 'A1',
  audioUrl: null,
  examples: [
    { id: 'e1', text: 'Das Haus.', translation: 'The house.', audioUrl: null, orderIndex: 0 },
  ],
  state: null,
}

enableAutoUnmount(afterEach)

describe('ReviewPage flip keys', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    useCardsStore().reset()
    vi.clearAllMocks()
    mocks.getDue.mockResolvedValue([readyCard])
    document.body.innerHTML = ''
  })

  const openReview = async () => {
    const wrapper = mount(ReviewPage, {
      attachTo: document.body,
      global: { plugins: [i18n], stubs: { AudioButton: true } },
    })
    await flushPromises()
    return wrapper
  }

  const press = async (target: EventTarget, key: string) => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    await flushPromises()
  }

  it.each([' ', 'Enter'])('flips with %j while nothing on the page has focus', async (key) => {
    const wrapper = await openReview()

    await press(document.body, key)

    expect(wrapper.get('.flip-card').classes()).toContain('is-flipped')
  })

  it('flips once when the card itself has focus', async () => {
    const wrapper = await openReview()

    await press(wrapper.get('.flip-card').element, ' ')

    expect(wrapper.get('.flip-card').classes()).toContain('is-flipped')
  })

  it('leaves space to a focused button', async () => {
    const wrapper = await openReview()
    const rating = wrapper.findAll('button').at(-1)!

    await press(rating.element, ' ')

    expect(wrapper.get('.flip-card').classes()).not.toContain('is-flipped')
  })
})
