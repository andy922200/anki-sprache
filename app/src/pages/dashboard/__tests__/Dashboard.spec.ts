import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { i18n } from '@/i18n'
import { useAuthStore } from '@/stores/auth.store'
import type { CardDto, GenerationStatusDto, UserSettingsDto } from '@/types/domain'

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  getStatus: vi.fn(),
  generateMore: vi.fn(),
  getDue: vi.fn(),
  getDueCount: vi.fn(),
  getToday: vi.fn(),
  getSettings: vi.fn(),
  patchMe: vi.fn(),
  browserTimezone: vi.fn(),
}))
vi.mock('vue-router', () => ({ useRouter: () => ({ push: mocks.push }) }))
vi.mock('@/api/generation.api', () => ({
  getStatus: mocks.getStatus,
  generateMore: mocks.generateMore,
  generateToday: vi.fn(),
}))
vi.mock('@/api/cards.api', () => ({
  getDue: mocks.getDue,
  getDueCount: mocks.getDueCount,
  getToday: mocks.getToday,
}))
vi.mock('@/api/settings.api', () => ({ getSettings: mocks.getSettings }))
vi.mock('@/api/users.api', () => ({ patchMe: mocks.patchMe }))
vi.mock('@/utils/browserTimezone', () => ({ browserTimezone: mocks.browserTimezone }))

import DashboardPage from '../Dashboard.vue'

const card = (id: string): CardDto => ({
  id,
  languageCode: 'de',
  lemma: id,
  surfaceForm: null,
  partOfSpeech: null,
  gender: null,
  article: null,
  ipa: null,
  translation: `t-${id}`,
  cefrLevel: 'A1',
  audioUrl: null,
  examples: [],
  state: null,
})

const settings: UserSettingsDto = {
  targetLanguageCode: 'de',
  nativeLanguageCode: 'en',
  cefrLevel: 'A1',
  dailyNewCount: 5,
  maxDueCards: 50,
  theme: 'SYSTEM',
  uiLanguage: 'EN',
}

const status: GenerationStatusDto = {
  done: true,
  cardIds: ['a', 'b'],
  provider: null,
  lastError: null,
  topUpsLeft: 3,
  suggestHigherLevel: false,
  targetLanguageEnabled: true,
}

async function mountDashboard(opts: {
  due: CardDto[]
  today?: CardDto[]
  languageEnabled?: boolean
}) {
  mocks.getSettings.mockResolvedValue(settings)
  mocks.getStatus.mockResolvedValue({
    ...status,
    targetLanguageEnabled: opts.languageEnabled ?? true,
  })
  mocks.getDue.mockResolvedValue(opts.due)
  mocks.getToday.mockResolvedValue(opts.today ?? [])
  const wrapper = mount(DashboardPage, {
    global: { plugins: [i18n] },
  })
  await flushPromises()
  return wrapper
}

const findButton = (wrapper: Awaited<ReturnType<typeof mountDashboard>>, text: string) =>
  wrapper.findAll('button').find((b) => b.text().includes(text))

describe('Dashboard page', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    i18n.global.locale.value = 'en'
    // Date and timers only: stops generateMore's polling loop from running on after the test.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  describe('while the first load is running', () => {
    const pending = () => new Promise<never>(() => {})
    const mountPage = () => mount(DashboardPage, { global: { plugins: [i18n] } })

    beforeEach(() => {
      mocks.getSettings.mockResolvedValue({ ...settings, dailyNewCount: 8 })
      mocks.getStatus.mockResolvedValue(status)
      mocks.getDue.mockResolvedValue([card('a')])
    })

    it('shows spinners instead of guessing what today looks like', async () => {
      mocks.getStatus.mockReturnValue(pending())
      const wrapper = mountPage()
      await flushPromises()

      expect(wrapper.findAll('[role="status"]')).toHaveLength(2)
      expect(findButton(wrapper, "Generate today's words")).toBeUndefined()
      expect(wrapper.text()).not.toContain('cards ready')
      expect(wrapper.text()).not.toContain('new words')
    })

    it.each([
      ['settings', mocks.getSettings],
      ['status', mocks.getStatus],
      ['due cards', mocks.getDue],
    ])('offers a retry when loading the %s fails', async (_, request) => {
      request.mockRejectedValueOnce(new Error('offline'))
      const wrapper = mountPage()
      await flushPromises()

      expect(wrapper.find('[role="alert"]').exists()).toBe(true)
      expect(findButton(wrapper, "Generate today's words")).toBeUndefined()
      expect(wrapper.find('[role="status"]').exists()).toBe(false)

      await findButton(wrapper, 'Retry')!.trigger('click')
      await flushPromises()

      expect(wrapper.find('[role="alert"]').exists()).toBe(false)
      expect(findButton(wrapper, 'Flip cards')).toBeDefined()
    })
  })

  describe('review mode buttons', () => {
    it('groups the two modes under one heading', async () => {
      const wrapper = await mountDashboard({ due: [card('a')] })

      const group = wrapper.get('[role="group"]')
      const heading = wrapper.get(`#${group.attributes('aria-labelledby')}`)
      expect(heading.text()).toBe('Choose how to review')
      expect(group.findAll('button').map((b) => b.text())).toEqual([
        'Flip cards',
        'Multiple choice',
      ])
    })
  })

  describe('due summary', () => {
    const due = [card('a'), card('b')]

    it('shows the whole backlog next to the size of this session', async () => {
      mocks.getDueCount.mockResolvedValue(37)

      const wrapper = await mountDashboard({ due })

      expect(wrapper.text()).toContain('37 cards due, 2 in this session')
    })

    it('shows one number when the session holds everything that is due', async () => {
      mocks.getDueCount.mockResolvedValue(2)

      const wrapper = await mountDashboard({ due })

      expect(wrapper.text()).toContain('2 cards ready')
      expect(wrapper.text()).not.toContain('in this session')
    })

    // The web page and the API are deployed separately.
    it('still loads when the server cannot tell the total', async () => {
      mocks.getDueCount.mockRejectedValue(new Error('404'))

      const wrapper = await mountDashboard({ due })

      expect(wrapper.text()).toContain('2 cards ready')
      expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    })
  })

  describe('practice button', () => {
    it("shows the size of today's whole session once nothing is due", async () => {
      const wrapper = await mountDashboard({
        due: [],
        today: [card('a'), card('b'), card('c')],
      })

      expect(mocks.getToday).toHaveBeenCalledTimes(1)
      expect(findButton(wrapper, "Practice today's words (3)")).toBeDefined()
    })

    it('opens the review page in practice mode', async () => {
      const wrapper = await mountDashboard({ due: [], today: [card('a')] })

      await findButton(wrapper, "Practice today's words")!.trigger('click')

      expect(mocks.push).toHaveBeenCalledWith({
        name: 'review',
        query: { mode: 'flip', practice: 'true' },
      })
    })

    it('is hidden, and today is not fetched, while cards are still due', async () => {
      const wrapper = await mountDashboard({ due: [card('d1')], today: [card('a')] })

      expect(mocks.getToday).not.toHaveBeenCalled()
      expect(findButton(wrapper, "Practice today's words")).toBeUndefined()
    })
  })

  describe('top-up button', () => {
    it('requests the default top-up count, not the click event', async () => {
      const wrapper = await mountDashboard({ due: [], today: [card('a')] })

      await findButton(wrapper, 'Generate 5 more')!.trigger('click')
      await flushPromises()

      // A MouseEvent here once reached the API as `count` and failed server validation.
      expect(mocks.generateMore).toHaveBeenCalledTimes(1)
      expect(mocks.generateMore).toHaveBeenCalledWith(5, false)
    })
  })

  describe('preview article', () => {
    it('shows the article the server sent in front of the lemma', async () => {
      const wrapper = await mountDashboard({
        due: [{ ...card('maison'), languageCode: 'fr', article: 'la' }, card('x')],
      })

      const items = wrapper.findAll('li')
      expect(items[0]!.text()).toContain('la maison')
      expect(items[1]!.text()).not.toContain('la ')
    })

    it('writes an elided article right against the lemma', async () => {
      const wrapper = await mountDashboard({
        due: [{ ...card('eau'), languageCode: 'fr', article: "l'" }],
      })

      const text = wrapper.find('li').text()
      expect(text).toContain("l'eau")
      expect(text).not.toContain("l' eau")
    })
  })

  describe('a target language that has been disabled', () => {
    it('says so, and points to Settings', async () => {
      const wrapper = await mountDashboard({ due: [], today: [card('a')], languageEnabled: false })

      expect(wrapper.text()).toContain('no longer available')
      await findButton(wrapper, 'Choose another language')!.trigger('click')
      expect(mocks.push).toHaveBeenCalledWith({ name: 'settings' })
    })

    it('does not let the user generate more, but still lets them practise', async () => {
      const wrapper = await mountDashboard({ due: [], today: [card('a')], languageEnabled: false })

      expect(findButton(wrapper, 'Generate 5 more')!.attributes('disabled')).toBeDefined()
      expect(findButton(wrapper, 'Regenerate')!.attributes('disabled')).toBeDefined()
      expect(findButton(wrapper, "Practice today's words")!.attributes('disabled')).toBeUndefined()
    })

    it('shows nothing extra while the language is available', async () => {
      const wrapper = await mountDashboard({ due: [], today: [card('a')] })

      expect(wrapper.text()).not.toContain('no longer available')
      expect(findButton(wrapper, 'Generate 5 more')!.attributes('disabled')).toBeUndefined()
    })
  })

  describe('timezone hint', () => {
    const signIn = (timezone: string) =>
      useAuthStore().setUser({
        id: 'u1',
        email: 'a@example.com',
        displayName: 'Andy',
        avatarUrl: null,
        timezone,
      })

    beforeEach(() => {
      localStorage.clear()
      mocks.browserTimezone.mockReturnValue('Asia/Taipei')
    })

    it('offers the browser zone to an account still on UTC', async () => {
      signIn('UTC')
      const wrapper = await mountDashboard({ due: [], today: [card('a')] })

      expect(wrapper.text()).toContain('Your timezone is still UTC')
      expect(wrapper.text()).toContain('Taipei')
    })

    it('is not shown to an account that already has a zone', async () => {
      signIn('Europe/Berlin')
      const wrapper = await mountDashboard({ due: [], today: [card('a')] })

      expect(wrapper.text()).not.toContain('Your timezone is still UTC')
    })

    it('saves the zone and then reloads the deck for the new day', async () => {
      signIn('UTC')
      mocks.patchMe.mockResolvedValue({ ...useAuthStore().user, timezone: 'Asia/Taipei' })
      const wrapper = await mountDashboard({ due: [], today: [card('a')] })
      expect(mocks.getStatus).toHaveBeenCalledTimes(1)

      await findButton(wrapper, 'Use this timezone')!.trigger('click')
      await flushPromises()

      expect(mocks.patchMe).toHaveBeenCalledWith({ timezone: 'Asia/Taipei' })
      expect(mocks.getStatus).toHaveBeenCalledTimes(2)
      expect(wrapper.text()).not.toContain('Your timezone is still UTC')
    })

    it('keeps the hint and does not reload when saving fails', async () => {
      signIn('UTC')
      mocks.patchMe.mockRejectedValue(new Error('network'))
      const wrapper = await mountDashboard({ due: [], today: [card('a')] })

      await findButton(wrapper, 'Use this timezone')!.trigger('click')
      await flushPromises()

      expect(mocks.getStatus).toHaveBeenCalledTimes(1)
      expect(wrapper.text()).toContain('Your timezone is still UTC')
    })

    it('goes away for good on "Keep UTC"', async () => {
      signIn('UTC')
      const wrapper = await mountDashboard({ due: [], today: [card('a')] })

      await findButton(wrapper, 'Keep UTC')!.trigger('click')

      expect(mocks.patchMe).not.toHaveBeenCalled()
      expect(wrapper.text()).not.toContain('Your timezone is still UTC')
      const again = await mountDashboard({ due: [], today: [card('a')] })
      expect(again.text()).not.toContain('Your timezone is still UTC')
    })
  })
})
