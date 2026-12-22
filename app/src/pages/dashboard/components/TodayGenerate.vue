<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import AppButton from '@/components/common/AppButton.vue'

interface Props {
  dailyNewCount: number
  disabled: boolean
  generate: () => void
}
defineProps<Props>()
const { t } = useI18n()
</script>

<template>
  <div class="flex flex-col items-start gap-3 md:flex-row md:items-center md:justify-between">
    <div>
      <h2 class="text-lg font-semibold">
        {{ t('dashboard.todayWords', { count: dailyNewCount }) }}
      </h2>
      <p class="text-sm text-ink-muted">{{ t('dashboard.generatePrompt') }}</p>
    </div>
    <AppButton :disabled="disabled" @click="generate()">
      {{ t('dashboard.generateBtn') }}
    </AppButton>
  </div>
</template>
