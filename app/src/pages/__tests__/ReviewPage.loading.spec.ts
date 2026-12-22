import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { i18n } from '@/i18n'
import { useCardsStore } from '@/stores/cards.store'
import type { CardDto } from '@/types/domain'

const mocks = vi.hoisted(() => ({
  getDue: vi.fn(),
  postReview: vi.fn(),
}))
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

async function openReview() {
  const wrapper = mount(ReviewPage, {
    global: { plugins: [i18n], stubs: { FlipCard: true, RatingButtons: true } },
  })
  await flushPromises()
  return wrapper
}

const retryButton = (wrapper: Awaited<ReturnType<typeof openReview>>) =>
  wrapper.findAll('button').find((button) => button.text() === 'Retry')

describe('ReviewPage queue loading', () => {
  enableAutoUnmount(afterEach)

  beforeEach(() => {
    setActivePinia(createPinia())
    useCardsStore().reset()
    vi.clearAllMocks()
    i18n.global.locale.value = 'en'
  })

  it('shows loading, not the finished screen, while the queue is on its way', async () => {
    mocks.getDue.mockReturnValue(new Promise<CardDto[]>(() => {}))

    const wrapper = await openReview()

    expect(wrapper.text()).not.toContain('Round complete')
    expect(wrapper.text()).toContain('Loading')
  })

  it('offers a retry when the queue fails to load', async () => {
    mocks.getDue.mockRejectedValue(new Error('network'))

    const wrapper = await openReview()

    expect(wrapper.text()).not.toContain('Round complete')
    expect(wrapper.find('[role="alert"]').text()).toContain('Failed to load cards')
    expect(retryButton(wrapper)).toBeDefined()
  })

  it('shows the card and accepts rating keys after a successful retry', async () => {
    mocks.getDue.mockRejectedValueOnce(new Error('network')).mockResolvedValue([readyCard])
    const wrapper = await openReview()

    await retryButton(wrapper)?.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('1 remaining')

    window.dispatchEvent(new KeyboardEvent('keydown', { key: '3' }))
    await flushPromises()

    expect(mocks.postReview).toHaveBeenCalledTimes(1)
    expect(mocks.postReview).toHaveBeenCalledWith(
      expect.objectContaining({ cardId: 'a', rating: 'GOOD' }),
    )
  })

  it('shows the finished screen when nothing is due', async () => {
    mocks.getDue.mockResolvedValue([])

    const wrapper = await openReview()

    expect(wrapper.text()).toContain('Round complete')
  })
})
