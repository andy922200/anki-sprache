<script setup lang="ts">
type SpinnerSize = 'sm' | 'md' | 'lg'

const SIZE_CLASSES: Record<SpinnerSize, string> = {
  sm: 'h-6 w-6 border-2',
  md: 'h-7 w-7 border-[3px]',
  lg: 'h-8 w-8 border-[3px]',
}

interface Props {
  size?: SpinnerSize
}
withDefaults(defineProps<Props>(), { size: 'md' })
</script>

<template>
  <span
    class="inline-block shrink-0 animate-spin rounded-full border-brand-500 border-t-transparent [animation-duration:0.9s]"
    :class="SIZE_CLASSES[size]"
  />
</template>
