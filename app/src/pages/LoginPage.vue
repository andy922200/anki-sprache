<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useAuthStore } from '@/stores/auth.store'
import { useUiStore } from '@/stores/ui.store'
import { useIsDark } from '@/composables/useTheme'
import * as authApi from '@/api/auth.api'
import { loadGoogleIdentity } from '@/utils/googleIdentity'
import AppCard from '@/components/common/AppCard.vue'
import ThemeToggle from '@/components/common/ThemeToggle.vue'

const auth = useAuthStore()
const ui = useUiStore()
const router = useRouter()
const route = useRoute()
const { t } = useI18n()
const { isDark } = useIsDark()

const buttonEl = ref<HTMLDivElement | null>(null)
const loading = ref(false)
// Set once initialize() has run; the button cannot be drawn before that.
let readyGoogleId: typeof google.accounts.id | null = null

const renderGoogleButton = (): void => {
  if (!readyGoogleId || !buttonEl.value) return
  readyGoogleId.renderButton(buttonEl.value, {
    type: 'standard',
    theme: isDark.value ? 'outline_dark' : 'outline',
    size: 'large',
    shape: 'pill',
    width: 280,
  })
}

watch(isDark, renderGoogleButton)

onMounted(async () => {
  const googleId = await loadGoogleIdentity()
  // The page was left while the script was still loading.
  if (!buttonEl.value) return
  if (!googleId) {
    ui.toast('error', t('login.scriptNotLoaded'))
    return
  }
  googleId.initialize({
    client_id: import.meta.env.VITE_GOOGLE_CLIENT_ID,
    callback: async (response: google.accounts.id.CredentialResponse) => {
      if (!response.credential) return
      loading.value = true
      try {
        const { accessToken, user } = await authApi.googleLogin(response.credential)
        auth.setAccessToken(accessToken)
        auth.setUser(user)
        const next = typeof route.query.redirect === 'string' ? route.query.redirect : '/'
        router.push(next)
      } catch {
        ui.toast('error', t('login.failed'))
      } finally {
        loading.value = false
      }
    },
  })
  readyGoogleId = googleId
  renderGoogleButton()
})
</script>

<template>
  <div class="flex min-h-[calc(100vh-0)] flex-col">
    <div class="flex items-center justify-end p-4">
      <ThemeToggle />
    </div>
    <div class="flex flex-1 items-center justify-center px-4">
      <AppCard padding="lg" class="w-full max-w-md text-center">
        <h1 class="mb-2 text-3xl font-semibold">
          <span class="text-brand-500">Anki</span>
          <span class="text-ink-muted">·</span>
          Sprache
        </h1>
        <p class="mb-6 text-sm text-ink-muted">{{ t('login.subtitle') }}</p>
        <div class="flex justify-center">
          <!-- A dark page puts an opaque white backdrop behind Google's light-scheme iframe. -->
          <div ref="buttonEl" class="scheme-light" />
        </div>
        <p v-if="loading" class="mt-4 text-sm text-ink-muted">{{ t('login.signingIn') }}</p>
      </AppCard>
    </div>
  </div>
</template>
