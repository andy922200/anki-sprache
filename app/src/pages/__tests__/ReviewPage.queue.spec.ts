import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import RatingButtons from '@/components/cards/RatingButtons.vue'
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

// A queue request that stays on its way until the test settles it.
function pendingQueue() {
  let resolve: (queue: CardDto[]) => void = () => {}
  let reject: (error: Error) => void = () => {}
  const promise = new Promise<CardDto[]>((res, rej) => {
    resolve = res
    reject = rej
  })
  return {
    promise,
    arrive: async (...ids: string[]) => {
      resolve(ids.map(ready))
      await flushPromises()
    },
    fail: async () => {
      reject(new Error('network'))
      await flushPromises()
    },
  }
}

async function openReview(query: Record<string, string> = {}) {
  mocks.query = query
  const wrapper = mount(ReviewPage, {
    global: { plugins: [i18n], stubs: { FlipCard: true, RatingButtons: true } },
  })
  await flushPromises()
  return wrapper
}

async function rate(wrapper: Awaited<ReturnType<typeof openReview>>) {
  wrapper.findComponent(RatingButtons).vm.$emit('rate', 'GOOD')
  await flushPromises()
}

const ratedIds = () => mocks.postReview.mock.calls.map(([input]) => input.cardId)

describe('ReviewPage queue requests left behind', () => {
  enableAutoUnmount(afterEach)

  beforeEach(() => {
    setActivePinia(createPinia())
    useCardsStore().reset()
    vi.resetAllMocks()
    i18n.global.locale.value = 'en'
  })

  // Leaves while the first request is on its way, then opens the page again.
  async function leaveAndComeBack() {
    const [older, newer] = [pendingQueue(), pendingQueue()]
    mocks.getDue.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise)
    const first = await openReview()
    first.unmount()
    return { older, newer, wrapper: await openReview() }
  }

  it('keeps loading when the abandoned request fails first', async () => {
    const { older, wrapper } = await leaveAndComeBack()

    await older.fail()

    expect(wrapper.text()).toContain('Loading')
    expect(wrapper.text()).not.toContain('Round complete')
  })

  it('waits for its own request when the abandoned one succeeds first', async () => {
    const { older, newer, wrapper } = await leaveAndComeBack()

    await older.arrive('d1', 'd2')
    expect(wrapper.findComponent(RatingButtons).exists()).toBe(false)
    await newer.arrive('d1', 'd2')
    await rate(wrapper)

    expect(ratedIds()).toEqual(['d1'])
    expect(useCardsStore().CURRENT?.id).toBe('d2')
  })

  it('does not rewind the queue when the abandoned request arrives last', async () => {
    const { older, newer, wrapper } = await leaveAndComeBack()
    await newer.arrive('d1', 'd2')
    await rate(wrapper)

    await older.arrive('d1', 'd2')

    expect(useCardsStore().CURRENT?.id).toBe('d2')
  })

  it('ignores practice cards that arrive after switching to formal review', async () => {
    const [practice, due] = [pendingQueue(), pendingQueue()]
    mocks.getToday.mockReturnValue(practice.promise)
    mocks.getDue.mockReturnValue(due.promise)
    const first = await openReview({ practice: 'true' })
    first.unmount()
    const wrapper = await openReview()

    await due.arrive('d1')
    await practice.arrive('p1')

    expect(wrapper.text()).not.toContain('Practice mode')
    expect(useCardsStore().CURRENT?.id).toBe('d1')
  })

  it('shows the formal queue it already has while abandoned practice cards are on their way', async () => {
    const practice = pendingQueue()
    mocks.getDue.mockResolvedValue([ready('d1')])
    mocks.getToday.mockReturnValue(practice.promise)
    const formal = await openReview()
    formal.unmount()
    const abandoned = await openReview({ practice: 'true' })
    abandoned.unmount()

    const wrapper = await openReview()
    expect(wrapper.text()).toContain('1 remaining')
    await practice.arrive('p1')

    expect(wrapper.text()).not.toContain('Practice mode')
    expect(useCardsStore().CURRENT?.id).toBe('d1')
  })

  it('drops a response requested before a reset', async () => {
    const due = pendingQueue()
    mocks.getDue.mockReturnValue(due.promise)
    const cards = useCardsStore()
    const load = cards.loadDue()

    cards.reset()
    await due.arrive('d1')
    await load

    expect(cards.queue).toEqual([])
    expect(cards.loading).toBe(false)
  })
})
