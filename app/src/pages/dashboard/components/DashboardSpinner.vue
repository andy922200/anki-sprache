<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import AppSpinner from '@/components/common/AppSpinner.vue'

const { t } = useI18n()
</script>

<template>
  <div class="flex items-center justify-center" role="status">
    <AppSpinner aria-hidden="true" />
    <span class="sr-only">{{ t('common.loading') }}</span>
  </div>
</template>
