<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { toastRequestError } from '@/composables/useAxios'
import { DISTRACTOR_COUNT, useCardsStore } from '@/stores/cards.store'
import { useUiStore } from '@/stores/ui.store'
import type { FsrsRating, ReviewMode } from '@/types/domain'
import FlipCard from '@/components/cards/FlipCard.vue'
import MultipleChoice from '@/components/cards/MultipleChoice.vue'
import RatingButtons from '@/components/cards/RatingButtons.vue'
import AppButton from '@/components/common/AppButton.vue'
import AppSpinner from '@/components/common/AppSpinner.vue'

// Keep in sync with MAX_REVIEW_DURATION_MS in server/src/config/limits.config.ts.
const MAX_REVIEW_DURATION_MS = 10 * 60000

type ReviewView = 'loading' | 'loadFailed' | 'llmError' | 'preparing' | 'card' | 'done'

const route = useRoute()
const router = useRouter()
const cards = useCardsStore()
const ui = useUiStore()
const { t } = useI18n()

// Work still pending when the page is left must not carry on: no listener, no LLM requests.
let hasLeft = false
// A second press while the first rating is saving would review the same card twice.
let isSaving = false

const mode = computed<ReviewMode>(() =>
  route.query.mode === 'choice' ? 'MULTIPLE_CHOICE' : 'FLIP',
)
const isPractice = computed(() => route.query.practice === 'true')
const isChoice = computed(() => mode.value === 'MULTIPLE_CHOICE')

const startedAt = ref(Date.now())
const lastChoiceCorrect = ref<boolean | null>(null)
const flipCardRef = ref<InstanceType<typeof FlipCard> | null>(null)
const loadFailed = ref(false)

const view = computed<ReviewView>(() => {
  if (cards.loading) return 'loading'
  if (loadFailed.value) return 'loadFailed'
  if (cards.CURRENT && cards.llmErrorKey) return 'llmError'
  if (cards.CURRENT && cards.ensuring) return 'preparing'
  return cards.CURRENT ? 'card' : 'done'
})

async function start() {
  loadFailed.value = false
  try {
    if (isPractice.value) {
      await cards.loadToday()
    } else if (cards.practiceMode || !cards.CURRENT) {
      // A practice queue never counts: its ratings are not saved. A queue fully consumed
      // (cursor past end) by a previous session is the same as an empty one.
      await cards.loadDue()
    }
  } catch (err) {
    loadFailed.value = true
    if (!hasLeft) toastRequestError(err)
    return
  }
  if (hasLeft) return
  await cards.prepareCurrent()
  if (hasLeft) return
  startedAt.value = Date.now()
  window.addEventListener('keydown', onKey)
}

onMounted(start)
onUnmounted(() => {
  hasLeft = true
  cards.cancelLoad()
  cards.cancelPrepare()
  window.removeEventListener('keydown', onKey)
})

const blocked = computed(() => cards.ensuring || !!cards.llmErrorKey)
async function rate(rating: FsrsRating) {
  if (isSaving || !cards.CURRENT || blocked.value) return
  isSaving = true
  const elapsed = Date.now() - startedAt.value
  // Idle past the limit (or a clock moved backwards) means the time is unreliable.
  const durationMs = elapsed < 0 || elapsed > MAX_REVIEW_DURATION_MS ? null : elapsed
  try {
    await cards.submitReview(rating, activeMode.value, durationMs)
    if (hasLeft) return
    lastChoiceCorrect.value = null
    await cards.prepareCurrent()
    startedAt.value = Date.now()
  } catch {
    ui.toast('error', t('review.saveFailed'))
  } finally {
    isSaving = false
  }
}

function onChoose(correct: boolean) {
  lastChoiceCorrect.value = correct
}

async function retry() {
  lastChoiceCorrect.value = null
  await cards.retryLlm()
  startedAt.value = Date.now()
}

function onKey(e: KeyboardEvent) {
  if (e.repeat || blocked.value) return
  // A focused card or button handles these keys itself.
  if ((e.key === ' ' || e.key === 'Enter') && e.target === document.body) {
    e.preventDefault()
    flipCardRef.value?.toggle()
  }
  if (activeMode.value === 'FLIP' || lastChoiceCorrect.value !== null) {
    if (e.key === '1') rate('AGAIN')
    if (e.key === '2') rate('HARD')
    if (e.key === '3') rate('GOOD')
    if (e.key === '4') rate('EASY')
  }
  if (e.key === 'p' || e.key === 'P') {
    flipCardRef.value?.playLemma()
  }
}

// A card without a translation would show up as a blank option.
const distractors = computed(() =>
  cards.queue.filter((c) => c.id !== cards.CURRENT?.id && c.translation),
)
const activeMode = computed<ReviewMode>(() =>
  isChoice.value && cards.CURRENT?.translation && distractors.value.length >= DISTRACTOR_COUNT
    ? 'MULTIPLE_CHOICE'
    : 'FLIP',
)

async function skip(): Promise<void> {
  cards.skipCurrent()
  lastChoiceCorrect.value = null
  await cards.prepareCurrent()
  startedAt.value = Date.now()
}
</script>

<template>
  <div class="mx-auto flex max-w-3xl flex-col items-center gap-6 p-4 pt-10 md:p-6">
    <div v-if="view === 'loading' || view === 'preparing'" class="flex flex-col items-center gap-3">
      <AppSpinner aria-hidden="true" />
      <p class="text-ink-muted">
        {{ t(view === 'loading' ? 'common.loading' : 'review.preparing') }}
      </p>
    </div>
    <div v-else-if="view === 'loadFailed'" class="flex flex-col items-center gap-3" role="alert">
      <p class="text-ink-muted">{{ t('review.loadFailed') }}</p>
      <AppButton @click="start">{{ t('review.retry') }}</AppButton>
    </div>
    <div
      v-else-if="view === 'llmError' && cards.llmErrorKey"
      class="flex flex-col items-center gap-3 text-center"
      role="alert"
    >
      <p class="text-ink-muted">{{ t(cards.llmErrorKey) }}</p>
      <div class="flex gap-2">
        <AppButton @click="retry">{{ t('review.retry') }}</AppButton>
        <AppButton variant="secondary" @click="skip">{{ t('review.skipCard') }}</AppButton>
        <AppButton variant="secondary" @click="router.push({ name: 'dashboard' })">
          {{ t('review.backDashboard') }}
        </AppButton>
      </div>
    </div>
    <div
      v-else-if="view === 'card' && cards.CURRENT"
      class="flex w-full flex-col items-center gap-6"
    >
      <p class="text-sm text-ink-muted">
        <span
          v-if="cards.practiceMode"
          class="mr-2 rounded-full bg-brand-100 px-2 py-0.5 text-xs text-brand-700 dark:bg-brand-700 dark:text-brand-50"
        >
          {{ t('review.practiceBadge') }}
        </span>
        {{ t('review.remaining', { count: cards.REMAINING }) }}
      </p>
      <FlipCard v-if="activeMode === 'FLIP'" ref="flipCardRef" :card="cards.CURRENT" />
      <MultipleChoice v-else :card="cards.CURRENT" :distractors="distractors" @choose="onChoose" />
      <RatingButtons v-if="activeMode === 'FLIP' || lastChoiceCorrect !== null" @rate="rate" />
    </div>
    <div v-else class="flex flex-col items-center gap-3 text-center">
      <h2 class="text-xl font-semibold">{{ t('review.allDone') }}</h2>
      <p class="text-ink-muted">{{ t('review.comeBack') }}</p>
      <AppButton @click="router.push({ name: 'dashboard' })">
        {{ t('review.backDashboard') }}
      </AppButton>
    </div>
  </div>
</template>
