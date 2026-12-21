import { AxiosError } from 'axios'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { useDailyGeneration } from '@/composables/useDailyGeneration'
import { i18n } from '@/i18n'
import { useSettingsStore } from '@/stores/settings.store'
import { useUiStore } from '@/stores/ui.store'
import type { GenerationStatusDto } from '@/types/domain'

const mocks = vi.hoisted(() => ({
  generateToday: vi.fn(),
  generateMore: vi.fn(),
  getStatus: vi.fn(),
}))
vi.mock('@/api/generation.api', () => mocks)
// The composable calls useI18n() outside a component here, so it gets the app's own `t` instead.
const translate = vi.hoisted(() => ({
  t: (key: string, params?: Record<string, unknown>): string => `${key}${JSON.stringify(params)}`,
}))
vi.mock('vue-i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-i18n')>()),
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) => translate.t(key, params),
  }),
}))

const confirmDialog = vi.fn<(message?: string) => boolean>()

const POLL_INTERVAL_MS = 1500
const POLL_MAX_ATTEMPTS = 10

const statusWith = (
  cardIds: string[],
  overrides: Partial<GenerationStatusDto> = {},
): GenerationStatusDto => ({
  done: true,
  cardIds,
  provider: null,
  lastError: null,
  topUpsLeft: 3,
  suggestHigherLevel: false,
  targetLanguageEnabled: true,
  ...overrides,
})

const conflict = (message: string) =>
  new AxiosError('Request failed', 'ERR_BAD_REQUEST', undefined, undefined, {
    status: 409,
    statusText: 'Conflict',
    headers: {},
    config: {} as never,
    data: { error: 'Conflict', message },
  })

function setup(currentDeck: string[]) {
  const ui = useUiStore()
  const refresh = vi.fn(async () => {})
  const status = ref<GenerationStatusDto | null>(statusWith(currentDeck))
  const { generate, generateMore } = useDailyGeneration({ status, refresh })
  // Toasts clear themselves after a few seconds, so record the calls instead of reading the list.
  const toast = vi.spyOn(ui, 'toast')
  const messages = () => toast.mock.calls.map(([kind, message]) => `${kind}:${message}`)
  return { generate, generateMore, refresh, messages }
}

// Resolves once the polling loop has had time to run to its end.
async function runPolling(promise: Promise<void>): Promise<void> {
  await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * (POLL_MAX_ATTEMPTS + 1))
  await promise
}

describe('useDailyGeneration', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    i18n.global.locale.value = 'en'
    translate.t = (key, params) => i18n.global.t(key, params ?? {})
    vi.useFakeTimers()
    // The first confirm is "regenerate?"; any later one is a retry prompt, declined.
    confirmDialog.mockReset().mockReturnValueOnce(true).mockReturnValue(false)
    vi.stubGlobal('confirm', confirmDialog)
    mocks.generateToday.mockResolvedValue({ jobId: 'job1', status: 'queued' })
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  describe('a forced regenerate', () => {
    it('keeps waiting while the old deck is still the one on record', async () => {
      // The old deck stays until the new one is ready, so `done` is true from the start.
      mocks.getStatus
        .mockResolvedValueOnce(statusWith(['old1', 'old2']))
        .mockResolvedValueOnce(statusWith(['old1', 'old2']))
        .mockResolvedValue(statusWith(['new1', 'new2']))
      const { generate, refresh, messages } = setup(['old1', 'old2'])

      await runPolling(generate(true))

      expect(mocks.getStatus).toHaveBeenCalledTimes(3)
      expect(messages()).toEqual(['success:Generated 2 new words'])
      expect(refresh).toHaveBeenCalledTimes(1)
    })

    it('says it is still running, not that it generated, when the old deck never changes', async () => {
      mocks.getStatus.mockResolvedValue(statusWith(['old1', 'old2']))
      const { generate, messages } = setup(['old1', 'old2'])

      await runPolling(generate(true))

      expect(mocks.getStatus).toHaveBeenCalledTimes(POLL_MAX_ATTEMPTS)
      expect(messages().join('\n')).not.toContain('Generated')
      expect(messages()).toEqual([expect.stringMatching(/^info:Still generating/)])
    })

    it('reports why it failed when the status carries an error and the old deck stays', async () => {
      mocks.getStatus.mockResolvedValue(
        statusWith(['old1', 'old2'], { lastError: 'models/x is not found' }),
      )
      const { generate, messages } = setup(['old1', 'old2'])

      await runPolling(generate(true))

      expect(messages()).toEqual([
        expect.stringContaining('Extra learning material is temporarily unavailable.'),
      ])
    })

    it('stops waiting as soon as the LLM reports only words the user already has', async () => {
      mocks.getStatus.mockResolvedValue(
        statusWith(['old1', 'old2'], { lastError: 'NO_NEW_WORDS:livro,bom' }),
      )
      const { generate } = setup(['old1', 'old2'])

      await runPolling(generate(true))

      expect(mocks.getStatus).toHaveBeenCalledTimes(1)
      expect(confirmDialog).toHaveBeenLastCalledWith(expect.stringContaining('livro, bom'))
    })

    it('does not ask for confirmation again on the declined retry', async () => {
      mocks.getStatus.mockResolvedValue(statusWith(['new1']))
      const { generate } = setup(['old1'])

      await runPolling(generate(true))

      expect(mocks.generateToday).toHaveBeenCalledTimes(1)
      expect(mocks.generateToday).toHaveBeenCalledWith({ force: true })
    })
  })

  describe('a plain generate', () => {
    it('finishes as soon as the deck exists', async () => {
      mocks.getStatus.mockResolvedValue(statusWith(['a', 'b']))
      const { generate, messages } = setup([])

      await runPolling(generate(false))

      expect(mocks.getStatus).toHaveBeenCalledTimes(1)
      expect(messages()).toEqual(['success:Generated 2 new words'])
    })
  })

  describe('when a job for the user is already running', () => {
    const neutral = "info:A generation job was already in progress. Check today's deck for updates."

    it('polls for deck changes and reports the ambiguous result neutrally', async () => {
      mocks.generateToday.mockRejectedValue(conflict('GENERATION_IN_PROGRESS'))
      mocks.getStatus
        .mockResolvedValueOnce(statusWith([], { done: false }))
        .mockResolvedValue(statusWith(['a', 'b']))
      const { generate, refresh, messages } = setup([])

      await runPolling(generate(false))

      expect(mocks.generateToday).toHaveBeenCalledTimes(1)
      expect(mocks.getStatus).toHaveBeenCalledTimes(2)
      expect(mocks.getStatus).toHaveBeenCalledWith(undefined, undefined)
      expect(messages()).toEqual([neutral])
      expect(refresh).toHaveBeenCalledTimes(1)
    })

    it('does not confirm a top-up when another job changes the deck during Force', async () => {
      useSettingsStore().settings = {
        targetLanguageCode: 'de-DE',
        nativeLanguageCode: 'zh-TW',
        cefrLevel: 'B1',
        dailyNewCount: 5,
        maxDueCards: 50,
        theme: 'SYSTEM',
        uiLanguage: 'ZH_TW',
      }
      mocks.generateToday.mockRejectedValue(conflict('GENERATION_IN_PROGRESS'))
      mocks.getStatus.mockResolvedValue(statusWith(['a', 'b']))
      const { generate, refresh, messages } = setup(['a'])

      await runPolling(generate(true))

      expect(confirmDialog).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Regenerate'))
      expect(mocks.generateToday).toHaveBeenCalledTimes(1)
      expect(mocks.generateMore).not.toHaveBeenCalled()
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(messages()).toEqual([neutral])
    })

    it('does not confirm another top-up when an unrelated job adds fewer cards', async () => {
      mocks.generateMore.mockRejectedValue(conflict('GENERATION_IN_PROGRESS'))
      mocks.getStatus.mockResolvedValue(statusWith(['a', 'b']))
      const { generateMore, refresh, messages } = setup(['a'])

      await runPolling(generateMore(2, true))

      expect(confirmDialog).not.toHaveBeenCalled()
      expect(mocks.generateMore).toHaveBeenCalledTimes(1)
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(messages()).toEqual([neutral])
    })

    it('stops polling after the usual bounded wait', async () => {
      mocks.generateMore.mockRejectedValue(conflict('GENERATION_IN_PROGRESS'))
      mocks.getStatus.mockResolvedValue(statusWith(['a']))
      const { generateMore, messages } = setup(['a'])

      await runPolling(generateMore(2))

      expect(mocks.generateMore).toHaveBeenCalledTimes(1)
      expect(mocks.getStatus).toHaveBeenCalledTimes(POLL_MAX_ATTEMPTS)
      expect(messages()).toEqual([neutral])
    })

    it('still reports any other conflict as a failure without polling', async () => {
      mocks.generateToday.mockRejectedValue(conflict('GENERATION_CONTEXT_CHANGED'))
      mocks.getStatus.mockResolvedValue(statusWith([]))
      const { generate, messages } = setup([])

      await runPolling(generate(false))

      expect(mocks.generateToday).toHaveBeenCalledTimes(1)
      expect(messages()).toEqual([
        expect.stringContaining('Extra learning material is temporarily unavailable.'),
      ])
    })
  })
})
