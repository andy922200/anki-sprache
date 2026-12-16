import { defineStore } from 'pinia'
import type { UserSettingsDto } from '@/types/domain'
import * as settingsApi from '@/api/settings.api'

interface SettingsState {
  settings: UserSettingsDto | null
  loading: boolean
}

export const useSettingsStore = defineStore('settings', {
  state: (): SettingsState => ({
    settings: null,
    loading: false,
  }),
  actions: {
    async load() {
      this.loading = true
      try {
        this.settings = await settingsApi.getSettings()
      } finally {
        this.loading = false
      }
    },
    async update(patch: Partial<UserSettingsDto>) {
      this.settings = await settingsApi.patchSettings(patch)
    },
  },
})
