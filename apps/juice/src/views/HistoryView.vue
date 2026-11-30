<script setup lang="ts">
// Compare one measurement across channels, and export.
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import LineChart, { type Line } from '@/components/LineChart.vue'
import { api, type SeriesField } from '@/lib/api'
import { live } from '@/lib/live'

const metrics: { field: SeriesField; label: string; unit: string; div: number; digits: number }[] = [
  { field: 'current_ma', label: 'Current', unit: 'A', div: 1000, digits: 2 },
  { field: 'voltage_mv', label: 'Voltage', unit: 'V', div: 1000, digits: 2 },
  { field: 'power_mw', label: 'Power', unit: 'W', div: 1000, digits: 1 },
  { field: 'temp_dc', label: 'Sensor temperature', unit: '°C', div: 10, digits: 1 },
  { field: 'charge_uah', label: 'Charge since reset', unit: 'Ah', div: 1e6, digits: 3 },
  { field: 'energy_mwh', label: 'Energy since reset', unit: 'Wh', div: 1000, digits: 2 }
]
const ranges = [
  { label: '1 h', ms: 3600_000 },
  { label: '6 h', ms: 6 * 3600_000 },
  { label: '24 h', ms: 86400_000 },
  { label: '7 d', ms: 7 * 86400_000 }
]
// Distinct line colors: the theme's juice first, then fixed hues.
const palette = ['var(--juice)', '#2a9d8f', '#e76f51', '#457b9d', '#9c6ade', '#e9c46a', '#d62868', '#43aa8b', '#8d6e63', '#577590', '#f3722c', '#90be6d', '#277da1', '#b5179e', '#6c757d', '#ffb703']

const metric = ref<SeriesField>('current_ma')
const range = ref(ranges[0].ms)
const channels = computed(() => live.snapshot?.channels ?? [])
const selected = ref<number[]>([])
const toMs = ref(Date.now())
const data = ref<Record<number, [number, number | null][]>>({})
const error = ref<string | null>(null)

watch(
  channels,
  (cs) => {
    if (!selected.value.length && cs.length) selected.value = cs.filter((c) => c.comm !== 'missing').map((c) => c.node_id)
  },
  { immediate: true }
)

async function load() {
  toMs.value = Date.now()
  const from = toMs.value - range.value
  try {
    const results = await Promise.all(selected.value.map((n) => api.series(n, [metric.value], from, toMs.value, 400)))
    const out: Record<number, [number, number | null][]> = {}
    selected.value.forEach((n, i) => (out[n] = results[i].series[metric.value] ?? []))
    data.value = out
    error.value = null
  } catch (e) {
    error.value = (e as Error).message
  }
}

let timer: number | undefined
onMounted(() => {
  load()
  timer = window.setInterval(load, 10_000)
})
onBeforeUnmount(() => window.clearInterval(timer))
watch([metric, range, selected], load, { deep: true })

const m = computed(() => metrics.find((x) => x.field === metric.value)!)
const lines = computed<Line[]>(() =>
  selected.value
    .slice()
    .sort((a, b) => a - b)
    .map((n) => ({
      label: channels.value.find((c) => c.node_id === n)?.label ?? `Node ${n}`,
      color: palette[n % palette.length],
      points: (data.value[n] ?? []).map(([t, v]) => [t, v == null ? null : v / m.value.div] as [number, number | null]),
      digits: m.value.digits
    }))
)

function toggle(n: number) {
  selected.value = selected.value.includes(n) ? selected.value.filter((x) => x !== n) : [...selected.value, n]
}
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>History</h1>
      <p class="muted">Compare channels, or export the recorded telemetry.</p>
    </div>

    <section class="panel">
      <div class="row controls">
        <label class="field">
          <span>Measurement</span>
          <select v-model="metric">
            <option v-for="x in metrics" :key="x.field" :value="x.field">{{ x.label }} ({{ x.unit }})</option>
          </select>
        </label>
        <div class="row range">
          <button v-for="r in ranges" :key="r.ms" :class="{ primary: range === r.ms }" @click="range = r.ms">{{ r.label }}</button>
        </div>
        <a class="button" :href="api.exportUrl(selected, toMs - range, toMs)" download>Export CSV</a>
      </div>
      <div class="row chips">
        <button
          v-for="c in channels"
          :key="c.node_id"
          class="chip"
          :class="{ on: selected.includes(c.node_id) }"
          :aria-pressed="selected.includes(c.node_id)"
          @click="toggle(c.node_id)"
        >
          <span class="swatch" :style="{ background: palette[c.node_id % palette.length] }" />{{ c.label }}
        </button>
      </div>
      <p v-if="error" class="error-text">{{ error }}</p>
      <LineChart :lines="lines" :y-label="m.unit" :from-ms="toMs - range" :to-ms="toMs" :height="380" />
      <p class="muted small">
        Points are averages over short buckets. The CSV has every recorded frame: UTC timestamps, raw payloads, and
        signed values in V, A, W, °C, Ah and Wh (positive current = charging).
      </p>
    </section>
  </div>
</template>

<style scoped>
.controls {
  align-items: flex-end;
  margin-bottom: 12px;
}
.range button {
  min-height: 36px;
}
.chips {
  gap: 6px;
  margin-bottom: 12px;
}
.chip {
  min-height: 30px;
  padding: 3px 10px;
  border-radius: 999px;
  font-weight: 550;
  opacity: 0.55;
}
.chip.on {
  opacity: 1;
  border-color: var(--juice);
}
.swatch {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  display: inline-block;
}
</style>
