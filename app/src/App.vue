<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { useAuthStore } from '@/stores/auth.store'
import { useTheme } from '@/composables/useTheme'
import AppHeader from '@/components/layout/AppHeader.vue'
import AppSpinner from '@/components/common/AppSpinner.vue'
import AppToast from '@/components/common/AppToast.vue'
import GlobalBusyOverlay from '@/components/common/GlobalBusyOverlay.vue'

const auth = useAuthStore()
const { t } = useI18n()
useTheme()
// Kick off hydration eagerly. The router's beforeEach guard also awaits
// the same promise, so this just warms it up before navigation runs.
void auth.hydrate()
</script>

<template>
  <div v-if="!auth.hydrated" class="flex min-h-full items-center justify-center">
    <AppSpinner size="lg" :aria-label="t('common.loading')" />
  </div>
  <div v-else class="flex min-h-full flex-col">
    <AppHeader v-if="auth.IS_AUTHENTICATED" />
    <main class="flex-1" :class="{ 'pb-16 md:pb-0': auth.IS_AUTHENTICATED }">
      <RouterView />
    </main>
    <AppToast />
    <GlobalBusyOverlay />
  </div>
</template>
