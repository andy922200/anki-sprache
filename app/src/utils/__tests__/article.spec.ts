import { describe, expect, it } from 'vitest'
import { articlePrefix } from '../article'

describe('articlePrefix', () => {
  it.each([
    ['der', 'der '],
    ['la', 'la '],
    ["l'", "l'"],
    [null, ''],
  ])('turns the article %j into the prefix %j', (article, prefix) => {
    expect(articlePrefix(article)).toBe(prefix)
  })

  it('joins an elided article to the lemma without a space', () => {
    expect(`${articlePrefix("l'")}eau`).toBe("l'eau")
    expect(`${articlePrefix('la')}maison`).toBe('la maison')
  })
})
