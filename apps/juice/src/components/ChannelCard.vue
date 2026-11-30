<script setup lang="ts">
import { computed } from 'vue'
import type { Channel } from '@/lib/api'
import { age, ampHours, amps, celsius, directionText, volts, watts, wattHours } from '@/lib/format'
import CommPill from './CommPill.vue'
import JuiceGlass from './JuiceGlass.vue'

const props = defineProps<{ channel: Channel; limitA: number }>()
const c = computed(() => props.channel)

const viStale = computed(() => c.value.classes.vi.stale)
const ptStale = computed(() => c.value.classes.pt.stale)
const accStale = computed(() => c.value.classes.acc.stale)

const currentA = computed(() => (c.value.vi ? c.value.vi.current_ma / 1000 : 0))
const level = computed(() => Math.abs(currentA.value) / props.limitA)
const over = computed(() => !viStale.value && currentA.value > props.limitA)

const glassMode = computed(() => {
  const ch = c.value
  if (ch.comm === 'missing' || !ch.vi) return ch.sensor_health === 'fault' ? 'fault' : 'empty'
  if (ch.sensor_health === 'fault') return 'fault'
  if (viStale.value) return 'stale'
  return ch.direction ?? 'idle'
})

const lastUpdate = computed(() => {
  const times = Object.values(c.value.classes)
    .map((k) => k.age_ms)
    .filter((a): a is number => a != null)
  return times.length ? Math.min(...times) : null
})

const tone = computed(() => {
  const ch = c.value
  if (ch.comm === 'lost' || ch.sensor_health === 'fault' || over.value || ch.duplicate_suspected) return 'crit'
  if (ch.comm === 'partial' || ch.comm === 'missing' || ch.firmware_mismatch || !ch.expected) return 'warn'
  return ''
})
</script>

<template>
  <RouterLink :to="`/channel/${c.node_id}`" class="card" :class="[tone, { missing: c.comm === 'missing' }]">
    <header>
      <div class="title">
        <h2>{{ c.label }}</h2>
        <span class="node mono" :title="`Node ID ${c.node_id}`">N{{ c.node_id }}</span>
      </div>
      <CommPill :comm="c.comm" />
    </header>

    <div class="body">
      <div class="glass-col">
        <JuiceGlass :level="level" :mode="glassMode" :size="58" />
        <div class="flow num" :class="{ over }" :title="`Current as a share of the ${limitA} A limit`">
          <template v-if="c.vi">{{ Math.abs(currentA).toFixed(1) }}/{{ limitA }} A</template>
          <template v-else>&nbsp;</template>
        </div>
      </div>

      <div v-if="c.comm === 'missing'" class="empty-msg">
        <strong>No juice yet</strong>
        <span class="muted small">Expected, but nothing heard from node {{ c.node_id }}.</span>
      </div>
      <div v-else class="readouts">
        <div class="big" :class="{ stale: viStale }">
          <span class="num">{{ volts(c.vi?.voltage_mv) }}</span><small>V</small>
        </div>
        <div class="current" :class="[{ stale: viStale, over }, c.direction ?? '']">
          <span class="num">{{ amps(c.vi?.current_ma) }}</span><small>A</small>
          <span v-if="c.direction" class="dir">
            {{ directionText[c.direction].label }}
            <span class="juice-word">· {{ directionText[c.direction].juice }}</span>
          </span>
        </div>
        <div class="minor" :class="{ stale: ptStale }">
          <span><span class="num">{{ watts(c.pt?.power_mw) }}</span> W</span>
          <span title="INA745 sensor die temperature, not the battery's temperature">
            Sensor <span class="num">{{ celsius(c.pt?.temp_dc) }}</span> °C
          </span>
        </div>
      </div>
    </div>

    <div v-if="c.comm !== 'missing'" class="since" :class="{ stale: accStale }">
      <span class="muted small">Since reset</span>
      <span><span class="num">{{ ampHours(c.acc?.charge_uah) }}</span> Ah</span>
      <span><span class="num">{{ wattHours(c.acc?.energy_mwh) }}</span> Wh</span>
    </div>

    <div v-if="c.faults.length || c.duplicate_suspected || c.firmware_mismatch || !c.expected || over" class="chips">
      <span v-if="over" class="pill crit">Over {{ limitA }} A</span>
      <span v-for="f in c.faults" :key="f" class="pill crit">{{ f }}</span>
      <span v-if="c.duplicate_suspected" class="pill crit">Duplicate ID?</span>
      <span v-if="c.firmware_mismatch" class="pill warn">Firmware {{ c.firmware }}</span>
      <span v-if="!c.expected" class="pill warn">Unexpected node</span>
    </div>

    <footer class="muted small">
      <span>{{ c.firmware ? `fw ${c.firmware}` : 'fw —' }}</span>
      <span>{{ c.comm === 'missing' ? '' : `Updated ${age(lastUpdate)}` }}</span>
    </footer>
  </RouterLink>
</template>

<style scoped>
.card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 14px 10px;
  border-radius: var(--radius);
  background: var(--surface);
  border: 1px solid var(--border);
  box-shadow: var(--shadow);
  color: inherit;
  text-decoration: none;
  transition: border-color 0.15s, transform 0.15s;
  min-width: 0;
}
.card:hover {
  border-color: var(--juice);
  transform: translateY(-1px);
}
.card.warn {
  border-color: color-mix(in srgb, var(--warn) 55%, var(--border));
}
.card.crit {
  border-color: var(--crit);
  box-shadow: 0 0 0 1px var(--crit), var(--shadow);
}
.card.missing {
  background: color-mix(in srgb, var(--surface) 60%, transparent);
  box-shadow: none;
  border-style: dashed;
}
header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 8px;
}
.title {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}
.title h2 {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.node {
  color: var(--text-muted);
  font-size: 0.8rem;
}
.body {
  display: flex;
  gap: 14px;
  align-items: center;
}
.glass-col {
  display: grid;
  justify-items: center;
  gap: 2px;
}
.flow {
  font-size: 0.72rem;
  color: var(--text-muted);
}
.flow.over {
  color: var(--crit);
  font-weight: 700;
}
.readouts {
  display: grid;
  gap: 2px;
  min-width: 0;
}
.big {
  font-size: 2rem;
  font-weight: 700;
  line-height: 1.05;
}
.big small,
.current small {
  font-size: 0.55em;
  font-weight: 600;
  margin-left: 2px;
  color: var(--text-muted);
}
.current {
  font-size: 1.25rem;
  font-weight: 650;
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  column-gap: 6px;
}
.current.charging .num {
  color: var(--accent-text);
}
.current.over .num {
  color: var(--crit);
}
.dir {
  font-size: 0.8rem;
  font-weight: 600;
  color: var(--text-muted);
}
.juice-word {
  font-weight: 500;
  opacity: 0.85;
}
.minor {
  display: flex;
  flex-wrap: wrap;
  column-gap: 12px;
  font-size: 0.85rem;
  color: var(--text-muted);
}
.since {
  display: flex;
  align-items: baseline;
  gap: 12px;
  flex-wrap: wrap;
  padding: 6px 10px;
  border-radius: 10px;
  background: var(--surface-2);
  font-size: 0.9rem;
}
.stale {
  opacity: 0.45;
}
.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
footer {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  border-top: 1px solid var(--border);
  padding-top: 6px;
}
.empty-msg {
  display: grid;
  gap: 4px;
}
</style>
