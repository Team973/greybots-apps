<script setup lang="ts">
import { computed } from 'vue'
import type { Comm } from '@/lib/api'
import { commText } from '@/lib/format'

const props = defineProps<{ comm: Comm; juicy?: boolean }>()
const tone = computed(() => ({ online: 'ok', partial: 'warn', lost: 'crit', missing: 'warn', absent: '' })[props.comm])
const text = computed(() => commText[props.comm])
</script>

<template>
  <span class="pill" :class="tone" :title="text.juice ? `${text.label} (${text.juice})` : text.label">
    <span class="dot" />{{ text.label }}<span v-if="juicy && text.juice" class="juice-word">· {{ text.juice }}</span>
  </span>
</template>

<style scoped>
.juice-word {
  font-weight: 500;
  opacity: 0.8;
}
</style>
