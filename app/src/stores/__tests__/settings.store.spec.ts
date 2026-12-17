import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { i18n } from '@/i18n'
import { useSettingsStore } from '@/stores/settings.store'
import type { UserSettingsDto } from '@/types/domain'

const mocks = vi.hoisted(() => ({ getSettings: vi.fn(), patchSettings: vi.fn() }))
vi.mock('@/api/settings.api', () => ({
  getSettings: mocks.getSettings,
  patchSettings: mocks.patchSettings,
}))

const settings: UserSettingsDto = {
  targetLanguageCode: 'de',
  nativeLanguageCode: 'zh-TW',
  cefrLevel: 'A1',
  dailyNewCount: 5,
  maxDueCards: 50,
  preferredLlmProvider: null,
  preferredLlmModel: null,
  theme: 'SYSTEM',
  uiLanguage: 'ZH_TW',
}

describe('settings store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    localStorage.clear()
    i18n.global.locale.value = 'zh-TW'
  })

  it('keeps the UI in Traditional Chinese for an account that still has the English UI saved', async () => {
    mocks.getSettings.mockResolvedValue({ ...settings, nativeLanguageCode: 'en', uiLanguage: 'EN' })
    const store = useSettingsStore()

    await store.load()

    expect(store.settings?.uiLanguage).toBe('EN')
    expect(i18n.global.locale.value).toBe('zh-TW')
    expect(localStorage.getItem('uiLanguage')).toBeNull()
  })

  it('does not change the UI language when settings are saved', async () => {
    mocks.patchSettings.mockResolvedValue(settings)
    const store = useSettingsStore()

    await store.update({ uiLanguage: 'EN' })

    expect(i18n.global.locale.value).toBe('zh-TW')
  })
})
