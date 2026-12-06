import { describe, expect, it } from 'vitest'
import { genderArticle } from '../articles.js'

describe('genderArticle', () => {
  it.each([
    ['de', 'DER', 'der'],
    ['de', 'DIE', 'die'],
    ['de', 'DAS', 'das'],
    ['pt', 'MASCULINE', 'o'],
    ['pt', 'FEMININE', 'a'],
    ['fr', 'MASCULINE', 'le'],
    ['fr', 'FEMININE', 'la'],
    ['es', 'MASCULINE', 'el'],
    ['es', 'FEMININE', 'la'],
  ] as const)('%s + %s → %s', (language, gender, article) => {
    expect(genderArticle(language, gender)).toBe(article)
  })

  it('has no article without a gender', () => {
    expect(genderArticle('de', null)).toBeNull()
    expect(genderArticle('fr', null)).toBeNull()
  })

  it('does not apply one language’s gender values to another', () => {
    expect(genderArticle('pt', 'DER')).toBeNull()
    expect(genderArticle('fr', 'DAS')).toBeNull()
    expect(genderArticle('de', 'MASCULINE')).toBeNull()
  })

  it('has no article for a language without articles', () => {
    expect(genderArticle('ja', 'MASCULINE')).toBeNull()
    expect(genderArticle('zh', 'DER')).toBeNull()
  })
})
