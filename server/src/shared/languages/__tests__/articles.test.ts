import { describe, expect, it } from 'vitest'
import { genderArticle } from '../articles.js'

describe('genderArticle', () => {
  it.each([
    ['de', 'MASCULINE', 'der'],
    ['de', 'FEMININE', 'die'],
    ['de', 'NEUTER', 'das'],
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

  it('has no neuter article in languages without a neuter noun', () => {
    expect(genderArticle('pt', 'NEUTER')).toBeNull()
    expect(genderArticle('fr', 'NEUTER')).toBeNull()
    expect(genderArticle('es', 'NEUTER')).toBeNull()
  })

  it('gives the same gender a different article in each language', () => {
    const articles = ['de', 'pt', 'fr', 'es'].map((code) => genderArticle(code, 'MASCULINE'))
    expect(articles).toEqual(['der', 'o', 'le', 'el'])
  })

  it('has no article for a language without articles', () => {
    expect(genderArticle('ja', 'MASCULINE')).toBeNull()
    expect(genderArticle('zh', 'FEMININE')).toBeNull()
  })
})
