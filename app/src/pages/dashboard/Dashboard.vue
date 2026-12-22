<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import AppCard from '@/components/common/AppCard.vue'
import AppButton from '@/components/common/AppButton.vue'
import DashboardSpinner from '@/pages/dashboard/components/DashboardSpinner.vue'
import TodayDeck from '@/pages/dashboard/components/TodayDeck.vue'
import TodayGenerate from '@/pages/dashboard/components/TodayGenerate.vue'
import TodayLoadFailed from '@/pages/dashboard/components/TodayLoadFailed.vue'
import type { ApiRequestConfig } from '@/composables/useAxios'
import { useDailyGeneration } from '@/composables/useDailyGeneration'
import { useTimezoneHint } from '@/composables/useTimezoneHint'
import { useAuthStore } from '@/stores/auth.store'
import { useSettingsStore } from '@/stores/settings.store'
import { articlePrefix } from '@/utils/article'
import * as generationApi from '@/api/generation.api'
import * as cardsApi from '@/api/cards.api'
import type { GenerationStatusDto, CardDto } from '@/types/domain'

defineOptions({ name: 'Dashboard' })

const auth = useAuthStore()
const settings = useSettingsStore()
const router = useRouter()
const { t } = useI18n()

const status = ref<GenerationStatusDto | null>(null)
const dueCards = ref<CardDto[]>([])
// Everything that is due, including what does not fit in one session; null when unknown.
const dueTotal = ref<number | null>(null)
const practiceCount = ref(0)
const loadFailed = ref(false)

enum DashboardView {
  LOADING = 'LOADING',
  LOAD_FAILED = 'LOAD_FAILED',
  GENERATE = 'GENERATE',
  DECK = 'DECK',
}

// Until the server has answered, nothing about today may be assumed.
const view = computed<DashboardView>(() => {
  if (loadFailed.value) return DashboardView.LOAD_FAILED
  if (!status.value) return DashboardView.LOADING
  return status.value.done ? DashboardView.DECK : DashboardView.GENERATE
})

const targetName = computed<string>(() => {
  const code = settings.settings?.targetLanguageCode
  return code ? t(`languages.${code}`) : '—'
})
const dailyNewCount = computed<number>(() => settings.settings?.dailyNewCount ?? 5)
const dueCount = computed<number>(() => dueCards.value.length)
const dueSummary = computed<string>(() => {
  const count = dueCount.value
  const total = dueTotal.value
  if (total !== null && total > count) return t('dashboard.cardsReadyOfTotal', { total, count })
  return t('dashboard.cardsReady', count, { named: { count } })
})
// dueCount is capped at maxDueCards, so a daily target above the cap would
// otherwise look permanently "low".
const topUpTarget = computed<number>(() =>
  Math.min(dailyNewCount.value, settings.settings?.maxDueCards ?? dailyNewCount.value),
)
interface PreviewItem {
  id: string
  articlePrefix: string
  lemma: string
  translation: string
}

const PREVIEW_COUNT = 5
const todayPreview = computed<PreviewItem[]>(() =>
  dueCards.value.slice(0, PREVIEW_COUNT).map((c) => ({
    id: c.id,
    articlePrefix: articlePrefix(c.article),
    lemma: c.lemma,
    translation: c.translation,
  })),
)

// "Top up" affordance shows whenever today's deck exists and the due queue
// has dropped below the user's daily target.
const showTopUp = computed<boolean>(
  () =>
    !!status.value?.done && status.value.cardIds.length > 0 && dueCount.value < topUpTarget.value,
)
const topUpCount = computed<number>(() => Math.max(1, topUpTarget.value - dueCount.value))
const languageUnavailable = computed<boolean>(() => status.value?.targetLanguageEnabled === false)

const cannotGenerate = computed<boolean>(() => languageUnavailable.value)

// Only adds detail to a sentence: the page must still load against an API without it.
async function fetchDueTotal(): Promise<number | null> {
  try {
    return await cardsApi.getDueCount({ skipErrorToast: true })
  } catch {
    return null
  }
}

async function refresh(config?: ApiRequestConfig) {
  const [s, due, total] = await Promise.all([
    generationApi.getStatus(config),
    cardsApi.getDue(config),
    fetchDueTotal(),
  ])
  status.value = s
  dueCards.value = due
  dueTotal.value = total
  // The practice button only shows once nothing is due; its count is today's whole session.
  practiceCount.value = due.length === 0 ? (await cardsApi.getToday(config)).length : 0
}

// After refresh(), not with the other composables: it takes status and refresh.
const { busy, generate, generateMore } = useDailyGeneration({ status, refresh })

const {
  suggestedTimezone,
  suggestedLabel,
  saving: savingTimezone,
  accept: acceptSuggestedTimezone,
  dismiss: keepUtc,
} = useTimezoneHint()

// "Today" is the user's local day, so what the server reports changes with the timezone.
async function acceptTimezone() {
  if (await acceptSuggestedTimezone()) await refresh()
}

async function load() {
  loadFailed.value = false
  try {
    await settings.load()
    await refresh()
  } catch {
    // The request error has already been toasted by the axios interceptor.
    loadFailed.value = true
  }
}

onMounted(load)

function onStart(mode: 'FLIP' | 'MULTIPLE_CHOICE') {
  const modeParam = mode === 'MULTIPLE_CHOICE' ? 'choice' : 'flip'
  router.push({ name: 'review', query: { mode: modeParam } })
}

function onPractice() {
  router.push({ name: 'review', query: { mode: 'flip', practice: 'true' } })
}
</script>

<template>
  <div class="mx-auto max-w-3xl p-4 md:p-6">
    <AppCard padding="lg" class="mb-6">
      <h1 class="text-2xl font-semibold">
        {{
          t('dashboard.greeting', {
            name: auth.user?.displayName ?? t('dashboard.defaultName'),
          })
        }}
      </h1>
      <p class="mt-1 text-sm text-ink-muted">
        {{ t('dashboard.target') }}<strong>{{ targetName }}</strong> · {{ t('dashboard.level')
        }}<strong>{{ settings.settings?.cefrLevel ?? '—' }}</strong> · {{ t('dashboard.dailyNew')
        }}<strong>{{ settings.settings?.dailyNewCount ?? '—' }}</strong>
      </p>
    </AppCard>

    <AppCard v-if="suggestedTimezone" class="mb-6">
      <div class="flex flex-col items-start gap-3 md:flex-row md:items-center md:justify-between">
        <p class="text-sm text-ink-muted">
          {{ t('dashboard.timezoneHint.message', { zone: suggestedLabel }) }}
        </p>
        <div class="flex shrink-0 gap-2">
          <AppButton class="whitespace-nowrap" :disabled="savingTimezone" @click="acceptTimezone">
            {{ t('dashboard.timezoneHint.accept') }}
          </AppButton>
          <AppButton
            variant="secondary"
            class="whitespace-nowrap"
            :disabled="savingTimezone"
            @click="keepUtc"
          >
            {{ t('dashboard.timezoneHint.keep') }}
          </AppButton>
        </div>
      </div>
    </AppCard>

    <AppCard v-if="languageUnavailable" class="mb-6">
      <div class="flex flex-col items-start gap-3 md:flex-row md:items-center md:justify-between">
        <p class="text-sm text-ink-muted">{{ t('dashboard.languageUnavailable') }}</p>
        <AppButton
          variant="secondary"
          class="shrink-0 whitespace-nowrap"
          @click="router.push({ name: 'settings' })"
        >
          {{ t('dashboard.languageUnavailableAction') }}
        </AppButton>
      </div>
    </AppCard>

    <AppCard v-if="status?.suggestHigherLevel" class="mb-6">
      <div class="flex flex-col items-start gap-3 md:flex-row md:items-center md:justify-between">
        <p class="text-sm text-ink-muted">{{ t('dashboard.levelHint') }}</p>
        <AppButton
          variant="secondary"
          class="shrink-0 whitespace-nowrap"
          @click="router.push({ name: 'settings' })"
        >
          {{ t('dashboard.levelHintAction') }}
        </AppButton>
      </div>
    </AppCard>

    <AppCard class="mb-6">
      <DashboardSpinner v-if="view === DashboardView.LOADING" class="min-h-14" />
      <TodayLoadFailed v-if="view === DashboardView.LOAD_FAILED" :retry="load" />
      <TodayGenerate
        v-if="view === DashboardView.GENERATE"
        :daily-new-count="dailyNewCount"
        :disabled="cannotGenerate || busy"
        :generate="() => generate(false)"
      />
      <TodayDeck
        v-if="view === DashboardView.DECK && status"
        :status="status"
        :daily-new-count="dailyNewCount"
        :disabled="cannotGenerate || busy"
        :regenerate="() => generate(true)"
        :fill-shortfall="(count) => generateMore(count, true)"
      />
    </AppCard>

    <AppCard v-if="view !== DashboardView.LOAD_FAILED" class="mb-6">
      <h2 class="text-lg font-semibold">{{ t('dashboard.dueNow') }}</h2>
      <DashboardSpinner v-if="view === DashboardView.LOADING" class="mt-4" />
      <p v-else class="mt-1 text-sm text-ink-muted">
        {{ dueSummary }}
      </p>
      <div v-if="dueCount > 0" class="mt-4">
        <p id="review-mode-label" class="mb-2 text-sm font-medium">
          {{ t('dashboard.chooseMode') }}
        </p>
        <div class="flex flex-wrap gap-2" role="group" aria-labelledby="review-mode-label">
          <AppButton @click="onStart('FLIP')">{{ t('dashboard.startFlip') }}</AppButton>
          <AppButton variant="secondary" @click="onStart('MULTIPLE_CHOICE')">
            {{ t('dashboard.multipleChoice') }}
          </AppButton>
        </div>
      </div>
      <div v-if="showTopUp" class="mt-4">
        <p class="mb-3 text-sm text-ink-muted">
          {{
            dueCount === 0
              ? t('dashboard.caughtUp')
              : t('dashboard.runningLow', { count: dueCount, target: topUpTarget })
          }}
        </p>
        <div class="flex flex-wrap gap-2">
          <AppButton v-if="dueCount === 0" variant="secondary" :disabled="busy" @click="onPractice">
            {{ t('dashboard.practiceAgain', { count: practiceCount }) }}
          </AppButton>
          <AppButton
            variant="ghost"
            :disabled="cannotGenerate || busy"
            @click="generateMore(topUpCount)"
          >
            {{ busy ? t('common.loading') : t('dashboard.generateMore', { count: topUpCount }) }}
          </AppButton>
        </div>
      </div>
    </AppCard>

    <AppCard v-if="todayPreview.length">
      <h2 class="mb-3 text-lg font-semibold">{{ t('dashboard.preview') }}</h2>
      <ul class="divide-y divide-brand-100 dark:divide-surface-dark-muted">
        <li v-for="c in todayPreview" :key="c.id" class="py-3 flex justify-between">
          <span class="font-medium"
            ><span v-if="c.articlePrefix" class="text-ink-muted">{{ c.articlePrefix }}</span
            >{{ c.lemma }}</span
          >
          <span class="text-ink-muted">{{ c.translation }}</span>
        </li>
      </ul>
    </AppCard>
  </div>
</template>
