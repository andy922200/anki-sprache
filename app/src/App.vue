<script setup lang="ts">
import { watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import { useAuthStore } from '@/stores/auth.store'
import { useTheme } from '@/composables/useTheme'
import AppButton from '@/components/common/AppButton.vue'
import AppHeader from '@/components/layout/AppHeader.vue'
import AppSpinner from '@/components/common/AppSpinner.vue'
import AppToast from '@/components/common/AppToast.vue'
import GlobalBusyOverlay from '@/components/common/GlobalBusyOverlay.vue'

const auth = useAuthStore()
const route = useRoute()
const router = useRouter()
const { t } = useI18n()
useTheme()
// Kick off hydration eagerly. The router's beforeEach guard also awaits
// the same promise, so this just warms it up before navigation runs.
void auth.hydrate()

// The router guard only runs on navigation, so a session the server ends under an open page needs this.
watch(
  () => auth.sessionExpired,
  (expired) => {
    if (!expired || route.meta.public === true) return
    void router.replace({ name: 'login', query: { redirect: route.fullPath } })
  },
)

async function retrySessionCheck() {
  await auth.retryHydrate()
  // Re-run the router guard for the page we are on: it now knows whether to keep or redirect.
  await router.replace({ path: route.fullPath, force: true })
}
</script>

<template>
  <div v-if="!auth.hydrated" class="flex min-h-full items-center justify-center">
    <AppSpinner size="lg" :aria-label="t('common.loading')" />
  </div>
  <div v-else class="flex min-h-full flex-col">
    <AppHeader v-if="auth.IS_AUTHENTICATED" />
    <main class="flex-1" :class="{ 'pb-16 md:pb-0': auth.IS_AUTHENTICATED }">
      <div v-if="auth.hydrateFailed" class="mx-auto max-w-md space-y-4 px-4 py-16 text-center">
        <p>{{ t('errors.sessionCheckFailed') }}</p>
        <AppButton @click="retrySessionCheck">{{ t('common.retry') }}</AppButton>
      </div>
      <RouterView v-else />
    </main>
    <AppToast />
    <GlobalBusyOverlay />
  </div>
</template>
