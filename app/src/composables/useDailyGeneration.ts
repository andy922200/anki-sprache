import axios from 'axios'
import { ref, type Ref } from 'vue'
import { useI18n } from 'vue-i18n'
import * as generationApi from '@/api/generation.api'
import { requestErrorKey, type ApiRequestConfig } from '@/composables/useAxios'
import { useSettingsStore } from '@/stores/settings.store'
import { useUiStore } from '@/stores/ui.store'
import type { GenerationStatusDto } from '@/types/domain'

const POLL_INTERVAL_MS = 1500
// Cap the user-facing wait at ~15s (10 × 1.5s). The BullMQ job may keep
// running in the background; we tell the user to refresh rather than spin.
const POLL_MAX_ATTEMPTS = 10

const NO_NEW_WORDS_PREFIX = 'NO_NEW_WORDS:'

interface Shortfall {
  got: number
  target: number
  words: string[]
  topUpsLeft: number
}

type PollResult =
  | { kind: 'finished'; status: GenerationStatusDto }
  | { kind: 'noNewWords'; words: string[] }
  | { kind: 'timedOut'; lastError: string | null }

interface UseDailyGenerationOptions {
  status: Readonly<Ref<GenerationStatusDto | null>>
  refresh: (config?: ApiRequestConfig) => Promise<void>
}

interface UseDailyGenerationResult {
  busy: Readonly<Ref<boolean>>
  generate: (force?: boolean) => Promise<void>
  generateMore: (count: number, fillShortfall?: boolean) => Promise<void>
}

function parseNoNewWords(lastError: string | null): string[] | null {
  if (!lastError?.startsWith(NO_NEW_WORDS_PREFIX)) return null
  return lastError.slice(NO_NEW_WORDS_PREFIX.length).split(',').filter(Boolean)
}

// lastError can fire transiently while BullMQ retries the job, so any error other
// than NO_NEW_WORDS does not stop the polling.
async function pollStatus(
  isFinished: (status: GenerationStatusDto) => boolean,
): Promise<PollResult> {
  let lastError: string | null = null
  for (let i = 0; i < POLL_MAX_ATTEMPTS; i++) {
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS))
    const status = await generationApi.getStatus()
    if (isFinished(status)) return { kind: 'finished', status }
    const words = parseNoNewWords(status.lastError)
    if (words) return { kind: 'noNewWords', words }
    if (status.lastError) lastError = status.lastError
  }
  return { kind: 'timedOut', lastError }
}

export function useDailyGeneration({
  status,
  refresh,
}: UseDailyGenerationOptions): UseDailyGenerationResult {
  const settings = useSettingsStore()
  const ui = useUiStore()
  const { t } = useI18n()

  const busy = ref(false)

  // Each retry is one more user-confirmed request, so this can't loop on its own.
  function confirmRetryNoNewWords(words: string[]): boolean {
    return window.confirm(
      words.length
        ? t('dashboard.noNewWordsRetry', { words: words.join(', ') })
        : t('dashboard.noNewWordsEmptyRetry'),
    )
  }

  // Hitting the daily cap is final: the deck stays short instead of asking again.
  function confirmTopUp({ got, target, words, topUpsLeft }: Shortfall): boolean {
    if (topUpsLeft === 0) {
      ui.toast('info', t('dashboard.shortfallLimitReached', { got }))
      return false
    }
    return window.confirm(
      words.length
        ? t('dashboard.shortfallRetry', { got, target, words: words.join(', '), left: topUpsLeft })
        : t('dashboard.shortfallEmptyRetry', { got, target, left: topUpsLeft }),
    )
  }

  async function generate(force = false): Promise<void> {
    if (force) {
      const ok = window.confirm(
        t('dashboard.regenerateConfirm', { count: settings.settings?.dailyNewCount ?? 5 }),
      )
      if (!ok) return
    }
    busy.value = true
    let alreadyHadWords: string[] | null = null
    let shortfall: Shortfall | null = null
    // A regenerate keeps the old deck on record until the new one is ready, so `done` alone
    // would be true straight away; it is finished once the deck holds a card the old one lacked.
    const oldCardIds = status.value?.cardIds ?? []
    const isReady = (s: GenerationStatusDto): boolean =>
      s.done && (!force || s.cardIds.some((id) => !oldCardIds.includes(id)))
    ui.beginBusy(t(force ? 'generation.regenerating' : 'generation.generating'))
    try {
      const res = await generationApi.generateToday({ force })
      if (res.status === 'already-done') {
        ui.toast('info', t('dashboard.deckAlreadySet'))
      } else {
        // `done: true` means DailyGenerationLog was committed — the
        // authoritative signal that cards exist.
        const result = await pollStatus(isReady)
        if (result.kind === 'finished') {
          const { cardIds, lastError, topUpsLeft } = result.status
          ui.toast('success', t('dashboard.generated', { count: cardIds.length }))
          const target = settings.settings?.dailyNewCount ?? 0
          if (cardIds.length < target) {
            shortfall = {
              got: cardIds.length,
              target,
              words: parseNoNewWords(lastError) ?? [],
              topUpsLeft,
            }
          }
        } else if (result.kind === 'noNewWords') {
          // Asked about after the busy overlay is gone, below.
          alreadyHadWords = result.words
        } else if (result.lastError) {
          ui.toast('error', t('dashboard.generationFailed', { error: result.lastError }))
        } else {
          ui.toast('info', t('dashboard.generationStillRunning'))
        }
      }
      await refresh()
    } catch (err) {
      console.error('Generation error:', err)
      if (axios.isAxiosError(err)) {
        const httpStatus = err.response?.status
        const msg = String(err.response?.data?.message ?? '')
        if (requestErrorKey(err)) {
          // The axios interceptor has already toasted a 429, a 5xx or a lost network.
        } else if (httpStatus === 400 && msg.startsWith('LLM_PROVIDER_NOT_SET')) {
          ui.toast('error', t('dashboard.pickProvider'))
        } else if (httpStatus === 400 && msg.startsWith('LLM_API_KEY_MISSING')) {
          ui.toast('error', t('dashboard.addKey'))
        } else if (httpStatus === 400 && msg.startsWith('TARGET_LANGUAGE_DISABLED')) {
          ui.toast('error', t('dashboard.languageUnavailable'))
        } else {
          ui.toast(
            'error',
            t('dashboard.generationStatusError', {
              status: httpStatus,
              message: msg || t('errors.unknown'),
            }),
          )
        }
        // Best effort: the failure is already reported, so this one stays silent.
        await refresh({ skipErrorToast: true }).catch(() => {})
      } else {
        ui.toast(
          'error',
          t('dashboard.generationFailed', {
            error: err instanceof Error ? err.message : t('errors.unknown'),
          }),
        )
      }
    } finally {
      busy.value = false
      ui.endBusy()
    }
    if (alreadyHadWords && confirmRetryNoNewWords(alreadyHadWords)) await generate(false)
    else if (shortfall && confirmTopUp(shortfall))
      await generateMore(shortfall.target - shortfall.got, true)
  }

  async function generateMore(count: number, fillShortfall = false): Promise<void> {
    busy.value = true
    let alreadyHadWords: string[] | null = null
    let shortfall: Shortfall | null = null
    ui.beginBusy(t('dashboard.generateMoreQueued'))
    try {
      await generationApi.generateMore(count, fillShortfall)
      ui.toast('success', t('dashboard.generateMoreQueued'))
      // Poll until new cards show up (log.cardIds length grows)
      const before = status.value?.cardIds.length ?? 0
      const result = await pollStatus((s) => s.done && s.cardIds.length > before)
      if (result.kind === 'finished') {
        const { cardIds, lastError, topUpsLeft } = result.status
        const got = cardIds.length - before
        ui.toast('success', t('dashboard.generated', { count: got }))
        if (got < count)
          shortfall = {
            got,
            target: count,
            words: parseNoNewWords(lastError) ?? [],
            topUpsLeft,
          }
      } else if (result.kind === 'noNewWords') {
        alreadyHadWords = result.words
      } else if (result.lastError) {
        ui.toast('error', t('dashboard.generationFailed', { error: result.lastError }))
      } else {
        ui.toast('info', t('dashboard.generationStillRunning'))
      }
      await refresh()
    } catch (err) {
      if (requestErrorKey(err)) {
        // Already toasted by the interceptor.
      } else if (axios.isAxiosError(err)) {
        const msg = String(err.response?.data?.message ?? '')
        if (msg.startsWith('LLM_PROVIDER_NOT_SET')) {
          ui.toast('error', t('dashboard.pickProvider'))
        } else if (msg.startsWith('LLM_API_KEY_MISSING')) {
          ui.toast('error', t('dashboard.addKey'))
        } else if (msg.startsWith('TARGET_LANGUAGE_DISABLED')) {
          ui.toast('error', t('dashboard.languageUnavailable'))
        } else {
          ui.toast('error', t('dashboard.generationFailed', { error: msg || t('errors.unknown') }))
        }
      } else {
        ui.toast('error', t('dashboard.generationFailed', { error: t('errors.unknown') }))
      }
    } finally {
      busy.value = false
      ui.endBusy()
    }
    if (alreadyHadWords && confirmRetryNoNewWords(alreadyHadWords))
      await generateMore(count, fillShortfall)
    else if (shortfall && confirmTopUp(shortfall))
      await generateMore(shortfall.target - shortfall.got, true)
  }

  return { busy, generate, generateMore }
}
