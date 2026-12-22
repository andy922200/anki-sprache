<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { useUiStore, type ThemePref } from '@/stores/ui.store'

const ui = useUiStore()
const { t } = useI18n()

const options: { value: ThemePref; label: string; nameKey: string }[] = [
  { value: 'LIGHT', label: '☀', nameKey: 'theme.light' },
  { value: 'SYSTEM', label: '⌘', nameKey: 'theme.system' },
  { value: 'DARK', label: '☾', nameKey: 'theme.dark' },
]
</script>

<template>
  <div
    class="inline-flex rounded-lg bg-surface-muted p-0.5 dark:bg-surface-dark-muted"
    role="radiogroup"
    :aria-label="t('settings.theme')"
  >
    <button
      v-for="opt in options"
      :key="opt.value"
      type="button"
      class="px-2.5 py-1 text-sm rounded-md transition"
      :class="
        ui.themePref === opt.value
          ? 'bg-white shadow-sm text-ink dark:bg-surface-dark dark:text-ink-invert'
          : 'text-ink-muted hover:text-ink dark:hover:text-ink-invert'
      "
      :aria-checked="ui.themePref === opt.value"
      :aria-label="t(opt.nameKey)"
      :title="t(opt.nameKey)"
      role="radio"
      @click="ui.setTheme(opt.value)"
    >
      {{ opt.label }}
    </button>
  </div>
</template>
