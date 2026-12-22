<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import AppButton from '@/components/common/AppButton.vue'

interface Props {
  retry: () => void
}
defineProps<Props>()
const { t } = useI18n()
</script>

<template>
  <div
    class="flex flex-col items-start gap-3 md:flex-row md:items-center md:justify-between"
    role="alert"
  >
    <p class="text-sm text-ink-muted">{{ t('dashboard.loadFailed') }}</p>
    <AppButton class="shrink-0" @click="retry()">{{ t('common.retry') }}</AppButton>
  </div>
</template>
