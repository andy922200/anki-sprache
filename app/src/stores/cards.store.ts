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
  LLM_MATERIAL_UNAVAILABLE: 'errors.materialUnavailable',
  LLM_RATE_LIMITED: 'errors.llmRateLimited',
  LLM_UPSTREAM_ERROR: 'errors.materialUnavailable',
  LLM_INVALID_RESPONSE: 'errors.materialUnavailable',
  EXAMPLES_GENERATION_IN_PROGRESS: 'errors.examplesInProgress',
}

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
        if (run !== prepareRun) return false
        if (card.translation || card.examples.some((example) => example.translation)) return true
        this.haltOnLlmError(err)
        return false
      }
      return run === prepareRun
    },
    async prepareCurrent() {
      if (this.llmErrorKey || !this.CURRENT || this.practiceMode) return
      const run = ++prepareRun
      this.ensuring = true
      try {
        await this.ensureCard(this.cursor, run)
      } finally {
        if (run === prepareRun) this.ensuring = false
      }
    },
    retryLlm() {
      this.llmErrorKey = null
      return this.prepareCurrent()
    },
    skipCurrent() {
      this.cursor++
      this.llmErrorKey = null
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
