import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import * as usersApi from '@/api/users.api'
import { useAuthStore } from '@/stores/auth.store'
import { useUiStore } from '@/stores/ui.store'
import { browserTimezone } from '@/utils/browserTimezone'
import { buildTimezoneOption, isIanaTimezone } from './useTimezoneOptions'

const DISMISSED_KEY = 'timezoneHintDismissed'

/**
 * An account still on the default `UTC` while the browser is somewhere else: it can't tell
 * "never set" from "chose UTC", so the user is asked once instead of being changed silently.
 * The answer to "keep UTC" is remembered per browser, as a flag only (no zone or user data).
 */
export function useTimezoneHint() {
  const auth = useAuthStore()
  const ui = useUiStore()
  const { t, locale } = useI18n()

  const dismissed = ref(localStorage.getItem(DISMISSED_KEY) === 'true')
  const saving = ref(false)

  const suggestedTimezone = computed<string | null>(() => {
    if (dismissed.value || auth.user?.timezone !== 'UTC') return null
    const zone = browserTimezone()
    return zone && zone !== 'UTC' && isIanaTimezone(zone) ? zone : null
  })

  const suggestedLabel = computed(() =>
    suggestedTimezone.value
      ? buildTimezoneOption(suggestedTimezone.value, locale.value, new Date()).label
      : '',
  )

  function dismiss() {
    localStorage.setItem(DISMISSED_KEY, 'true')
    dismissed.value = true
  }

  /** Returns whether the zone was saved, so the caller can reload what depends on "today". */
  async function accept(): Promise<boolean> {
    const zone = suggestedTimezone.value
    if (!zone || saving.value) return false
    saving.value = true
    try {
      auth.setUser(await usersApi.patchMe({ timezone: zone }))
      ui.toast('success', t('dashboard.timezoneHint.saved'))
      return true
    } catch {
      ui.toast('error', t('dashboard.timezoneHint.failed'))
      return false
    } finally {
      saving.value = false
    }
  }

  return { suggestedTimezone, suggestedLabel, saving, accept, dismiss }
}
