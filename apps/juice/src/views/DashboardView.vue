<script setup lang="ts">
import { computed } from 'vue'
import AlertList from '@/components/AlertList.vue'
import ChannelCard from '@/components/ChannelCard.vue'
import { live } from '@/lib/live'

const snap = computed(() => live.snapshot)
const channels = computed(() => snap.value?.channels ?? [])

const tally = computed(() => {
  const t = { charging: 0, discharging: 0, idle: 0, quiet: 0 }
  for (const c of channels.value) {
    if (c.comm === 'missing' || c.comm === 'lost' || c.classes.vi.stale) t.quiet++
    else if (c.direction) t[c.direction]++
  }
  return t
})
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>Charging station</h1>
      <div v-if="snap" class="row tally">
        <span class="pill juice">{{ tally.charging }} filling up</span>
        <span v-if="tally.discharging" class="pill">{{ tally.discharging }} draining</span>
        <span v-if="tally.idle" class="pill">{{ tally.idle }} topped off</span>
        <span v-if="tally.quiet" class="pill warn">{{ tally.quiet }} quiet</span>
      </div>
    </div>

    <div v-if="!snap" class="panel loading">
      <p v-if="!live.connected">Squeezing… waiting for the Juice service.</p>
      <p v-else>Loading…</p>
    </div>

    <template v-else>
      <section v-if="snap.alerts.length" class="panel alerts-panel" aria-label="Active alerts">
        <AlertList :alerts="snap.alerts" :collapsed-after="4" />
      </section>

      <section class="grid" aria-label="Channels">
        <ChannelCard v-for="c in channels" :key="c.node_id" :channel="c" :limit-a="snap.current_limit_a" />
      </section>

      <p class="muted small footnote">
        The glass shows current as a share of the {{ snap.current_limit_a }} A limit. “Since reset” counts charge and
        energy since that board’s accumulators were last reset; it isn’t the battery’s state of charge. Sensor
        temperature is the INA745 chip’s, not the battery’s.
      </p>
    </template>
  </div>
</template>

<style scoped>
.alerts-panel {
  margin-bottom: 16px;
  padding: 10px;
}
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 270px), 1fr));
  gap: 14px;
}
.loading p {
  margin: 0;
}
.footnote {
  margin-top: 16px;
  max-width: 70ch;
}
</style>
