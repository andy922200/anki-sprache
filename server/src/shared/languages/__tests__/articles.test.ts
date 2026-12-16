import { describe, expect, it } from 'vitest'
import { genderArticle, withArticle } from '../articles.js'

describe('genderArticle', () => {
  it.each([
    ['de', 'MASCULINE', 'Zug', 'der'],
    ['de', 'FEMININE', 'Stadt', 'die'],
    ['de', 'NEUTER', 'Kind', 'das'],
    ['pt', 'MASCULINE', 'livro', 'o'],
    ['pt', 'FEMININE', 'casa', 'a'],
    ['fr', 'MASCULINE', 'voyage', 'le'],
    ['fr', 'FEMININE', 'maison', 'la'],
    ['es', 'MASCULINE', 'libro', 'el'],
    ['es', 'FEMININE', 'casa', 'la'],
  ] as const)('%s + %s (%s) → %s', (language, gender, lemma, article) => {
    expect(genderArticle(language, gender, lemma)).toBe(article)
  })

  it('has no article without a gender', () => {
    expect(genderArticle('de', null, 'Zug')).toBeNull()
    expect(genderArticle('fr', null, 'eau')).toBeNull()
  })

  it('has no neuter article in languages without a neuter noun', () => {
    expect(genderArticle('pt', 'NEUTER', 'x')).toBeNull()
    expect(genderArticle('fr', 'NEUTER', 'x')).toBeNull()
    expect(genderArticle('es', 'NEUTER', 'x')).toBeNull()
  })

  it('gives the same gender a different article in each language', () => {
    const articles = ['de', 'pt', 'fr', 'es'].map((code) => genderArticle(code, 'MASCULINE', 'x'))
    expect(articles).toEqual(['der', 'o', 'le', 'el'])
  })

  it('has no article for a language without articles', () => {
    expect(genderArticle('ja', 'MASCULINE', 'x')).toBeNull()
    expect(genderArticle('zh-TW', 'FEMININE', 'x')).toBeNull()
  })

  describe('French elision', () => {
    it.each([
      ['MASCULINE', 'ami'],
      ['FEMININE', 'eau'],
      ['FEMININE', 'école'],
      ['FEMININE', 'île'],
      ['MASCULINE', 'ordinateur'],
      ['FEMININE', 'université'],
      ['MASCULINE', 'œuf'],
      ['MASCULINE', 'été'],
      ['MASCULINE', 'arbre'],
    ] as const)("uses l' before the vowel in %s %s", (gender, lemma) => {
      expect(genderArticle('fr', gender, lemma)).toBe("l'")
    })

    it.each([
      ['FEMININE', 'heure'],
      ['MASCULINE', 'homme'],
      ['MASCULINE', 'hôpital'],
      ['MASCULINE', 'hôtel'],
      ['FEMININE', 'huile'],
      ['FEMININE', 'histoire'],
      ['FEMININE', 'herbe'],
    ] as const)("uses l' before the mute h in %s %s", (gender, lemma) => {
      expect(genderArticle('fr', gender, lemma)).toBe("l'")
    })

    it.each([
      ['MASCULINE', 'haricot', 'le'],
      ['MASCULINE', 'héros', 'le'],
      ['MASCULINE', 'hasard', 'le'],
      ['MASCULINE', 'hérisson', 'le'],
      ['MASCULINE', 'hibou', 'le'],
      ['FEMININE', 'honte', 'la'],
      ['FEMININE', 'hache', 'la'],
      ['FEMININE', 'haie', 'la'],
      ['FEMININE', 'hâte', 'la'],
      ['FEMININE', 'hauteur', 'la'],
    ] as const)(
      'keeps the full article before the aspirated h in %s %s',
      (gender, lemma, article) => {
        expect(genderArticle('fr', gender, lemma)).toBe(article)
      },
    )

    it.each([
      ['MASCULINE', 'yaourt', 'le'],
      ['FEMININE', 'fille', 'la'],
      ['MASCULINE', 'chat', 'le'],
    ] as const)('keeps the full article before a consonant in %s %s', (gender, lemma, article) => {
      expect(genderArticle('fr', gender, lemma)).toBe(article)
    })

    it('ignores case and accents of the lemma', () => {
      expect(genderArticle('fr', 'FEMININE', 'École')).toBe("l'")
      expect(genderArticle('fr', 'MASCULINE', 'Héros')).toBe('le')
    })

    it('does not elide in other languages', () => {
      expect(genderArticle('pt', 'FEMININE', 'água')).toBe('a')
      expect(genderArticle('es', 'FEMININE', 'agua')).toBe('la')
      expect(genderArticle('de', 'NEUTER', 'Auto')).toBe('das')
    })
  })
})

describe('withArticle', () => {
  it.each([
    ['der', 'Zug', 'der Zug'],
    ['la', 'maison', 'la maison'],
    ["l'", 'eau', "l'eau"],
    [null, 'kaufen', 'kaufen'],
  ])('%j + %s → %j', (article, lemma, expected) => {
    expect(withArticle(article, lemma)).toBe(expected)
  })
})
