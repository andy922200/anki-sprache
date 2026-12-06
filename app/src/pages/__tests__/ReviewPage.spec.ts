import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { i18n } from '@/i18n'
import { useCardsStore } from '@/stores/cards.store'
import type { CardDto } from '@/types/domain'

const mocks = vi.hoisted(() => ({
  getDue: vi.fn(),
  ensureExamples: vi.fn(),
  postReview: vi.fn(),
}))
vi.mock('vue-router', () => ({
  useRoute: () => ({ query: {} }),
  useRouter: () => ({ push: vi.fn() }),
}))
vi.mock('@/api/cards.api', () => ({
  getDue: mocks.getDue,
  ensureExamples: mocks.ensureExamples,
}))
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

// No examples yet, so the page has to wait for the LLM before the card is ready.
const bareCard: CardDto = { ...readyCard, id: 'b', examples: [] }

function deferred<T>() {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

const mountReview = () =>
  mount(ReviewPage, {
    global: { plugins: [i18n], stubs: { FlipCard: true, RatingButtons: true } },
  })

async function pressRatingKey() {
  window.dispatchEvent(new KeyboardEvent('keydown', { key: '3' }))
  await flushPromises()
}

// A failed assertion must not leave its keyboard listener behind for the next case.
enableAutoUnmount(afterEach)

describe('ReviewPage keyboard shortcuts', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    useCardsStore().reset()
    vi.clearAllMocks()
    i18n.global.locale.value = 'en'
  })

  it('rates the current card while the page is open', async () => {
    mocks.getDue.mockResolvedValue([readyCard])
    const wrapper = mountReview()
    await flushPromises()

    await pressRatingKey()

    expect(mocks.postReview).toHaveBeenCalledTimes(1)
    expect(mocks.postReview).toHaveBeenCalledWith(
      expect.objectContaining({ cardId: 'a', rating: 'GOOD' }),
    )
    wrapper.unmount()
  })

  it('stops listening once a loaded page is left', async () => {
    mocks.getDue.mockResolvedValue([readyCard])
    const wrapper = mountReview()
    await flushPromises()

    wrapper.unmount()
    await pressRatingKey()

    expect(mocks.postReview).not.toHaveBeenCalled()
  })

  it('does not rate after leaving while the due queue is still loading', async () => {
    const due = deferred<CardDto[]>()
    mocks.getDue.mockReturnValue(due.promise)
    const wrapper = mountReview()

    wrapper.unmount()
    due.resolve([readyCard])
    await flushPromises()
    await pressRatingKey()

    expect(mocks.postReview).not.toHaveBeenCalled()
  })

  it('does not rate after leaving while examples are still being prepared', async () => {
    const examples = deferred<CardDto>()
    mocks.getDue.mockResolvedValue([bareCard])
    mocks.ensureExamples.mockReturnValue(examples.promise)
    const wrapper = mountReview()
    await flushPromises()
    expect(mocks.ensureExamples).toHaveBeenCalledWith('b')

    wrapper.unmount()
    examples.resolve({ ...readyCard, id: 'b' })
    await flushPromises()
    await pressRatingKey()

    expect(mocks.postReview).not.toHaveBeenCalled()
  })

  it('reviews a card only once when rated again while saving', async () => {
    const saving = deferred<void>()
    mocks.getDue.mockResolvedValue([
      readyCard,
      { ...readyCard, id: 'c' },
      { ...readyCard, id: 'd' },
    ])
    mocks.postReview.mockReturnValue(saving.promise)
    mountReview()
    await flushPromises()

    await pressRatingKey()
    await pressRatingKey()
    saving.resolve()
    await flushPromises()

    expect(mocks.postReview).toHaveBeenCalledTimes(1)
    expect(useCardsStore().CURRENT?.id).toBe('c')
  })

  it('ignores the auto-repeat of a held rating key', async () => {
    mocks.getDue.mockResolvedValue([readyCard])
    mountReview()
    await flushPromises()

    window.dispatchEvent(new KeyboardEvent('keydown', { key: '3', repeat: true }))
    await flushPromises()

    expect(mocks.postReview).not.toHaveBeenCalled()
  })

  it('accepts another rating after a save fails', async () => {
    mocks.getDue.mockResolvedValue([readyCard])
    mocks.postReview.mockRejectedValueOnce(new Error('offline'))
    mountReview()
    await flushPromises()

    await pressRatingKey()
    await pressRatingKey()

    expect(mocks.postReview).toHaveBeenCalledTimes(2)
  })
})
