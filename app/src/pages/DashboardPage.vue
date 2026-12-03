<script setup lang="ts">
import axios from 'axios'
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import AppCard from '@/components/common/AppCard.vue'
import AppButton from '@/components/common/AppButton.vue'
import LlmSetupCard from '@/components/common/LlmSetupCard.vue'
import { useAuthStore } from '@/stores/auth.store'
import { useSettingsStore } from '@/stores/settings.store'
import { useUiStore } from '@/stores/ui.store'
import * as generationApi from '@/api/generation.api'
import * as cardsApi from '@/api/cards.api'
import * as llmKeysApi from '@/api/llmKeys.api'
import { genderArticle } from '@/utils/gender'
import type { GenerationStatusDto, CardDto, LlmProvider, MaskedKeyDto } from '@/types/domain'

const auth = useAuthStore()
const settings = useSettingsStore()
const ui = useUiStore()
const router = useRouter()
const { t } = useI18n()

const status = ref<GenerationStatusDto | null>(null)
const dueCards = ref<CardDto[]>([])
const practiceCount = ref(0)
const busy = ref(false)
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
const PREVIEW_COUNT = 5
const todayPreview = computed<CardDto[]>(() => dueCards.value.slice(0, PREVIEW_COUNT))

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

async function refresh() {
  const [s, due, k] = await Promise.all([
    generationApi.getStatus(),
    cardsApi.getDue(),
    llmKeysApi.listKeys(),
  ])
  status.value = s
  dueCards.value = due
  keys.value = k
  // The practice button only shows once nothing is due; its count is today's whole session.
  practiceCount.value = due.length === 0 ? (await cardsApi.getToday()).length : 0
}

onMounted(async () => {
  await settings.load()
  await refresh()
})

const POLL_INTERVAL_MS = 1500
// Cap the user-facing wait at ~15s (10 × 1.5s). The BullMQ job may keep
// running in the background; we tell the user to refresh rather than spin.
const POLL_MAX_ATTEMPTS = 10

const NO_NEW_WORDS_PREFIX = 'NO_NEW_WORDS:'

function parseNoNewWords(lastError: string | null): string[] | null {
  if (!lastError?.startsWith(NO_NEW_WORDS_PREFIX)) return null
  return lastError.slice(NO_NEW_WORDS_PREFIX.length).split(',').filter(Boolean)
}

// Each retry is one more user-confirmed request, so this can't loop on its own.
function confirmRetryNoNewWords(words: string[]): boolean {
  return window.confirm(
    words.length
      ? t('dashboard.noNewWordsRetry', { words: words.join(', ') })
      : t('dashboard.noNewWordsEmptyRetry'),
  )
}

interface Shortfall {
  got: number
  target: number
  words: string[]
  topUpsLeft: number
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

async function onGenerate(force = false) {
  if (force) {
    const ok = window.confirm(
      t('dashboard.regenerateConfirm', { count: settings.settings?.dailyNewCount ?? 5 }),
    )
    if (!ok) return
  }
  busy.value = true
  let alreadyHadWords: string[] | null = null
  let shortfall: Shortfall | null = null
  ui.beginBusy(t(force ? 'generation.regenerating' : 'generation.generating'))
  try {
    const res = await generationApi.generateToday({ force })
    if (res.status === 'already-done') {
      ui.toast('info', t('dashboard.deckAlreadySet'))
    } else {
      // lastError can fire transiently while BullMQ retries the job. Keep
      // polling until we see `done: true`, which means DailyGenerationLog
      // was committed — the authoritative signal that cards exist.
      let finalStatus: GenerationStatusDto | null = null
      let observedTransientError: string | null = null
      for (let i = 0; i < POLL_MAX_ATTEMPTS; i++) {
        await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS))
        finalStatus = await generationApi.getStatus()
        if (finalStatus.done) break
        alreadyHadWords = parseNoNewWords(finalStatus.lastError)
        if (alreadyHadWords) break
        if (finalStatus.lastError) observedTransientError = finalStatus.lastError
      }
      if (finalStatus?.done) {
        ui.toast('success', t('dashboard.generated', { count: finalStatus.cardIds.length }))
        const target = settings.settings?.dailyNewCount ?? 0
        if (finalStatus.cardIds.length < target) {
          shortfall = {
            got: finalStatus.cardIds.length,
            target,
            words: parseNoNewWords(finalStatus.lastError) ?? [],
            topUpsLeft: finalStatus.topUpsLeft,
          }
        }
      } else if (alreadyHadWords) {
        // Asked about after the busy overlay is gone, below.
      } else if (observedTransientError || finalStatus?.lastError) {
        ui.toast(
          'error',
          t('dashboard.generationFailed', {
            error: finalStatus?.lastError ?? observedTransientError ?? t('errors.unknown'),
          }),
        )
      } else {
        ui.toast('info', t('dashboard.generationStillRunning'))
      }
    }
    await refresh()
  } catch (err) {
    console.error('Generation error:', err)
    if (axios.isAxiosError(err)) {
      const status = err.response?.status
      const msg = String(err.response?.data?.message ?? '')
      if (status === 400 && msg.startsWith('LLM_PROVIDER_NOT_SET')) {
        ui.toast('error', t('dashboard.pickProvider'))
      } else if (status === 400 && msg.startsWith('LLM_API_KEY_MISSING')) {
        ui.toast('error', t('dashboard.addKey'))
      } else if (status === 429) {
        // interceptor already toasted
      } else if (status) {
        ui.toast(
          'error',
          t('dashboard.generationStatusError', { status, message: msg || t('errors.unknown') }),
        )
      } else {
        ui.toast('error', t('dashboard.generationNetworkError'))
      }
      await refresh()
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
  if (alreadyHadWords && confirmRetryNoNewWords(alreadyHadWords)) await onGenerate(false)
  else if (shortfall && confirmTopUp(shortfall))
    await onGenerateMore(shortfall.target - shortfall.got, true)
}

function onStart(mode: 'FLIP' | 'MULTIPLE_CHOICE') {
  const modeParam = mode === 'MULTIPLE_CHOICE' ? 'choice' : 'flip'
  router.push({ name: 'review', query: { mode: modeParam } })
}

function onPractice() {
  router.push({ name: 'review', query: { mode: 'flip', practice: 'true' } })
}

async function onGenerateMore(count = topUpCount.value, fillShortfall = false) {
  busy.value = true
  let alreadyHadWords: string[] | null = null
  let shortfall: Shortfall | null = null
  ui.beginBusy(t('dashboard.generateMoreQueued'))
  try {
    await generationApi.generateMore(count, fillShortfall)
    ui.toast('success', t('dashboard.generateMoreQueued'))
    // Poll until new cards show up (log.cardIds length grows)
    const before = status.value?.cardIds.length ?? 0
    let grew = false
    for (let i = 0; i < POLL_MAX_ATTEMPTS; i++) {
      await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS))
      const s = await generationApi.getStatus()
      if (s.done && s.cardIds.length > before) {
        const got = s.cardIds.length - before
        ui.toast('success', t('dashboard.generated', { count: got }))
        if (got < count)
          shortfall = {
            got,
            target: count,
            words: parseNoNewWords(s.lastError) ?? [],
            topUpsLeft: s.topUpsLeft,
          }
        grew = true
        break
      }
      alreadyHadWords = parseNoNewWords(s.lastError)
      if (alreadyHadWords) break
    }
    if (!grew && !alreadyHadWords) ui.toast('info', t('dashboard.generationStillRunning'))
    await refresh()
  } catch (err) {
    if (axios.isAxiosError(err)) {
      const msg = String(err.response?.data?.message ?? '')
      if (msg.startsWith('LLM_PROVIDER_NOT_SET')) {
        ui.toast('error', t('dashboard.pickProvider'))
      } else if (msg.startsWith('LLM_API_KEY_MISSING')) {
        ui.toast('error', t('dashboard.addKey'))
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
    await onGenerateMore(count, fillShortfall)
  else if (shortfall && confirmTopUp(shortfall))
    await onGenerateMore(shortfall.target - shortfall.got, true)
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

    <LlmSetupCard
      v-if="setupMissing"
      class="mb-6"
      :missing="setupMissing"
      :preferred-provider="preferredProvider"
    />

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
        <AppButton :disabled="!!setupMissing || busy" @click="onGenerate(false)">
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
          :disabled="!!setupMissing || busy"
          @click="onGenerate(true)"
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
          <AppButton variant="ghost" :disabled="!!setupMissing || busy" @click="onGenerateMore()">
            {{ busy ? t('common.loading') : t('dashboard.generateMore', { count: topUpCount }) }}
          </AppButton>
        </div>
      </div>
    </AppCard>

    <AppCard v-if="todayPreview.length">
      <h2 class="mb-3 text-lg font-semibold">{{ t('dashboard.preview') }}</h2>
      <ul class="divide-y divide-brand-100 dark:divide-surface-dark-muted">
        <li v-for="c in todayPreview" :key="c.id" class="py-3 flex justify-between">
          <span class="font-medium">
            <span v-if="genderArticle(c.languageCode, c.gender)" class="text-ink-muted mr-1">{{
              genderArticle(c.languageCode, c.gender)
            }}</span>
            {{ c.lemma }}
          </span>
          <span class="text-ink-muted">{{ c.translation }}</span>
        </li>
      </ul>
    </AppCard>
  </div>
</template>
