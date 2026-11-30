<script setup lang="ts">
import { computed, ref } from 'vue'
import type { Alert } from '@/lib/api'
import { age } from '@/lib/format'
import { serviceNow } from '@/lib/live'

const props = defineProps<{ alerts: Alert[]; collapsedAfter?: number }>()
const expanded = ref(false)
const shown = computed(() =>
  props.collapsedAfter && !expanded.value ? props.alerts.slice(0, props.collapsedAfter) : props.alerts
)
</script>

<template>
  <ul class="alerts">
    <li v-for="a in shown" :key="a.code + ':' + a.node_id" :class="a.level">
      <span class="badge">{{ a.level === 'critical' ? '!' : a.level === 'warning' ? '▲' : 'i' }}</span>
      <RouterLink v-if="a.node_id !== null" :to="`/channel/${a.node_id}`" class="msg">{{ a.message }}</RouterLink>
      <span v-else class="msg">{{ a.message }}</span>
      <span class="muted small when">{{ age(serviceNow() - a.since_ms) }}</span>
    </li>
  </ul>
  <button
    v-if="collapsedAfter && alerts.length > collapsedAfter"
    class="ghost more"
    @click="expanded = !expanded"
  >
    {{ expanded ? 'Show fewer' : `Show all ${alerts.length}` }}
  </button>
</template>

<style scoped>
.alerts {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 6px;
}
li {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 10px;
  border-radius: 10px;
  background: var(--surface-2);
}
li.critical {
  background: var(--crit-bg);
}
li.warning {
  background: var(--warn-bg);
}
.badge {
  flex: none;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  font-size: 0.75rem;
  font-weight: 800;
  color: #fff;
  background: var(--stale);
}
.critical .badge {
  background: var(--crit);
}
.warning .badge {
  background: var(--warn);
}
.msg {
  flex: 1;
  color: inherit;
  text-decoration: none;
  min-width: 0;
}
a.msg:hover {
  text-decoration: underline;
}
.when {
  flex: none;
}
.more {
  margin-top: 6px;
}
</style>
