import { describe, expect, it } from 'vitest'
import { buildCardAdjustmentPrompt } from '../cardExamples.js'

const build = (targetLanguageCode: string, targetLanguageName: string) =>
  buildCardAdjustmentPrompt({
    targetLanguageCode,
    targetLanguageName,
    nativeLanguageName: 'English',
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
    const { system, user } = build('pt', 'Portuguese')

    expect(system).toContain('Target language: European Portuguese.')
    expect(system).toContain('never "ônibus"')
    expect(user).toContain('example sentence in European Portuguese')
  })

  it('names other languages as they are', () => {
    expect(build('de', 'German').system).toContain('Target language: German.')
    expect(build('de', 'German').system).not.toContain('ônibus')
  })
})
