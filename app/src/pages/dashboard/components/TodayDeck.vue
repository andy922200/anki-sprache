<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import AppButton from '@/components/common/AppButton.vue'
import type { GenerationStatusDto } from '@/types/domain'

interface Props {
  status: GenerationStatusDto
  dailyNewCount: number
  disabled: boolean
  regenerate: () => void
  fillShortfall: (count: number) => void
}
const props = defineProps<Props>()
const { t } = useI18n()

// Deck size can fall short of the daily target (LLM couldn't fill it); once
// "top up" pushes it past the target a plain count reads better than "7 / 5".
const deckSummary = computed<string>(() => {
  const count = props.status.cardIds.length
  const target = props.dailyNewCount
  const provider = props.status.provider
  const short = count < target
  if (provider) {
    return t(
      short ? 'dashboard.deckSummaryShortWithProvider' : 'dashboard.deckSummaryWithProvider',
      { count, target, provider },
    )
  }
  return t(short ? 'dashboard.deckSummaryShort' : 'dashboard.deckSummary', { count, target })
})
const shortfallCount = computed<number>(() =>
  Math.max(0, props.dailyNewCount - props.status.cardIds.length),
)
</script>

<template>
  <div class="flex flex-col items-start gap-3 md:flex-row md:items-start md:justify-between">
    <div class="flex-1">
      <h2 class="text-lg font-semibold">{{ t('dashboard.todayDeck') }}</h2>
      <p class="mt-1 text-sm text-ink-muted">
        {{ deckSummary }}
      </p>
    </div>
    <div class="flex flex-wrap gap-2">
      <AppButton
        v-if="status.deckVersion && shortfallCount > 0"
        variant="secondary"
        size="sm"
        :disabled="disabled || status.topUpsLeft === 0"
        @click="fillShortfall(shortfallCount)"
      >
        {{ t('dashboard.fillShortfall', { count: shortfallCount }) }}
      </AppButton>
      <AppButton variant="secondary" size="sm" :disabled="disabled" @click="regenerate()">
        {{ t('dashboard.regenerate') }}
      </AppButton>
    </div>
  </div>
</template>
