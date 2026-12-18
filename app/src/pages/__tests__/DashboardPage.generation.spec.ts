import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { i18n } from '@/i18n'
import { useUiStore, type ToastKind } from '@/stores/ui.store'
import type { GenerationStatusDto, UserSettingsDto } from '@/types/domain'

const mocks = vi.hoisted(() => ({
  getStatus: vi.fn(),
  generateToday: vi.fn(),
  generateMore: vi.fn(),
  getDue: vi.fn(),
  getToday: vi.fn(),
  listKeys: vi.fn(),
  getSettings: vi.fn(),
}))
vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/api/generation.api', () => ({
  getStatus: mocks.getStatus,
  generateMore: mocks.generateMore,
  generateToday: mocks.generateToday,
}))
vi.mock('@/api/cards.api', () => ({ getDue: mocks.getDue, getToday: mocks.getToday }))
vi.mock('@/api/llmKeys.api', () => ({ listKeys: mocks.listKeys }))
vi.mock('@/api/settings.api', () => ({ getSettings: mocks.getSettings }))

import DashboardPage from '../DashboardPage.vue'

const POLL_INTERVAL_MS = 1500
const POLL_MAX_ATTEMPTS = 10

const settings: UserSettingsDto = {
  targetLanguageCode: 'de',
  nativeLanguageCode: 'en',
  cefrLevel: 'A1',
  dailyNewCount: 5,
  maxDueCards: 50,
  preferredLlmProvider: 'OPENAI',
  preferredLlmModel: null,
  theme: 'SYSTEM',
  uiLanguage: 'EN',
}

const makeStatus = (patch: Partial<GenerationStatusDto> = {}): GenerationStatusDto => ({
  done: false,
  cardIds: [],
  provider: null,
  lastError: null,
  topUpsLeft: 3,
  suggestHigherLevel: false,
  targetLanguageEnabled: true,
  ...patch,
})
const pending = makeStatus()
const deck = (size: number, patch: Partial<GenerationStatusDto> = {}) =>
  makeStatus({ done: true, cardIds: Array.from({ length: size }, (_, i) => `c${i}`), ...patch })

const httpError = (status: number, message?: string) => ({
  isAxiosError: true,
  response: { status, data: { message } },
})

const confirm = vi.fn()
const toast = vi.fn<(kind: ToastKind, message: string) => void>()

// `initial` is what the page shows on load; getStatus then answers `pending` until told otherwise.
async function mountDashboard(initial: GenerationStatusDto = pending) {
  mocks.getStatus.mockResolvedValueOnce(initial)
  const wrapper = mount(DashboardPage, {
    global: { plugins: [i18n], stubs: { LlmSetupCard: true } },
  })
  await flushPromises()
  mocks.getStatus.mockClear()
  mocks.getDue.mockClear()
  return wrapper
}

type Wrapper = Awaited<ReturnType<typeof mountDashboard>>

async function press(wrapper: Wrapper, text: string) {
  await wrapper
    .findAll('button')
    .find((b) => b.text() === text)!
    .trigger('click')
  await flushPromises()
}

async function poll(times = 1) {
  for (let i = 0; i < times; i++) await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
}

const GENERATE = "Generate today's words"
const REGENERATE = 'Regenerate'
const MORE = 'Generate 5 more'

enableAutoUnmount(afterEach)

describe('DashboardPage generation', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.resetAllMocks()
    vi.stubGlobal('confirm', confirm)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    i18n.global.locale.value = 'en'
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    useUiStore().toast = toast
    mocks.getSettings.mockResolvedValue(settings)
    mocks.getStatus.mockResolvedValue(pending)
    mocks.getDue.mockResolvedValue([])
    mocks.getToday.mockResolvedValue([])
    mocks.listKeys.mockResolvedValue([
      { provider: 'OPENAI', keyFingerprint: '…abcd', updatedAt: '2026-11-17T00:00:00Z' },
    ])
    mocks.generateToday.mockResolvedValue({ jobId: 'j', status: 'queued' })
    mocks.generateMore.mockResolvedValue({ jobId: 'j', status: 'queued' })
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  describe("today's deck", () => {
    it('polls at the interval until done, then reports and refreshes', async () => {
      const wrapper = await mountDashboard()
      await press(wrapper, GENERATE)
      expect(mocks.generateToday).toHaveBeenCalledWith({ force: false })
      expect(useUiStore().busyLabel).toBe("Generating today's words…")

      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS - 1)
      expect(mocks.getStatus).not.toHaveBeenCalled()
      mocks.getStatus.mockResolvedValue(deck(5))
      await vi.advanceTimersByTimeAsync(1)

      expect(toast.mock.calls).toEqual([['success', 'Generated 5 new words']])
      expect(mocks.getDue).toHaveBeenCalledTimes(1)
      expect(useUiStore().isBusy).toBe(false)
      expect(confirm).not.toHaveBeenCalled()
    })

    it('does not poll when the deck is already set', async () => {
      mocks.generateToday.mockResolvedValue({ jobId: null, status: 'already-done', cardIds: [] })
      const wrapper = await mountDashboard()
      await press(wrapper, GENERATE)
      await poll()

      expect(toast.mock.calls).toEqual([['info', "Today's deck is already set"]])
      expect(mocks.getStatus).toHaveBeenCalledTimes(1) // the refresh
    })

    it('regenerates only after confirmation', async () => {
      const wrapper = await mountDashboard(deck(5))
      confirm.mockReturnValueOnce(false)
      await press(wrapper, REGENERATE)
      expect(mocks.generateToday).not.toHaveBeenCalled()

      confirm.mockReturnValueOnce(true)
      await press(wrapper, REGENERATE)
      expect(mocks.generateToday).toHaveBeenCalledWith({ force: true })
      expect(useUiStore().busyLabel).toBe('Regenerating…')
    })

    it('keeps polling past a transient error', async () => {
      const wrapper = await mountDashboard()
      await press(wrapper, GENERATE)
      mocks.getStatus.mockResolvedValueOnce(makeStatus({ lastError: 'boom' }))
      mocks.getStatus.mockResolvedValue(deck(5))
      await poll(2)

      expect(toast.mock.calls).toEqual([['success', 'Generated 5 new words']])
    })

    it('reports a safe error after giving up', async () => {
      const wrapper = await mountDashboard()
      await press(wrapper, GENERATE)
      mocks.getStatus.mockResolvedValueOnce(makeStatus({ lastError: 'first' }))
      mocks.getStatus.mockResolvedValueOnce(makeStatus({ lastError: 'second' }))
      await poll(POLL_MAX_ATTEMPTS)

      expect(toast.mock.calls).toEqual([
        ['error', 'Extra learning material is temporarily unavailable.'],
      ])
      expect(mocks.getStatus).toHaveBeenCalledTimes(POLL_MAX_ATTEMPTS + 1)
    })

    it('says it is still running after giving up without an error', async () => {
      const wrapper = await mountDashboard()
      await press(wrapper, GENERATE)
      await poll(POLL_MAX_ATTEMPTS + 3)

      expect(toast).toHaveBeenCalledTimes(1)
      expect(toast.mock.calls[0]![1]).toContain('Still generating in the background')
      expect(mocks.getStatus).toHaveBeenCalledTimes(POLL_MAX_ATTEMPTS + 1)
    })

    it('asks to retry, after the overlay is gone, when there were no new words', async () => {
      const wrapper = await mountDashboard()
      let busyWhenAsked: boolean | null = null
      confirm.mockImplementationOnce(() => {
        busyWhenAsked = useUiStore().isBusy
        return true
      })
      await press(wrapper, GENERATE)
      mocks.getStatus.mockResolvedValueOnce(makeStatus({ lastError: 'NO_NEW_WORDS:Haus,Baum' }))
      await poll()

      expect(confirm.mock.calls[0]![0]).toContain('Haus, Baum')
      expect(busyWhenAsked).toBe(false)
      expect(toast).not.toHaveBeenCalled()
      expect(mocks.generateToday).toHaveBeenCalledTimes(2)
      expect(mocks.generateToday).toHaveBeenLastCalledWith({ force: false })
    })

    it('tops up the missing words after confirmation', async () => {
      const wrapper = await mountDashboard()
      confirm.mockReturnValueOnce(true)
      await press(wrapper, GENERATE)
      mocks.getStatus.mockResolvedValueOnce(deck(3, { lastError: 'NO_NEW_WORDS:Haus' }))
      await poll()

      expect(confirm.mock.calls[0]![0]).toContain('Only 3 of 5')
      expect(confirm.mock.calls[0]![0]).toContain('Haus')
      expect(mocks.generateMore).toHaveBeenCalledWith(2, true)
    })

    it('leaves the deck short when the top-up is declined', async () => {
      const wrapper = await mountDashboard()
      confirm.mockReturnValueOnce(false)
      await press(wrapper, GENERATE)
      mocks.getStatus.mockResolvedValueOnce(deck(3))
      await poll()

      expect(confirm).toHaveBeenCalledTimes(1)
      expect(mocks.generateMore).not.toHaveBeenCalled()
    })

    it('does not ask once the daily top-ups are used up', async () => {
      const wrapper = await mountDashboard()
      await press(wrapper, GENERATE)
      mocks.getStatus.mockResolvedValueOnce(deck(3, { topUpsLeft: 0 }))
      await poll()

      expect(confirm).not.toHaveBeenCalled()
      expect(toast.mock.calls[1]![1]).toContain('No top-ups left today')
    })

    it.each([
      [
        'missing provider',
        httpError(400, 'LLM_PROVIDER_NOT_SET'),
        'Extra learning material is temporarily unavailable.',
      ],
      [
        'missing key',
        httpError(400, 'LLM_API_KEY_MISSING:OPENAI'),
        'Extra learning material is temporarily unavailable.',
      ],
      ['disabled language', httpError(400, 'TARGET_LANGUAGE_DISABLED'), 'no longer available'],
      [
        'other status',
        httpError(409, 'kaput'),
        'Extra learning material is temporarily unavailable.',
      ],
      ['unexpected', new Error('oops'), 'Extra learning material is temporarily unavailable.'],
    ])('explains a %s failure', async (_name, error, message) => {
      mocks.generateToday.mockRejectedValue(error)
      const wrapper = await mountDashboard()
      await press(wrapper, GENERATE)

      expect(toast).toHaveBeenCalledTimes(1)
      expect(toast.mock.calls[0]![1]).toContain(message)
      expect(useUiStore().isBusy).toBe(false)
    })

    it.each([
      ['429', httpError(429)],
      ['500', httpError(500)],
      ['lost network', { isAxiosError: true }],
    ])('leaves a %s to the interceptor but still refreshes', async (_name, error) => {
      mocks.generateToday.mockRejectedValue(error)
      const wrapper = await mountDashboard()
      await press(wrapper, GENERATE)

      expect(toast).not.toHaveBeenCalled()
      expect(mocks.getDue).toHaveBeenCalledTimes(1)
    })
  })

  describe('top-up', () => {
    const before = deck(5)

    it('waits for the deck to grow', async () => {
      const wrapper = await mountDashboard(before)
      await press(wrapper, MORE)
      expect(toast.mock.calls).toEqual([['success', 'Generating more words…']])

      mocks.getStatus.mockResolvedValueOnce(before) // done, but not grown yet
      mocks.getStatus.mockResolvedValue(deck(10))
      await poll(2)

      expect(toast.mock.calls[1]).toEqual(['success', 'Generated 5 new words'])
      expect(toast).toHaveBeenCalledTimes(2)
      expect(mocks.getStatus).toHaveBeenCalledTimes(3) // two polls and the refresh
      expect(confirm).not.toHaveBeenCalled()
      expect(useUiStore().isBusy).toBe(false)
    })

    it('asks to fill the rest when fewer words arrived', async () => {
      const wrapper = await mountDashboard(before)
      confirm.mockReturnValueOnce(true)
      await press(wrapper, MORE)
      mocks.getStatus.mockResolvedValueOnce(deck(7))
      await poll()

      expect(confirm.mock.calls[0]![0]).toContain('Only 2 of 5')
      expect(mocks.generateMore).toHaveBeenLastCalledWith(3, true)
    })

    it('retries the same request when there were no new words', async () => {
      const wrapper = await mountDashboard(before)
      confirm.mockReturnValueOnce(true)
      await press(wrapper, MORE)
      mocks.getStatus.mockResolvedValueOnce({ ...before, lastError: 'NO_NEW_WORDS:' })
      await poll()

      expect(confirm.mock.calls[0]![0]).toContain("didn't suggest any usable new words")
      expect(mocks.generateMore).toHaveBeenCalledTimes(2)
      expect(mocks.generateMore).toHaveBeenLastCalledWith(5, false)
    })

    it('reports a safe error after giving up', async () => {
      const wrapper = await mountDashboard(before)
      await press(wrapper, MORE)
      mocks.getStatus.mockResolvedValue({ ...before, lastError: 'boom' })
      await poll(POLL_MAX_ATTEMPTS + 3)

      expect(toast).toHaveBeenCalledTimes(2)
      expect(toast.mock.calls[1]).toEqual([
        'error',
        'Extra learning material is temporarily unavailable.',
      ])
      expect(mocks.getStatus).toHaveBeenCalledTimes(POLL_MAX_ATTEMPTS + 1)
    })

    it('says it is still running after giving up without an error', async () => {
      const wrapper = await mountDashboard(before)
      await press(wrapper, MORE)
      mocks.getStatus.mockResolvedValue(before)
      await poll(POLL_MAX_ATTEMPTS + 3)

      expect(toast).toHaveBeenCalledTimes(2)
      expect(toast.mock.calls[1]![1]).toContain('Still generating in the background')
    })

    it.each([
      [
        'missing provider',
        httpError(400, 'LLM_PROVIDER_NOT_SET'),
        'Extra learning material is temporarily unavailable.',
      ],
      [
        'missing key',
        httpError(400, 'LLM_API_KEY_MISSING:OPENAI'),
        'Extra learning material is temporarily unavailable.',
      ],
      ['disabled language', httpError(400, 'TARGET_LANGUAGE_DISABLED'), 'no longer available'],
      [
        'other status',
        httpError(409, 'TOP_UP_LIMIT'),
        'Extra learning material is temporarily unavailable.',
      ],
      ['unexpected', new Error('oops'), 'Extra learning material is temporarily unavailable.'],
    ])('explains a %s failure without refreshing', async (_name, error, message) => {
      mocks.generateMore.mockRejectedValue(error)
      const wrapper = await mountDashboard(before)
      await press(wrapper, MORE)

      expect(toast).toHaveBeenCalledTimes(1)
      expect(toast.mock.calls[0]![1]).toContain(message)
      expect(mocks.getDue).not.toHaveBeenCalled()
      expect(useUiStore().isBusy).toBe(false)
    })

    it.each([
      ['429', httpError(429)],
      ['500', httpError(500)],
      ['lost network', { isAxiosError: true }],
    ])('leaves a %s to the interceptor', async (_name, error) => {
      mocks.generateMore.mockRejectedValue(error)
      const wrapper = await mountDashboard(before)
      await press(wrapper, MORE)

      expect(toast).not.toHaveBeenCalled()
      expect(useUiStore().isBusy).toBe(false)
    })
  })
})
