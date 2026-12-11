import { describe, expect, it } from 'vitest'
import { refineIpa } from '../ipa.js'

describe('refineIpa (pt)', () => {
  it.each([
    ['frigorífico', '/fɾiɣuˈɾifiku/', '/fɾiɡuˈɾifiku/'],
    ['grande', '/ˈgɾɐ̃dɨ/', '/ˈɡɾɐ̃dɨ/'],
    ['telemóvel', '/tɛ.lɛˈmɔ.vɛɫ/', '/tɛlɛˈmɔvɛl/'],
  ])('writes %s in the deck notation (%s)', (lemma, ipa, expected) => {
    expect(refineIpa('pt', lemma, ipa)).toBe(expected)
  })

  it('drops the IPA that came back for "comboio" with an "l" the word does not have', () => {
    expect(refineIpa('pt', 'comboio', '/kõˈbojlu/')).toBeNull()
  })

  it.each([
    ['comboio', '/kõˈbɔju/'],
    ['maçã', '/mɐˈsɐ̃/'], // ç and ã are matched as c and a
    ['telemóvel', '/ˌtɛlɛˈmɔvɛl/'],
    ['casa de banho', '/ˈkazɐ dɨ ˈbɐɲu/'], // several words
    ['Portugal', '/puɾtuˈɡal/'],
    ['filho', '/ˈfiʎu/'],
    ['tu', '/ˈtu/'],
  ])('keeps the IPA of %s', (lemma, ipa) => {
    expect(refineIpa('pt', lemma, ipa)).toBe(ipa)
  })

  it('does not check vowels', () => {
    expect(refineIpa('pt', 'comboio', '/kõˈbojʊ/')).toBe('/kõˈbojʊ/')
  })
})

describe('refineIpa (other languages)', () => {
  it('leaves an IPA alone where no rules exist', () => {
    expect(refineIpa('de', 'Stadt', '/ʃtat/')).toBe('/ʃtat/')
    expect(refineIpa('de', 'Stadt', '/ɡɣɫ/')).toBe('/ɡɣɫ/')
  })

  it('passes a missing IPA through', () => {
    expect(refineIpa('pt', 'comboio', null)).toBeNull()
  })
})
