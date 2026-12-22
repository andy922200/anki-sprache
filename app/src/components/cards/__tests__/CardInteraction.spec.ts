import { enableAutoUnmount, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { i18n } from '@/i18n'
import type { CardDto } from '@/types/domain'
import AudioButton from '../AudioButton.vue'
import FlipCard from '../FlipCard.vue'
import MultipleChoice from '../MultipleChoice.vue'
import RatingButtons from '../RatingButtons.vue'

const card = (id: string): CardDto => ({
  id,
  languageCode: 'pt-PT',
  lemma: `lemma-${id}`,
  surfaceForm: null,
  partOfSpeech: null,
  gender: null,
  article: null,
  ipa: null,
  translation: `meaning-${id}`,
  cefrLevel: 'A1',
  audioUrl: null,
  examples: [],
  state: null,
})

enableAutoUnmount(afterEach)
afterEach(() => {
  vi.restoreAllMocks()
  window.getSelection()?.removeAllRanges()
})

const mountChoice = () =>
  mount(MultipleChoice, {
    props: { card: card('a'), distractors: ['b', 'c', 'd', 'e', 'f', 'g'].map(card) },
    global: { stubs: { AudioButton: true } },
  })

describe('MultipleChoice answers', () => {
  it('draws the wrong answers from every candidate, not only the first three', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)

    const labels = mountChoice()
      .findAll('li button')
      .map((button) => button.text())

    expect(labels).toHaveLength(4)
    expect(labels).toContain('meaning-a')
    expect(labels.sort()).not.toEqual(['meaning-a', 'meaning-b', 'meaning-c', 'meaning-d'])
  })

  it('reveals the right answer after a wrong pick', async () => {
    const wrapper = mountChoice()
    const buttons = wrapper.findAll('li button')
    const wrong = buttons.find((button) => button.text() !== 'meaning-a')!

    await wrong.trigger('click')

    expect(wrong.classes()).toContain('border-red-500')
    const right = buttons.find((button) => button.text() === 'meaning-a')!
    expect(right.classes()).toContain('border-emerald-500')
  })
})

const mountFlip = () =>
  mount(FlipCard, {
    props: { card: card('a') },
    attachTo: document.body,
    global: { plugins: [createPinia(), i18n], stubs: { AudioButton: true } },
  })

describe('FlipCard text selection', () => {
  it('lets the text on the visible face be selected', () => {
    const wrapper = mountFlip()

    expect(wrapper.classes()).not.toContain('select-none')
    expect(wrapper.get('.flip-card-front').classes()).not.toContain('select-none')
    expect(wrapper.get('.flip-card-back').classes()).toContain('select-none')
  })

  it('does not flip when the mouse was dragged across the text', async () => {
    const wrapper = mountFlip()

    await wrapper.trigger('mousedown', { clientX: 10, clientY: 10 })
    await wrapper.trigger('click', { clientX: 120, clientY: 10 })

    expect(wrapper.classes()).not.toContain('is-flipped')
  })

  // The browser keeps the old selection until after a click that lands inside it.
  it('flips on a plain click even while some of its text is still selected', async () => {
    const wrapper = mountFlip()
    const range = document.createRange()
    range.selectNodeContents(wrapper.get('h2').element)
    window.getSelection()!.addRange(range)

    await wrapper.trigger('mousedown', { clientX: 10, clientY: 10 })
    await wrapper.trigger('click', { clientX: 11, clientY: 10 })

    expect(wrapper.classes()).toContain('is-flipped')
  })
})

describe('FlipCard example block', () => {
  const withExample: CardDto = {
    ...card('a'),
    examples: [{ id: 'e1', text: 'Olá.', translation: '你好。', audioUrl: null, orderIndex: 0 }],
  }

  it.each(['[data-testid="examples"]', '[data-testid="examples"] li p'])(
    'does not flip when %s is clicked',
    async (selector) => {
      const wrapper = mountFlip()
      await wrapper.setProps({ card: withExample })
      await wrapper.trigger('click')

      await wrapper.get(selector).trigger('click')

      expect(wrapper.classes()).toContain('is-flipped')
    },
  )
})

describe('cursor on the flip card', () => {
  it('drops the pointer over the example block, which does nothing when clicked', async () => {
    const wrapper = mountFlip()
    await wrapper.setProps({
      card: {
        ...card('a'),
        examples: [
          { id: 'e1', text: 'Olá.', translation: '你好。', audioUrl: null, orderIndex: 0 },
        ],
      },
    })

    expect(wrapper.get('[data-testid="examples"]').classes()).toContain('cursor-auto')
  })

  it('keeps the pointer on the audio button', () => {
    const wrapper = mount(AudioButton, {
      props: { initialUrl: null, fetcher: () => Promise.resolve('') },
      global: { plugins: [createPinia(), i18n] },
    })

    expect(wrapper.classes()).toContain('cursor-pointer')
  })
})

describe('mouse clicks leave the keyboard focus alone', () => {
  const mouseDown = (target: Element) => {
    const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    target.dispatchEvent(event)
    return event.defaultPrevented
  }

  it('on the rating buttons', () => {
    const wrapper = mount(RatingButtons, { global: { plugins: [i18n] } })

    expect(mouseDown(wrapper.get('button').element)).toBe(true)
  })

  it('on the audio button', () => {
    const wrapper = mount(AudioButton, {
      props: { initialUrl: null, fetcher: () => Promise.resolve('') },
      global: { plugins: [createPinia(), i18n] },
    })

    expect(mouseDown(wrapper.get('button').element)).toBe(true)
  })
})
