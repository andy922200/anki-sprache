<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import AppCard from '@/components/common/AppCard.vue'
import AppButton from '@/components/common/AppButton.vue'
import LlmSetupCard from '@/components/common/LlmSetupCard.vue'
import type { ApiRequestConfig } from '@/composables/useAxios'
import { useDailyGeneration } from '@/composables/useDailyGeneration'
import { useTimezoneHint } from '@/composables/useTimezoneHint'
import { useAuthStore } from '@/stores/auth.store'
import { useSettingsStore } from '@/stores/settings.store'
import { articlePrefix } from '@/utils/article'
import * as generationApi from '@/api/generation.api'
import * as cardsApi from '@/api/cards.api'
import * as llmKeysApi from '@/api/llmKeys.api'
import type { GenerationStatusDto, CardDto, LlmProvider, MaskedKeyDto } from '@/types/domain'

const auth = useAuthStore()
const settings = useSettingsStore()
const router = useRouter()
const { t } = useI18n()

const status = ref<GenerationStatusDto | null>(null)
const dueCards = ref<CardDto[]>([])
const practiceCount = ref(0)
const keys = ref<MaskedKeyDto[]>([])

const dailyNewCount = computed<number>(() => settings.settings?.dailyNewCount ?? 5)
const dueCount = computed<number>(() => dueCards.value.length)
// dueCount is capped at maxDueCards, so a daily target above the cap would
// otherwise look permanently "low".
const topUpTarget = computed<number>(() =>
  Math.min(dailyNewCount.value, settings.settings?.maxDueCards ?? dailyNewCount.value),
)
// Deck size can fall short of the daily target (LLM couldn't fill it); once
// "top up" pushes it past the target a plain count reads better than "7 / 5".
const deckSummary = computed<string>(() => {
  const count = status.value?.cardIds.length ?? 0
  const target = dailyNewCount.value
  const provider = status.value?.provider
  const short = count < target
  if (provider) {
    return t(
      short ? 'dashboard.deckSummaryShortWithProvider' : 'dashboard.deckSummaryWithProvider',
      {
        count,
        target,
        provider,
      },
    )
  }
  return t(short ? 'dashboard.deckSummaryShort' : 'dashboard.deckSummary', { count, target })
})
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
// has dropped below the user's daily target. Keeping the trigger explicit
// (BYOK pays per LLM call) — we only surface the CTA, never auto-generate.
const showTopUp = computed<boolean>(
  () =>
    !!status.value?.done && status.value.cardIds.length > 0 && dueCount.value < topUpTarget.value,
)
const topUpCount = computed<number>(() => Math.max(1, topUpTarget.value - dueCount.value))

const preferredProvider = computed<LlmProvider | null>(
  () => settings.settings?.preferredLlmProvider ?? null,
)

const setupMissing = computed<'provider' | 'key' | null>(() => {
  if (!settings.settings) return null
  if (!preferredProvider.value) return 'provider'
  const hasKey = keys.value.some((k) => k.provider === preferredProvider.value)
  return hasKey ? null : 'key'
})

const languageUnavailable = computed<boolean>(() => status.value?.targetLanguageEnabled === false)

const cannotGenerate = computed<boolean>(() => !!setupMissing.value || languageUnavailable.value)

async function refresh(config?: ApiRequestConfig) {
  const [s, due, k] = await Promise.all([
    generationApi.getStatus(config),
    cardsApi.getDue(config),
    llmKeysApi.listKeys(config),
  ])
  status.value = s
  dueCards.value = due
  keys.value = k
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

onMounted(async () => {
  await settings.load()
  await refresh()
})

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
        {{ t('dashboard.target') }}:
        <strong>{{ settings.settings?.targetLanguageCode ?? '—' }}</strong> ·
        {{ t('dashboard.level') }}: <strong>{{ settings.settings?.cefrLevel ?? '—' }}</strong> ·
        {{ t('dashboard.dailyNew') }}:
        <strong>{{ settings.settings?.dailyNewCount ?? '—' }}</strong>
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

    <LlmSetupCard
      v-if="setupMissing"
      class="mb-6"
      :missing="setupMissing"
      :preferred-provider="preferredProvider"
    />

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

    <AppCard v-if="!status?.done" class="mb-6">
      <div class="flex flex-col items-start gap-3 md:flex-row md:items-center md:justify-between">
        <div>
          <h2 class="text-lg font-semibold">
            {{ t('dashboard.todayWords', { count: settings.settings?.dailyNewCount ?? 5 }) }}
          </h2>
          <p class="text-sm text-ink-muted">{{ t('dashboard.generatePrompt') }}</p>
        </div>
        <AppButton :disabled="cannotGenerate || busy" @click="generate(false)">
          {{ t('dashboard.generateBtn') }}
        </AppButton>
      </div>
    </AppCard>

    <AppCard v-else class="mb-6">
      <div class="flex flex-col items-start gap-3 md:flex-row md:items-start md:justify-between">
        <div class="flex-1">
          <h2 class="text-lg font-semibold">{{ t('dashboard.todayDeck') }}</h2>
          <p class="mt-1 text-sm text-ink-muted">
            {{ deckSummary }}
          </p>
        </div>
        <AppButton
          variant="secondary"
          size="sm"
          :disabled="cannotGenerate || busy"
          @click="generate(true)"
        >
          {{ t('dashboard.regenerate') }}
        </AppButton>
      </div>
    </AppCard>

    <AppCard class="mb-6">
      <h2 class="text-lg font-semibold">{{ t('dashboard.dueNow') }}</h2>
      <p class="mt-1 text-sm text-ink-muted">
        {{ t('dashboard.cardsReady', dueCount, { named: { count: dueCount } }) }}
      </p>
      <div v-if="dueCount > 0" class="mt-4 flex flex-wrap gap-2">
        <AppButton @click="onStart('FLIP')">{{ t('dashboard.startFlip') }}</AppButton>
        <AppButton variant="secondary" @click="onStart('MULTIPLE_CHOICE')">
          {{ t('dashboard.multipleChoice') }}
        </AppButton>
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
