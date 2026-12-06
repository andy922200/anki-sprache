import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import FlipCard from '@/components/cards/FlipCard.vue'
import { i18n } from '@/i18n'
import type { CardDto, LogbookPage as LogbookPageDto, ReviewLogEntry } from '@/types/domain'

const mocks = vi.hoisted(() => ({
  getLogbook: vi.fn(),
  getCard: vi.fn(),
}))
vi.mock('@/api/reviews.api', () => ({ getLogbook: mocks.getLogbook }))
vi.mock('@/api/cards.api', () => ({ getCard: mocks.getCard }))

import LogbookPage from '../LogbookPage.vue'

const entry: ReviewLogEntry = {
  id: 'r1',
  cardId: 'a',
  lemma: 'Haus',
  translation: 'house',
  rating: 'GOOD',
  mode: 'FLIP',
  durationMs: null,
  reviewedAt: '2026-12-01T00:00:00.000Z',
  stateBefore: 'NEW',
  stateAfter: 'LEARNING',
}

const onePage: LogbookPageDto = { entries: [entry], nextCursor: null }

const pageOf = (lemma: string): LogbookPageDto => ({
  entries: [{ ...entry, id: lemma, lemma }],
  nextCursor: null,
})

const card: CardDto = {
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
  examples: [],
  state: null,
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {}
  let reject: (reason: Error) => void = () => {}
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function openLogbook() {
  const wrapper = mount(LogbookPage, {
    global: { plugins: [i18n], stubs: { FlipCard: true } },
  })
  await flushPromises()
  return wrapper
}

type Logbook = Awaited<ReturnType<typeof openLogbook>>

const findButton = (wrapper: Logbook, text: string) =>
  wrapper.findAll('button').find((button) => button.text() === text)

async function clickButton(wrapper: Logbook, text: string) {
  await findButton(wrapper, text)?.trigger('click')
  await flushPromises()
}

async function filterByAgain(wrapper: Logbook) {
  await wrapper.find('select').setValue('AGAIN')
  await flushPromises()
}

async function openFirstEntry(wrapper: Logbook) {
  await wrapper.find('li').trigger('click')
  await flushPromises()
}

const previewedId = (wrapper: Logbook) => {
  const preview = wrapper.findComponent(FlipCard)
  return preview.exists() ? preview.props('card').id : null
}

async function reopenFirstEntry(wrapper: Logbook) {
  await openFirstEntry(wrapper)
  await clickButton(wrapper, 'Close')
  await openFirstEntry(wrapper)
}

const isDialogOpen = (wrapper: Logbook) => wrapper.find('dialog').element.open

enableAutoUnmount(afterEach)

describe('LogbookPage loading', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    i18n.global.locale.value = 'en'
  })

  it('shows loading, not the empty message, while the first page is on its way', async () => {
    mocks.getLogbook.mockReturnValue(new Promise<LogbookPageDto>(() => {}))

    const wrapper = await openLogbook()

    expect(wrapper.text()).not.toContain('No reviews yet.')
    expect(wrapper.text()).toContain('Loading')
  })

  it('shows the empty message when there are no reviews', async () => {
    mocks.getLogbook.mockResolvedValue({ entries: [], nextCursor: null })

    const wrapper = await openLogbook()

    expect(wrapper.text()).toContain('No reviews yet.')
  })

  it('offers a retry when the first page fails', async () => {
    mocks.getLogbook.mockRejectedValue(new Error('network'))

    const wrapper = await openLogbook()

    expect(wrapper.text()).not.toContain('No reviews yet.')
    expect(wrapper.find('[role="alert"]').text()).toContain('Failed to load logbook')
    expect(findButton(wrapper, 'Retry')).toBeDefined()
  })

  it('shows the reviews after a successful retry', async () => {
    mocks.getLogbook.mockRejectedValueOnce(new Error('network')).mockResolvedValue(onePage)
    const wrapper = await openLogbook()

    await clickButton(wrapper, 'Retry')

    expect(wrapper.text()).toContain('Haus')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  })

  it('keeps the listed reviews when loading more fails, and can try again', async () => {
    mocks.getLogbook
      .mockResolvedValueOnce({ entries: [entry], nextCursor: 'next' })
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValue({ entries: [{ ...entry, id: 'r2', lemma: 'Baum' }], nextCursor: null })
    const wrapper = await openLogbook()

    await clickButton(wrapper, 'Load more')
    expect(wrapper.text()).toContain('Haus')
    expect(wrapper.find('[role="alert"]').text()).toContain('Failed to load logbook')

    await clickButton(wrapper, 'Load more')
    expect(wrapper.text()).toContain('Haus')
    expect(wrapper.text()).toContain('Baum')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  })

  it('drops the previous list when a filter change fails', async () => {
    mocks.getLogbook
      .mockResolvedValueOnce({ entries: [entry], nextCursor: 'next' })
      .mockRejectedValue(new Error('network'))
    const wrapper = await openLogbook()

    await filterByAgain(wrapper)

    expect(wrapper.text()).not.toContain('Haus')
    expect(findButton(wrapper, 'Load more')).toBeUndefined()
    expect(findButton(wrapper, 'Retry')).toBeDefined()
  })

  it('ignores the failure of a request that a newer filter replaced', async () => {
    const slow = deferred<LogbookPageDto>()
    mocks.getLogbook.mockReturnValueOnce(slow.promise).mockResolvedValue(onePage)
    const wrapper = await openLogbook()
    await filterByAgain(wrapper)

    slow.reject(new Error('timeout'))
    await flushPromises()

    expect(wrapper.text()).toContain('Haus')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  })

  it('ignores a late result from a filter that was replaced', async () => {
    const slow = deferred<LogbookPageDto>()
    mocks.getLogbook.mockReturnValueOnce(slow.promise).mockResolvedValue(pageOf('Baum'))
    const wrapper = await openLogbook()
    await filterByAgain(wrapper)

    slow.resolve(pageOf('Haus'))
    await flushPromises()

    expect(wrapper.text()).toContain('Baum')
    expect(wrapper.text()).not.toContain('Haus')
  })

  it('does not append a late "load more" to a newer filter', async () => {
    const slow = deferred<LogbookPageDto>()
    mocks.getLogbook
      .mockResolvedValueOnce({ entries: [entry], nextCursor: 'next' })
      .mockReturnValueOnce(slow.promise)
      .mockResolvedValue(pageOf('Baum'))
    const wrapper = await openLogbook()
    await clickButton(wrapper, 'Load more')
    await filterByAgain(wrapper)

    slow.resolve(pageOf('Hund'))
    await flushPromises()

    expect(wrapper.text()).toContain('Baum')
    expect(wrapper.text()).not.toContain('Hund')
  })
})

describe('LogbookPage card preview', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    i18n.global.locale.value = 'en'
    mocks.getLogbook.mockResolvedValue(onePage)
  })

  it('closes the dialog and releases scrolling when the card fails to load', async () => {
    mocks.getCard.mockRejectedValue(new Error('network'))
    const wrapper = await openLogbook()

    await openFirstEntry(wrapper)

    expect(isDialogOpen(wrapper)).toBe(false)
    expect(document.body.style.overflow).toBe('')
  })

  it('leaves a reopened preview alone when the earlier request fails', async () => {
    const slow = deferred<CardDto>()
    mocks.getCard.mockReturnValueOnce(slow.promise).mockReturnValue(new Promise(() => {}))
    const wrapper = await openLogbook()
    await reopenFirstEntry(wrapper)

    slow.reject(new Error('timeout'))
    await flushPromises()

    expect(isDialogOpen(wrapper)).toBe(true)
    expect(wrapper.find('dialog').text()).toContain('Loading')
  })

  it('keeps waiting for the reopened preview when the earlier card arrives first', async () => {
    const slow = deferred<CardDto>()
    mocks.getCard.mockReturnValueOnce(slow.promise).mockReturnValue(new Promise(() => {}))
    const wrapper = await openLogbook()
    await reopenFirstEntry(wrapper)

    slow.resolve(card)
    await flushPromises()

    expect(previewedId(wrapper)).toBeNull()
    expect(wrapper.find('dialog').text()).toContain('Loading')
  })

  it('does not replace the shown card with an earlier one that arrives late', async () => {
    const slow = deferred<CardDto>()
    mocks.getCard.mockReturnValueOnce(slow.promise).mockResolvedValue({ ...card, id: 'b' })
    const wrapper = await openLogbook()
    await reopenFirstEntry(wrapper)

    slow.resolve(card)
    await flushPromises()

    expect(previewedId(wrapper)).toBe('b')
  })
})
