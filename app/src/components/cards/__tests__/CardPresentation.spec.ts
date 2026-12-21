import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchExampleAudio, fetchLemmaAudio } from '@/api/cards.api'
import { i18n } from '@/i18n'
import type { CardDto } from '@/types/domain'
import FlipCard from '../FlipCard.vue'
import MultipleChoice from '../MultipleChoice.vue'

vi.mock('@/api/cards.api', () => ({
  fetchLemmaAudio: vi.fn().mockResolvedValue('/fixture-lemma.wav'),
  fetchExampleAudio: vi.fn().mockResolvedValue('/fixture-example.wav'),
}))

const card: CardDto = {
  id: 'card-1',
  languageCode: 'pt-PT',
  lemma: 'escola',
  surfaceForm: null,
  partOfSpeech: 'NOUN',
  gender: 'FEMININE',
  article: 'a',
  ipa: '/ɨˈkɔlɐ/',
  translation: '學校',
  cefrLevel: 'A1',
  audioUrl: null,
  examples: [
    {
      id: 'example-1',
      text: 'A escola fica perto de casa.',
      translation: '學校離家很近。',
      audioUrl: null,
      orderIndex: 0,
    },
  ],
  state: null,
}

describe('Card presentation without IPA', () => {
  enableAutoUnmount(afterEach)
  afterEach(() => {
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  it('keeps the flip card content and both audio controls with or without IPA', async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    const wrapper = mount(FlipCard, { props: { card }, global: { plugins: [createPinia(), i18n] } })
    expect(wrapper.text()).not.toContain(card.ipa)
    const html = wrapper.html()
    await wrapper.setProps({ card: { ...card, ipa: null } })
    expect(wrapper.html()).toBe(html)
    expect(wrapper.text()).toContain('escola')
    expect(wrapper.text()).toContain('noun')

    await wrapper.get('button').trigger('click')
    await flushPromises()
    expect(fetchLemmaAudio).toHaveBeenCalledWith('card-1')
    expect(wrapper.classes()).not.toContain('is-flipped')
    await wrapper.trigger('click')
    expect(wrapper.classes()).toContain('is-flipped')
    expect(wrapper.text()).toContain('學校')
    expect(wrapper.text()).toContain('A escola fica perto de casa.')
    expect(wrapper.text()).toContain('學校離家很近。')

    await wrapper.get('li button').trigger('click')
    await flushPromises()
    expect(fetchExampleAudio).toHaveBeenCalledWith('example-1')
    expect(play).toHaveBeenCalledTimes(2)
  })

  it('keeps the quiz audio and marks the selected answer with or without IPA', async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    const wrapper = mount(MultipleChoice, {
      props: { card, distractors: [] },
      global: { plugins: [createPinia(), i18n] },
    })
    expect(wrapper.text()).not.toContain(card.ipa)
    const html = wrapper.html()
    await wrapper.setProps({ card: { ...card, ipa: null } })
    expect(wrapper.html()).toBe(html)
    expect(wrapper.get('h2').text()).toBe('escola')

    await wrapper.get('button').trigger('click')
    await flushPromises()
    expect(fetchLemmaAudio).toHaveBeenCalledWith('card-1')
    expect(play).toHaveBeenCalledOnce()
    const answer = wrapper.get('li button')
    expect(answer.text()).toBe('學校')
    await answer.trigger('click')
    expect(wrapper.emitted('choose')).toEqual([[true]])
    expect(answer.classes()).toContain('border-emerald-500')
  })
})
