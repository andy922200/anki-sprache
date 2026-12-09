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
    expect(isOffVariety('pt', word)).toBe(true)
  })

  it('finds a Brazilian word inside a sentence, plural or not', () => {
    expect(isOffVariety('pt', 'Ela toma o ônibus.')).toBe(true)
    expect(isOffVariety('pt', 'Os celulares estão em cima da mesa.')).toBe(true)
    expect(isOffVariety('pt', 'Onde fica o banheiro, por favor?')).toBe(true)
    expect(isOffVariety('pt', 'Eu como o café da manhã às oito.')).toBe(true)
  })

  it('flags the progressive built with the gerund, which Portugal writes with "a" + infinitive', () => {
    expect(isOffVariety('pt', 'Eu estou comendo pão.')).toBe(true)
    expect(isOffVariety('pt', 'Eles estavam trabalhando muito.')).toBe(true)
    expect(isOffVariety('pt', 'Ela está dormindo agora.')).toBe(true)
  })

  it('accepts the European forms', () => {
    expect(isOffVariety('pt', 'autocarro')).toBe(false)
    expect(isOffVariety('pt', 'Ela apanha o autocarro.')).toBe(false)
    expect(isOffVariety('pt', 'Onde fica a casa de banho?')).toBe(false)
    expect(isOffVariety('pt', 'Eu estou a comer pão.')).toBe(false)
    expect(isOffVariety('pt', 'Ele fez o pequeno-almoço.')).toBe(false)
    expect(isOffVariety('pt', 'Podes ver o comboio?')).toBe(false)
  })

  it('does not mistake an ordinary word for a Brazilian one', () => {
    expect(isOffVariety('pt', 'Eles entrem em casa.')).toBe(false)
    expect(isOffVariety('pt', 'A vista é linda e o mar está lindo.')).toBe(false)
    expect(isOffVariety('pt', 'Está tremendo de frio?')).toBe(false)
    expect(isOffVariety('pt', 'A gente vai ao mercado.')).toBe(false)
  })

  it('leaves other languages alone', () => {
    expect(isOffVariety('de', 'ônibus')).toBe(false)
    expect(isOffVariety('es', 'Estoy comiendo.')).toBe(false)
  })
})

describe('targetLanguageForPrompt', () => {
  it('spells out the Brazilian words and forms Portugal does not use', () => {
    const { varietyLine } = targetLanguageForPrompt('pt', 'Portuguese')

    expect(varietyLine).toContain('never "ônibus"')
    expect(varietyLine).toContain('"banheiro"')
    expect(varietyLine).toContain('"casa de banho"')
    expect(varietyLine).toContain('"estar a" + infinitive')
    expect(varietyLine).toContain('/tʃ/')
  })

  it('adds nothing for a language without a variety to pin down', () => {
    expect(targetLanguageForPrompt('de', 'German')).toEqual({ name: 'German', varietyLine: '' })
  })
})
