import { defineStore } from 'pinia'
import axios from 'axios'
import type { CardDto, FsrsRating, ReviewMode } from '@/types/domain'
import * as cardsApi from '@/api/cards.api'
import * as reviewsApi from '@/api/reviews.api'
import { requestErrorKey, toastRequestError } from '@/composables/useAxios'
import { i18n } from '@/i18n'
import { useUiStore } from '@/stores/ui.store'

interface CardsState {
  queue: CardDto[]
  cursor: number
  loading: boolean
  practiceMode: boolean
  ensuring: boolean
  // i18n key of the LLM failure that halted the review; null while healthy.
  llmErrorKey: string | null
}

const LLM_ERROR_KEYS: Record<string, string> = {
  LLM_RATE_LIMITED: 'errors.llmRateLimited',
  LLM_API_KEY_INVALID: 'errors.llmApiKeyInvalid',
  LLM_QUOTA_EXCEEDED: 'errors.llmQuotaExceeded',
  LLM_UPSTREAM_ERROR: 'errors.llmUpstreamError',
  LLM_INVALID_RESPONSE: 'errors.llmUpstreamError',
  LLM_PROVIDER_NOT_SET: 'errors.llmProviderNotSet',
  LLM_API_KEY_MISSING: 'errors.llmApiKeyMissing',
  EXAMPLES_GENERATION_IN_PROGRESS: 'errors.examplesInProgress',
}

const PREFETCH_AHEAD = 2
// Wrong answers shown next to the right one in multiple choice.
export const DISTRACTOR_COUNT = 3

// Module-level: bookkeeping, not reactive state.
// In-flight ensure requests by card id, so that every caller waits for the real result.
const pendingEnsures = new Map<string, Promise<void>>()
// Bumped when a newer preparation starts or the review is left; older chains then stop.
let prepareRun = 0
// Bumped by reset(): a response requested before it belongs to the previous settings.
let queueEpoch = 0
// Bumped by every queue load and by cancelLoad(): only the latest load may touch the queue.
let loadRun = 0

const needsExamples = (c: CardDto): boolean =>
  !c.translation || c.examples.length === 0 || c.examples.some((e) => !e.translation)

export const useCardsStore = defineStore('cards', {
  state: (): CardsState => ({
    queue: [],
    cursor: 0,
    loading: false,
    practiceMode: false,
    ensuring: false,
    llmErrorKey: null,
  }),
  getters: {
    CURRENT: (state): CardDto | null => state.queue[state.cursor] ?? null,
    REMAINING: (state): number => Math.max(0, state.queue.length - state.cursor),
  },
  actions: {
    async loadDue() {
      const run = ++loadRun
      this.loading = true
      this.llmErrorKey = null
      try {
        // The review page reports the failure, if it is still open by then.
        const queue = await cardsApi.getDue({ skipErrorToast: true })
        if (run !== loadRun) return
        this.queue = queue
        this.cursor = 0
        // Switches together with the queue, so a failed load cannot relabel the old cards.
        this.practiceMode = false
      } finally {
        if (run === loadRun) this.loading = false
      }
    },
    async loadToday() {
      const run = ++loadRun
      this.loading = true
      this.llmErrorKey = null
      try {
        const queue = await cardsApi.getToday({ skipErrorToast: true })
        if (run !== loadRun) return
        this.queue = queue
        this.cursor = 0
        this.practiceMode = true
      } finally {
        if (run === loadRun) this.loading = false
      }
    },
    // Leaving the review: a queue still on its way must not replace what is shown later.
    cancelLoad() {
      loadRun++
      this.loading = false
    },
    async submitReview(rating: FsrsRating, mode: ReviewMode, durationMs: number | null) {
      const card = this.CURRENT
      if (!card) return
      if (!this.practiceMode) {
        const reps = card.state?.reps ?? 0
        await reviewsApi.postReview({ cardId: card.id, reps, rating, mode, durationMs })
      }
      this.cursor++
    },
    requestExamples(cardId: string): Promise<void> {
      const inFlight = pendingEnsures.get(cardId)
      if (inFlight) return inFlight
      const epoch = queueEpoch
      const request: Promise<void> = cardsApi
        .ensureExamples(cardId)
        .then((fresh) => {
          if (epoch !== queueEpoch) return
          const at = this.queue.findIndex((c) => c.id === cardId)
          if (at >= 0) this.queue[at] = fresh
        })
        .finally(() => {
          if (pendingEnsures.get(cardId) === request) pendingEnsures.delete(cardId)
        })
      pendingEnsures.set(cardId, request)
      return request
    },
    // Resolves false when the chain that asked has to stop: it failed or was abandoned.
    async ensureCard(index: number, run: number): Promise<boolean> {
      const card = this.queue[index]
      if (!card || !needsExamples(card)) return true
      try {
        await this.requestExamples(card.id)
      } catch (err) {
        // An abandoned chain must not raise errors over whatever is on screen now.
        if (run === prepareRun) this.haltOnLlmError(err)
        return false
      }
      return run === prepareRun
    },
    // A card without a translation cannot be a wrong answer; fetch only as many as are missing.
    async ensureDistractors(run: number): Promise<boolean> {
      // Upcoming cards first: the review would have to fetch them soon anyway.
      const others = [...this.queue.slice(this.cursor + 1), ...this.queue.slice(0, this.cursor)]
      let translated = others.filter((c) => c.translation).length
      for (const { id } of others.filter((c) => !c.translation)) {
        if (translated >= DISTRACTOR_COUNT) break
        const index = this.queue.findIndex((c) => c.id === id)
        if (!(await this.ensureCard(index, run))) return false
        if (this.queue[index]?.translation) translated++
      }
      return true
    },
    // Blocks on what the question needs, then fills the next few cards in the background.
    // Any LLM failure halts the whole chain until the user retries.
    async prepareCurrent(withChoices = false) {
      if (this.llmErrorKey || !this.CURRENT) return
      const run = ++prepareRun
      this.ensuring = true
      try {
        if (!(await this.ensureCard(this.cursor, run))) return
        if (withChoices && !(await this.ensureDistractors(run))) return
      } finally {
        // Otherwise a newer run, or cancelPrepare(), owns the flag.
        if (run === prepareRun) this.ensuring = false
      }
      void this.prefetchAhead(run)
    },
    async prefetchAhead(run: number) {
      for (let i = 1; i <= PREFETCH_AHEAD; i++) {
        if (this.llmErrorKey || run !== prepareRun) return
        const idx = this.cursor + i
        if (idx >= this.queue.length) return
        if (!(await this.ensureCard(idx, run))) return
      }
    },
    retryLlm(withChoices = false) {
      this.llmErrorKey = null
      return this.prepareCurrent(withChoices)
    },
    // Leaving the review: no further LLM requests, and late results change nothing on screen.
    cancelPrepare() {
      prepareRun++
      this.ensuring = false
    },
    haltOnLlmError(err: unknown) {
      const res = axios.isAxiosError(err) ? err.response : undefined
      const message = String(res?.data?.message ?? '')
      const [code = '', detail = ''] = message.split(':')
      const key = LLM_ERROR_KEYS[code]
      if (!key) {
        // Not LLM-origin (our own 429, 5xx, network).
        this.llmErrorKey = requestErrorKey(err) ?? 'errors.serverError'
        toastRequestError(err)
        return
      }
      this.llmErrorKey = key
      useUiStore().toast('error', i18n.global.t(key, { provider: detail }), 6000)
    },
    reset() {
      this.cancelLoad()
      this.cancelPrepare()
      queueEpoch++
      pendingEnsures.clear()
      this.queue = []
      this.cursor = 0
      this.practiceMode = false
      this.llmErrorKey = null
    },
  },
})
