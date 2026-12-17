import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { i18n } from '@/i18n'
import { useAuthStore, type AppUser } from '@/stores/auth.store'
import type { LanguageDto, UserSettingsDto } from '@/types/domain'

const mocks = vi.hoisted(() => ({
  patchMe: vi.fn(),
  listLanguages: vi.fn(),
  getSettings: vi.fn(),
  patchSettings: vi.fn(),
}))
vi.mock('vue-router', () => ({ RouterLink: { template: '<a><slot /></a>' } }))
vi.mock('@/api/users.api', () => ({ patchMe: mocks.patchMe }))
vi.mock('@/api/languages.api', () => ({ listLanguages: mocks.listLanguages }))
vi.mock('@/api/settings.api', () => ({
  getSettings: mocks.getSettings,
  patchSettings: mocks.patchSettings,
}))

import SettingsPage from '../SettingsPage.vue'

const user = (timezone: string): AppUser => ({
  id: 'u1',
  email: 'a@example.com',
  displayName: 'Andy',
  avatarUrl: null,
  timezone,
})

const settings: UserSettingsDto = {
  targetLanguageCode: 'pt-PT',
  nativeLanguageCode: 'zh-TW',
  cefrLevel: 'A2',
  dailyNewCount: 5,
  maxDueCards: 50,
  preferredLlmProvider: null,
  preferredLlmModel: null,
  theme: 'SYSTEM',
  uiLanguage: 'ZH_TW',
}

async function mountPage(opts: {
  timezone: string
  settings?: Partial<UserSettingsDto>
  languages?: LanguageDto[]
}) {
  const auth = useAuthStore()
  auth.setUser(user(opts.timezone))
  mocks.getSettings.mockResolvedValue({ ...settings, ...opts.settings })
  mocks.patchSettings.mockImplementation(async (patch: object) => ({ ...settings, ...patch }))
  mocks.listLanguages.mockResolvedValue(opts.languages ?? [])
  mocks.patchMe.mockImplementation(async (patch: Partial<AppUser>) => ({
    ...user(opts.timezone),
    ...patch,
  }))
  const wrapper = mount(SettingsPage, { global: { plugins: [i18n] } })
  await flushPromises()
  return { wrapper, auth }
}

const field = (wrapper: VueWrapper, label: string) =>
  wrapper.findAll('label').find((l) => l.text().startsWith(label))!

const timezoneSelect = (wrapper: VueWrapper, label = 'Timezone') =>
  field(wrapper, label).find('select')

const save = async (wrapper: VueWrapper, label = 'Save') => {
  await wrapper
    .findAll('button')
    .find((b) => b.text() === label)!
    .trigger('click')
  await flushPromises()
}

describe('SettingsPage timezone', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    i18n.global.locale.value = 'en'
    // Only timers: stops the toast's 4s timeout from outliving the test.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })
  afterEach(() => {
    vi.useRealTimers()
    i18n.global.locale.value = 'en'
  })

  it('offers a select, not a free-text box, with the stored zone selected', async () => {
    const { wrapper } = await mountPage({ timezone: 'Asia/Taipei' })

    const select = timezoneSelect(wrapper)
    expect(field(wrapper, 'Timezone').find('input').exists()).toBe(false)
    expect(select.exists()).toBe(true)
    expect((select.element as HTMLSelectElement).value).toBe('Asia/Taipei')
    const selected = select.findAll('option').find((o) => (o.element as HTMLOptionElement).selected)
    expect(selected?.text()).toBe('(GMT+08:00) Taiwan Standard Time - Taipei')
  })

  it('shows offset-first labels, and UTC is among them', async () => {
    const { wrapper } = await mountPage({ timezone: 'UTC' })

    const options = timezoneSelect(wrapper).findAll('option')

    expect(options.length).toBeGreaterThan(400)
    expect(options.every((o) => o.text().startsWith('(GMT'))).toBe(true)
    expect(options.some((o) => (o.element as HTMLOptionElement).value === 'UTC')).toBe(true)
    expect((timezoneSelect(wrapper).element as HTMLSelectElement).value).toBe('UTC')
  })

  it('labels follow the page language', async () => {
    i18n.global.locale.value = 'zh-TW'
    const { wrapper } = await mountPage({ timezone: 'Asia/Taipei' })

    const select = timezoneSelect(wrapper, '時區')
    const taipei = select
      .findAll('option')
      .find((o) => (o.element as HTMLOptionElement).value === 'Asia/Taipei')

    expect(taipei?.text()).toBe('(GMT+08:00) 台北標準時間 - Taipei')
  })

  it('sends the chosen IANA name, and only the timezone, when just the timezone changed', async () => {
    const { wrapper, auth } = await mountPage({ timezone: 'Asia/Taipei' })

    await timezoneSelect(wrapper).setValue('America/New_York')
    await save(wrapper)

    expect(mocks.patchMe).toHaveBeenCalledTimes(1)
    expect(mocks.patchMe).toHaveBeenCalledWith({ timezone: 'America/New_York' })
    expect(auth.user?.timezone).toBe('America/New_York')
  })

  it('sends only the display name when just that changed', async () => {
    const { wrapper } = await mountPage({ timezone: 'Asia/Taipei' })

    await field(wrapper, 'Display name').find('input').setValue('New Name')
    await save(wrapper)

    expect(mocks.patchMe).toHaveBeenCalledWith({ displayName: 'New Name' })
  })

  it('does not call PATCH /me at all when the profile is unchanged, but still saves settings', async () => {
    const { wrapper } = await mountPage({ timezone: 'Asia/Taipei' })

    await save(wrapper)

    expect(mocks.patchMe).not.toHaveBeenCalled()
    expect(mocks.patchSettings).toHaveBeenCalledTimes(1)
  })

  describe('a legacy value that is not a timezone', () => {
    it('is listed first as a disabled "unknown" entry and is the selected one', async () => {
      const { wrapper } = await mountPage({ timezone: 'UTC+8' })

      const select = timezoneSelect(wrapper)
      const first = select.findAll('option')[0]!

      expect(first.text()).toBe('Unknown timezone (UTC+8), please choose one')
      expect((first.element as HTMLOptionElement).disabled).toBe(true)
      expect((select.element as HTMLSelectElement).value).toBe('UTC+8')
    })

    it('does not block saving other fields: the old value is not sent back', async () => {
      const { wrapper } = await mountPage({ timezone: 'UTC+8' })

      await field(wrapper, 'Display name').find('input').setValue('New Name')
      await save(wrapper)

      expect(mocks.patchMe).toHaveBeenCalledTimes(1)
      expect(mocks.patchMe).toHaveBeenCalledWith({ displayName: 'New Name' })
      expect(mocks.patchMe.mock.calls[0]?.[0]).not.toHaveProperty('timezone')
      expect(mocks.patchSettings).toHaveBeenCalledTimes(1)
    })

    it('is replaced once the user picks a real zone', async () => {
      const { wrapper, auth } = await mountPage({ timezone: 'UTC+8' })

      await timezoneSelect(wrapper).setValue('Asia/Taipei')
      await save(wrapper)

      expect(mocks.patchMe).toHaveBeenCalledWith({ timezone: 'Asia/Taipei' })
      expect(auth.user?.timezone).toBe('Asia/Taipei')
      expect(
        timezoneSelect(wrapper)
          .findAll('option')
          .some((o) => o.text().startsWith('Unknown timezone')),
      ).toBe(false)
    })
  })
})

describe('SettingsPage language options', () => {
  const languages: LanguageDto[] = [
    { code: 'pt-PT', name: 'Portuguese', nativeName: 'Português', enabled: false },
    { code: 'de-DE', name: 'German', nativeName: 'Deutsch', enabled: true },
    { code: 'ja-JP', name: 'Japanese', nativeName: '日本語', enabled: false },
    { code: 'en-US', name: 'English', nativeName: 'English', enabled: true },
    { code: 'zh-TW', name: 'Chinese (Traditional)', nativeName: '繁體中文', enabled: true },
  ]

  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    i18n.global.locale.value = 'en'
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  const mountWithLanguages = async () => (await mountPage({ timezone: 'UTC', languages })).wrapper

  it('keeps the current target visible, marked unavailable, once it is disabled', async () => {
    const wrapper = await mountWithLanguages()

    const options = field(wrapper, 'Target language').findAll('option')
    const texts = options.map((o) => o.text())

    expect(texts.some((t) => t.startsWith('Portuguese') && t.includes('unavailable'))).toBe(true)
    expect(
      (field(wrapper, 'Target language').find('select').element as HTMLSelectElement).value,
    ).toBe('pt-PT')
  })

  it('does not offer other disabled languages', async () => {
    const wrapper = await mountWithLanguages()

    const values = field(wrapper, 'Target language')
      .findAll('option')
      .map((o) => (o.element as HTMLOptionElement).value)

    expect(values).toContain('de-DE')
    expect(values).not.toContain('ja-JP')
  })

  // Only the European variety is taught, and naming it leaves room for a Brazilian one later.
  it.each([
    ['en', 'Portuguese (European)'],
    ['zh-TW', '葡萄牙文（歐葡）'],
  ] as const)('names the Portuguese option as European in %s', async (locale, name) => {
    i18n.global.locale.value = locale
    const { wrapper } = await mountPage({
      timezone: 'UTC',
      languages: languages.map((l) => ({ ...l, enabled: true })),
    })

    const portuguese = wrapper
      .findAll('option')
      .find((o) => (o.element as HTMLOptionElement).value === 'pt-PT')

    expect(portuguese?.text().startsWith(name)).toBe(true)
  })

  it('never offers Chinese, the fixed native language, as a target', async () => {
    const wrapper = await mountWithLanguages()

    const values = field(wrapper, 'Target language')
      .findAll('option')
      .map((o) => (o.element as HTMLOptionElement).value)

    expect(values).toContain('en-US')
    expect(values).not.toContain('zh-TW')
  })

  it('keeps showing Chinese as the target for an account that already studies it', async () => {
    const { wrapper } = await mountPage({
      timezone: 'UTC',
      languages,
      settings: { targetLanguageCode: 'zh-TW' },
    })

    const select = field(wrapper, 'Target language').find('select').element as HTMLSelectElement

    expect(select.value).toBe('zh-TW')
  })
})

describe('SettingsPage fixed native and UI language', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    i18n.global.locale.value = 'en'
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('has no native language or UI language selector', async () => {
    const { wrapper } = await mountPage({ timezone: 'UTC' })

    const labels = wrapper.findAll('label').map((l) => l.text())

    expect(labels.some((t) => t.startsWith('Native language'))).toBe(false)
    expect(labels.some((t) => t.startsWith('Interface language'))).toBe(false)
  })

  it.each<[string, Partial<UserSettingsDto>]>([
    ['current', {}],
    ['legacy', { nativeLanguageCode: 'en', uiLanguage: 'EN' }],
  ])('does not send the native or UI language when saving a %s account', async (_name, legacy) => {
    const { wrapper } = await mountPage({ timezone: 'UTC', settings: legacy })

    await save(wrapper)

    expect(mocks.patchSettings).toHaveBeenCalledTimes(1)
    const sent = mocks.patchSettings.mock.calls[0]?.[0]
    expect(sent).not.toHaveProperty('nativeLanguageCode')
    expect(sent).not.toHaveProperty('uiLanguage')
    expect(sent).toMatchObject({ targetLanguageCode: 'pt-PT', cefrLevel: 'A2' })
  })
})
