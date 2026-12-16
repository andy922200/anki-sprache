import { beforeEach, describe, expect, it, vi } from 'vitest'
import en from '../locales/en.json'
import zhTW from '../locales/zh-TW.json'

// The locale is decided when the module loads, so every test imports a fresh copy.
async function loadI18n() {
  vi.resetModules()
  return (await import('../index')).i18n
}

function keyPaths(messages: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(messages).flatMap(([key, value]) =>
    value !== null && typeof value === 'object'
      ? keyPaths(value as Record<string, unknown>, `${prefix}${key}.`)
      : [`${prefix}${key}`],
  )
}

describe('UI language at startup', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.restoreAllMocks()
  })

  it('is Traditional Chinese', async () => {
    const i18n = await loadI18n()

    expect(i18n.global.locale.value).toBe('zh-TW')
  })

  it('is Traditional Chinese even when the browser is set to English', async () => {
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('en-US')

    const i18n = await loadI18n()

    expect(i18n.global.locale.value).toBe('zh-TW')
  })

  it('ignores an English choice an older version stored in the browser', async () => {
    localStorage.setItem('uiLanguage', 'en')

    const i18n = await loadI18n()

    expect(i18n.global.locale.value).toBe('zh-TW')
  })
})

describe('message files', () => {
  it('keeps the English messages registered, though the UI does not offer them', async () => {
    const i18n = await loadI18n()

    expect([...i18n.global.availableLocales].sort()).toEqual(['en', 'zh-TW'])
  })

  it('has the same keys in English and Traditional Chinese', () => {
    expect(keyPaths(zhTW).sort()).toEqual(keyPaths(en).sort())
  })
})
