import { describe, expect, it } from 'vitest'
import { isOffVariety, targetLanguageForPrompt } from '../varieties.js'

describe('isOffVariety', () => {
  it.each([
    'ônibus',
    'Ônibus',
    'banheiro',
    'celular',
    'geladeira',
    'trem',
    'suco',
    'sorvete',
    'ruim',
    'café da manhã',
  ])('flags the Brazilian word "%s"', (word) => {
    expect(isOffVariety('pt-PT', word)).toBe(true)
  })

  it('finds a Brazilian word inside a sentence, plural or not', () => {
    expect(isOffVariety('pt-PT', 'Ela toma o ônibus.')).toBe(true)
    expect(isOffVariety('pt-PT', 'Os celulares estão em cima da mesa.')).toBe(true)
    expect(isOffVariety('pt-PT', 'Onde fica o banheiro, por favor?')).toBe(true)
    expect(isOffVariety('pt-PT', 'Eu como o café da manhã às oito.')).toBe(true)
  })

  it('flags the progressive built with the gerund, which Portugal writes with "a" + infinitive', () => {
    expect(isOffVariety('pt-PT', 'Eu estou comendo pão.')).toBe(true)
    expect(isOffVariety('pt-PT', 'Eles estavam trabalhando muito.')).toBe(true)
    expect(isOffVariety('pt-PT', 'Ela está dormindo agora.')).toBe(true)
  })

  it('accepts the European forms', () => {
    expect(isOffVariety('pt-PT', 'autocarro')).toBe(false)
    expect(isOffVariety('pt-PT', 'Ela apanha o autocarro.')).toBe(false)
    expect(isOffVariety('pt-PT', 'Onde fica a casa de banho?')).toBe(false)
    expect(isOffVariety('pt-PT', 'Eu estou a comer pão.')).toBe(false)
    expect(isOffVariety('pt-PT', 'Ele fez o pequeno-almoço.')).toBe(false)
    expect(isOffVariety('pt-PT', 'Podes ver o comboio?')).toBe(false)
  })

  it('does not mistake an ordinary word for a Brazilian one', () => {
    expect(isOffVariety('pt-PT', 'Eles entrem em casa.')).toBe(false)
    expect(isOffVariety('pt-PT', 'A vista é linda e o mar está lindo.')).toBe(false)
    expect(isOffVariety('pt-PT', 'Está tremendo de frio?')).toBe(false)
    expect(isOffVariety('pt-PT', 'A gente vai ao mercado.')).toBe(false)
  })

  it('leaves other languages alone', () => {
    expect(isOffVariety('de-DE', 'ônibus')).toBe(false)
    expect(isOffVariety('es-ES', 'Estoy comiendo.')).toBe(false)
  })
})

describe('targetLanguageForPrompt', () => {
  it('spells out the Brazilian words and forms Portugal does not use', () => {
    const { varietyLine } = targetLanguageForPrompt('pt-PT', 'Portuguese')

    expect(varietyLine).toContain('never "ônibus"')
    expect(varietyLine).toContain('"banheiro"')
    expect(varietyLine).toContain('"casa de banho"')
    expect(varietyLine).toContain('"estar a" + infinitive')
    expect(varietyLine).toContain('/tʃ/')
  })

  it('adds nothing for a language without a variety to pin down', () => {
    expect(targetLanguageForPrompt('de-DE', 'German')).toEqual({ name: 'German', varietyLine: '' })
  })
})
