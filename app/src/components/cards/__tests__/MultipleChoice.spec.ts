import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CardDto } from '@/types/domain'
import MultipleChoice from '../MultipleChoice.vue'

const card = (id: string, translation = `meaning-${id}`): CardDto => ({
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
  examples: [],
  state: null,
})

const mountChoice = (current: CardDto, distractors: CardDto[]) =>
  mount(MultipleChoice, {
    props: { card: current, distractors },
    global: { stubs: { AudioButton: true } },
  })

const labels = (wrapper: ReturnType<typeof mountChoice>) =>
  wrapper.findAll('li button').map((button) => button.text())

// What the cards store does when background prefetch fills in a card: same ids, new objects.
const refreshed = (cards: CardDto[]) => cards.map((c) => ({ ...c }))

describe('MultipleChoice options', () => {
  const distractors = [card('b'), card('c'), card('d')]

  beforeEach(() => {
    // Shuffling four options draws three numbers. The first shuffle reorders them and any
    // later one would put them back in input order, so a reshuffle always shows.
    vi.spyOn(Math, 'random')
      .mockReturnValue(0.999)
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(0)
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('keeps the order when the queue is refreshed during a question', async () => {
    const wrapper = mountChoice(card('a'), distractors)
    const before = labels(wrapper)

    await wrapper.setProps({ distractors: refreshed(distractors) })

    expect(labels(wrapper)).toEqual(before)
  })

  it('keeps the highlighted answer in place after the user has picked', async () => {
    const wrapper = mountChoice(card('a'), distractors)
    const before = labels(wrapper)
    await wrapper.findAll('li button')[0]?.trigger('click')

    await wrapper.setProps({ card: card('a'), distractors: refreshed(distractors) })

    expect(labels(wrapper)).toEqual(before)
    expect(wrapper.findAll('li button')[0]?.classes().join(' ')).toMatch(/border-(red|emerald)-500/)
  })

  it('shows a translation that arrives later without moving the option', async () => {
    const pending = [card('b', ''), card('c'), card('d')]
    const wrapper = mountChoice(card('a'), pending)
    const slot = labels(wrapper).indexOf('')

    await wrapper.setProps({ distractors: [card('b'), card('c'), card('d')] })

    expect(labels(wrapper)[slot]).toBe('meaning-b')
  })

  it('builds new options and clears the answer on the next card', async () => {
    const wrapper = mountChoice(card('a'), distractors)
    await wrapper.findAll('li button')[0]?.trigger('click')

    await wrapper.setProps({ card: card('e'), distractors: [card('f'), card('g'), card('h')] })

    expect(labels(wrapper).sort()).toEqual(['meaning-e', 'meaning-f', 'meaning-g', 'meaning-h'])
    expect(wrapper.findAll('li button:disabled')).toHaveLength(0)
  })
})

describe('MultipleChoice article', () => {
  it('shows the article the server sent with the card', () => {
    const wrapper = mountChoice({ ...card('a'), languageCode: 'fr', article: 'la' }, [])

    expect(wrapper.find('p.uppercase').text()).toBe('la')
  })

  it('shows nothing when the card has no article', () => {
    const wrapper = mountChoice(card('a'), [])

    expect(wrapper.find('p.uppercase').exists()).toBe(false)
  })
})
