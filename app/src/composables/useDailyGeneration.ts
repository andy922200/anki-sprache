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
  | { kind: 'failed' }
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

// A 409 for this message means the user's own job is already queued or running. It carries no
// job ID, so poll for deck updates without attributing them to this request.
function joinRunningJob(err: unknown): { status: 'in-progress'; jobId: undefined } {
  if (
    axios.isAxiosError(err) &&
    err.response?.status === 409 &&
    err.response.data?.message === 'GENERATION_IN_PROGRESS'
  ) {
    return { status: 'in-progress', jobId: undefined }
  }
  throw err
}

function parseNoNewWords(lastError: string | null): string[] | null {
  if (!lastError?.startsWith(NO_NEW_WORDS_PREFIX)) return null
  return lastError.slice(NO_NEW_WORDS_PREFIX.length).split(',').filter(Boolean)
}

// lastError can fire transiently while BullMQ retries the job, so any error other
// than NO_NEW_WORDS does not stop the polling.
async function pollStatus(
  jobId: string | undefined,
  isFinished: (status: GenerationStatusDto) => boolean,
): Promise<PollResult> {
  let lastError: string | null = null
  for (let i = 0; i < POLL_MAX_ATTEMPTS; i++) {
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS))
    const status = await generationApi.getStatus(undefined, jobId)
    if (status.job?.state === 'completed') return { kind: 'finished', status }
    if (status.job?.state === 'failed') {
      if (status.lastError === 'NO_NEW_WORDS')
        return { kind: 'noNewWords', words: status.job.rejectedLemmas ?? [] }
      return { kind: 'failed' }
    }
    if (status.job?.state === 'pending') continue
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
    if (busy.value) return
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
      const res = await generationApi
        .generateToday(
          force && status.value?.deckVersion
            ? { force, deckVersion: status.value.deckVersion }
            : { force },
        )
        .catch(joinRunningJob)
      if (res.status === 'already-done') {
        ui.toast('info', t('dashboard.deckAlreadySet'))
      } else {
        // `done: true` means DailyGenerationLog was committed — the
        // authoritative signal that cards exist.
        const result = await pollStatus(res.jobId, isReady)
        if (res.status === 'in-progress') {
          ui.toast('info', t('dashboard.generationAlreadyInProgress'))
        } else if (result.kind === 'finished') {
          const { cardIds, lastError, topUpsLeft } = result.status
          if (result.status.job?.retainedDeck) {
            ui.toast('info', t('dashboard.retainedDeck'))
          } else if (result.status.job?.unavailable) {
            ui.toast('info', t('dashboard.partialUnavailable', { count: cardIds.length }))
          } else ui.toast('success', t('dashboard.generated', { count: cardIds.length }))
          const target = settings.settings?.dailyNewCount ?? 0
          if (
            !result.status.job?.retainedDeck &&
            !result.status.job?.unavailable &&
            cardIds.length < target
          ) {
            shortfall = {
              got: cardIds.length,
              target,
              words: result.status.job?.rejectedLemmas ?? parseNoNewWords(lastError) ?? [],
              topUpsLeft,
            }
          }
        } else if (result.kind === 'noNewWords') {
          // Asked about after the busy overlay is gone, below.
          alreadyHadWords = result.words
        } else if (result.kind === 'failed' || result.lastError) {
          ui.toast('error', t('errors.materialUnavailable'))
        } else {
          ui.toast('info', t('dashboard.generationStillRunning'))
        }
      }
      await refresh()
    } catch (err) {
      if (axios.isAxiosError(err)) {
        const httpStatus = err.response?.status
        const msg = String(err.response?.data?.message ?? '')
        if (requestErrorKey(err)) {
          // The axios interceptor has already toasted a 429, a 5xx or a lost network.
        } else if (httpStatus === 400 && msg.startsWith('TARGET_LANGUAGE_DISABLED')) {
          ui.toast('error', t('dashboard.languageUnavailable'))
        } else if (httpStatus === 409 && msg === 'TOP_UP_LIMIT') {
          ui.toast(
            'info',
            t('dashboard.shortfallLimitReached', { got: status.value?.cardIds.length ?? 0 }),
          )
        } else {
          ui.toast('error', t('errors.materialUnavailable'))
        }
        // Best effort: the failure is already reported, so this one stays silent.
        await refresh({ skipErrorToast: true }).catch(() => {})
      } else ui.toast('error', t('errors.materialUnavailable'))
    } finally {
      busy.value = false
      ui.endBusy()
    }
    if (alreadyHadWords && confirmRetryNoNewWords(alreadyHadWords)) await generate(false)
    else if (shortfall && confirmTopUp(shortfall))
      await generateMore(shortfall.target - shortfall.got, true)
  }

  async function generateMore(count: number, fillShortfall = false): Promise<void> {
    if (busy.value) return
    busy.value = true
    let alreadyHadWords: string[] | null = null
    let shortfall: Shortfall | null = null
    ui.beginBusy(t('dashboard.generateMoreQueued'))
    try {
      const version = status.value?.deckVersion
      const job = await (
        version
          ? generationApi.generateMore(count, fillShortfall, version)
          : generationApi.generateMore(count, fillShortfall)
      ).catch(joinRunningJob)
      if (job.status !== 'in-progress') ui.toast('success', t('dashboard.generateMoreQueued'))
      // Poll until new cards show up (log.cardIds length grows)
      const before = status.value?.cardIds.length ?? 0
      const result = await pollStatus(job.jobId, (s) => s.done && s.cardIds.length > before)
      if (job.status === 'in-progress') {
        ui.toast('info', t('dashboard.generationAlreadyInProgress'))
      } else if (result.kind === 'finished') {
        const { cardIds, lastError, topUpsLeft } = result.status
        const got = result.status.job?.cardIds?.length ?? cardIds.length - before
        if (result.status.job?.unavailable)
          ui.toast('info', t('dashboard.partialUnavailable', { count: got }))
        else ui.toast('success', t('dashboard.generated', { count: got }))
        if (!result.status.job?.unavailable && got < count)
          shortfall = {
            got,
            target: count,
            words: result.status.job?.rejectedLemmas ?? parseNoNewWords(lastError) ?? [],
            topUpsLeft,
          }
      } else if (result.kind === 'noNewWords') {
        alreadyHadWords = result.words
      } else if (result.kind === 'failed' || result.lastError) {
        ui.toast('error', t('errors.materialUnavailable'))
      } else {
        ui.toast('info', t('dashboard.generationStillRunning'))
      }
      await refresh()
    } catch (err) {
      if (requestErrorKey(err)) {
        // Already toasted by the interceptor.
      } else if (axios.isAxiosError(err)) {
        const msg = String(err.response?.data?.message ?? '')
        if (msg.startsWith('TARGET_LANGUAGE_DISABLED')) {
          ui.toast('error', t('dashboard.languageUnavailable'))
        } else if (msg === 'TOP_UP_LIMIT') {
          ui.toast(
            'info',
            t('dashboard.shortfallLimitReached', { got: status.value?.cardIds.length ?? 0 }),
          )
        } else {
          ui.toast('error', t('errors.materialUnavailable'))
        }
      } else {
        ui.toast('error', t('errors.materialUnavailable'))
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
