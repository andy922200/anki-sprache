import { describe, expect, it } from 'vitest'
import { genderArticle, withArticle } from '../articles.js'

describe('genderArticle', () => {
  it.each([
    ['de-DE', 'MASCULINE', 'Zug', 'der'],
    ['de-DE', 'FEMININE', 'Stadt', 'die'],
    ['de-DE', 'NEUTER', 'Kind', 'das'],
    ['pt-PT', 'MASCULINE', 'livro', 'o'],
    ['pt-PT', 'FEMININE', 'casa', 'a'],
    ['fr-FR', 'MASCULINE', 'voyage', 'le'],
    ['fr-FR', 'FEMININE', 'maison', 'la'],
    ['es-ES', 'MASCULINE', 'libro', 'el'],
    ['es-ES', 'FEMININE', 'casa', 'la'],
  ] as const)('%s + %s (%s) → %s', (language, gender, lemma, article) => {
    expect(genderArticle(language, gender, lemma)).toBe(article)
  })

  it('has no article without a gender', () => {
    expect(genderArticle('de-DE', null, 'Zug')).toBeNull()
    expect(genderArticle('fr-FR', null, 'eau')).toBeNull()
  })

  it('has no neuter article in languages without a neuter noun', () => {
    expect(genderArticle('pt-PT', 'NEUTER', 'x')).toBeNull()
    expect(genderArticle('fr-FR', 'NEUTER', 'x')).toBeNull()
    expect(genderArticle('es-ES', 'NEUTER', 'x')).toBeNull()
  })

  it('gives the same gender a different article in each language', () => {
    const articles = ['de-DE', 'pt-PT', 'fr-FR', 'es-ES'].map((code) =>
      genderArticle(code, 'MASCULINE', 'x'),
    )
    expect(articles).toEqual(['der', 'o', 'le', 'el'])
  })

  it('has no article for a language without articles', () => {
    expect(genderArticle('ja-JP', 'MASCULINE', 'x')).toBeNull()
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
      expect(genderArticle('fr-FR', gender, lemma)).toBe("l'")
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
      expect(genderArticle('fr-FR', gender, lemma)).toBe("l'")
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
        expect(genderArticle('fr-FR', gender, lemma)).toBe(article)
      },
    )

    it.each([
      ['MASCULINE', 'yaourt', 'le'],
      ['FEMININE', 'fille', 'la'],
      ['MASCULINE', 'chat', 'le'],
    ] as const)('keeps the full article before a consonant in %s %s', (gender, lemma, article) => {
      expect(genderArticle('fr-FR', gender, lemma)).toBe(article)
    })

    it('ignores case and accents of the lemma', () => {
      expect(genderArticle('fr-FR', 'FEMININE', 'École')).toBe("l'")
      expect(genderArticle('fr-FR', 'MASCULINE', 'Héros')).toBe('le')
    })

    it('does not elide in other languages', () => {
      expect(genderArticle('pt-PT', 'FEMININE', 'água')).toBe('a')
      expect(genderArticle('es-ES', 'FEMININE', 'agua')).toBe('la')
      expect(genderArticle('de-DE', 'NEUTER', 'Auto')).toBe('das')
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
