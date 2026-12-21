import { describe, expect, it } from 'vitest'
import {
  buildCardAdjustmentPrompt,
  CARD_ADJUSTMENT_JSON_SCHEMA,
  cardAdjustmentResponseSchema,
} from '../cardExamples.js'

const build = (targetLanguageCode: string, targetLanguageName: string) =>
  buildCardAdjustmentPrompt({
    targetLanguageCode,
    targetLanguageName,
    nativeLanguageName: 'English',
    nativeLanguageCode: 'en-US',
    cefr: 'A2',
    lemma: 'casa',
    partOfSpeech: 'NOUN',
    meaningAnchor: null,
    needCardTranslation: false,
    needNewExamples: { count: 2, referenceSentence: null },
    existingExamplesNeedingTranslation: [],
  })

describe('buildCardAdjustmentPrompt', () => {
  it('asks for example sentences in the Portuguese of Portugal', () => {
    const { system, user } = build('pt-PT', 'Portuguese')

    expect(system).toContain('Target language: European Portuguese.')
    expect(system).toContain('never "ônibus"')
    expect(user).toContain('example sentence in European Portuguese')
    expect(user).toContain('Example 1: simple')
    expect(user).toContain('appropriate to target CEFR A2')
  })

  it('names other languages as they are', () => {
    expect(build('de-DE', 'German').system).toContain('Target language: German.')
    expect(build('de-DE', 'German').system).not.toContain('ônibus')
  })

  it('uses faithful Taiwanese wording and leaves the source alone for translation-only requests', () => {
    const prompt = buildCardAdjustmentPrompt({
      targetLanguageCode: 'pt-PT',
      targetLanguageName: 'Portuguese',
      nativeLanguageName: 'Chinese (Traditional)',
      nativeLanguageCode: 'zh-TW',
      cefr: 'B2',
      lemma: 'comboio',
      partOfSpeech: 'NOUN',
      meaningAnchor: null,
      needCardTranslation: false,
      needNewExamples: null,
      existingExamplesNeedingTranslation: ['O comboio chegou.'],
    })
    expect(prompt.system).toContain('natural Taiwanese Traditional Chinese')
    expect(prompt.user).toContain('Echo the "text" verbatim')
    expect(prompt.user).toContain('O comboio chegou.')
    expect(prompt.user).not.toContain('Example 1:')
  })
})

describe('CARD_ADJUSTMENT_JSON_SCHEMA', () => {
  it('names every key the response parser reads, and requires none of them', () => {
    expect(Object.keys(CARD_ADJUSTMENT_JSON_SCHEMA.properties).sort()).toEqual(
      Object.keys(cardAdjustmentResponseSchema.shape).sort(),
    )
    expect(CARD_ADJUSTMENT_JSON_SCHEMA).not.toHaveProperty('required')
  })
})
