<script setup lang="ts">
import { computed } from 'vue'
import { bytes, duration } from '@/lib/format'
import { live, serviceNow } from '@/lib/live'

const snap = computed(() => live.snapshot)
const t = computed(() => snap.value?.transport)
const i = computed(() => snap.value?.interface)
const fmt = (v: number | null | undefined) => (v == null ? '—' : v.toLocaleString())
const errorList = (o: Record<string, number> | undefined) =>
  o && Object.keys(o).length ? Object.entries(o).map(([k, v]) => `${k.replace(/_/g, ' ')} ${v}`).join(', ') : 'none'
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>System</h1>
      <p class="muted">The Pi’s side of the bus: the CAN interface, the receive path and storage.</p>
    </div>

    <p v-if="!snap" class="panel">Loading…</p>
    <template v-else>
      <div class="grid-2">
        <section class="panel">
          <h2>CAN interface (Linux)</h2>
          <p v-if="!i" class="muted">
            {{ snap.simulated ? 'Running against simulated boards on a virtual bus, so there is no Linux interface to check.' : 'Interface details are only available with SocketCAN on Linux.' }}
          </p>
          <template v-else>
            <div v-if="i.problems.length" class="notice warn problems">
              <strong>Check:</strong>
              <ul>
                <li v-for="p in i.problems" :key="p">{{ p }}</li>
              </ul>
            </div>
            <div v-else class="notice">The interface looks right: {{ i.driver }} on {{ i.device }}, {{ (i.bitrate ?? 0) / 1000 }} kbit/s, {{ i.can_state }}.</div>
            <dl class="facts spaced">
              <dt>Interface</dt>
              <dd>{{ i.channel }} · {{ i.up ? 'up' : 'down' }} · {{ i.operstate }}</dd>
              <dt>Driver</dt>
              <dd>{{ i.driver ?? '—' }} (expected mcp251x)</dd>
              <dt>SPI device</dt>
              <dd>{{ i.device ?? '—' }}</dd>
              <dt>Bitrate</dt>
              <dd>{{ i.bitrate ? `${i.bitrate / 1000} kbit/s` : '—' }} · sample point {{ i.sample_point ?? '—' }}</dd>
              <dt>Controller clock</dt>
              <dd>
                {{ i.clock_hz ? `${i.clock_hz / 1e6} MHz (a ${(i.clock_hz * 2) / 1e6} MHz crystal)` : '—' }}
              </dd>
              <dt>Bus state</dt>
              <dd>{{ i.can_state ?? '—' }} · restart-ms {{ i.restart_ms ?? '—' }}</dd>
              <dt>Error counters</dt>
              <dd>TX {{ fmt(i.tx_error_counter) }} · RX {{ fmt(i.rx_error_counter) }}</dd>
              <dt>Transitions</dt>
              <dd>
                warning {{ fmt(i.error_warning) }} · passive {{ fmt(i.error_passive) }} · bus-off {{ fmt(i.bus_off) }} ·
                restarts {{ fmt(i.restarts) }}
              </dd>
              <dt>RX packets</dt>
              <dd>{{ fmt(i.rx_packets) }} · errors {{ fmt(i.rx_errors) }} · dropped {{ fmt(i.rx_dropped) }} · overruns {{ fmt(i.rx_over_errors) }}</dd>
              <dt>TX packets</dt>
              <dd>{{ fmt(i.tx_packets) }} · errors {{ fmt(i.tx_errors) }} · dropped {{ fmt(i.tx_dropped) }}</dd>
            </dl>
          </template>
        </section>

        <section class="panel">
          <h2>Receive path</h2>
          <dl class="facts" v-if="t">
            <dt>Bus</dt>
            <dd>{{ t.interface }} · {{ t.channel }} · <strong>{{ t.state }}</strong></dd>
            <dt v-if="t.error">Last error</dt>
            <dd v-if="t.error" class="error-text">{{ t.error }}</dd>
            <dt>Frames received</dt>
            <dd>{{ fmt(t.rx_frames) }} ({{ t.rx_rate }}/s; about 264/s for 12 boards at 100 ms)</dd>
            <dt>Decoded telemetry</dt>
            <dd>{{ fmt(snap.counts.telemetry) }}</dd>
            <dt>Odd frames</dt>
            <dd>
              malformed {{ fmt(snap.counts.malformed) }} · unknown ID {{ fmt(snap.counts.unknown) }} · other sender’s
              commands {{ fmt(snap.counts.foreign_command) }}
            </dd>
            <dt>Error frames</dt>
            <dd>{{ fmt(t.error_frames) }}: {{ errorList(t.error_classes) }}</dd>
            <dt>Controller</dt>
            <dd>{{ errorList(t.controller_problems) }}</dd>
            <dt>Dropped on the Pi</dt>
            <dd :class="{ 'error-text': t.dropped > 0 }">{{ fmt(t.dropped) }} (receive queue {{ t.queue }})</dd>
            <dt>Commands sent</dt>
            <dd>{{ fmt(t.tx_frames) }} · failed {{ fmt(t.tx_errors) }}</dd>
            <dt>Bus opened</dt>
            <dd>{{ t.opened_count }} time{{ t.opened_count === 1 ? '' : 's' }}</dd>
          </dl>
        </section>

        <section class="panel">
          <h2>Storage</h2>
          <dl class="facts">
            <dt>Database</dt>
            <dd class="mono">{{ snap.store.path }}</dd>
            <dt>Size</dt>
            <dd>{{ bytes(snap.store.size_bytes) }}</dd>
            <dt>Recording</dt>
            <dd>
              {{ snap.store.record_period_ms ? `at most one frame per message per node every ${snap.store.record_period_ms} ms` : 'every frame' }}
            </dd>
            <dt>Kept for</dt>
            <dd>{{ snap.store.retention_days }} days (commands and events are kept)</dd>
            <dt>Write backlog</dt>
            <dd>{{ snap.store.backlog }} · dropped {{ snap.store.dropped }}</dd>
          </dl>
        </section>

        <section class="panel">
          <h2>Service</h2>
          <dl class="facts">
            <dt>Juice</dt>
            <dd>{{ snap.version }}</dd>
            <dt>Up for</dt>
            <dd>{{ duration(serviceNow() - snap.started_ms) }}</dd>
            <dt>Boards</dt>
            <dd>{{ snap.simulated ? 'Simulated' : 'Real hardware' }}</dd>
          </dl>
        </section>
      </div>
    </template>
  </div>
</template>

<style scoped>
.spaced {
  margin-top: 12px;
}
.problems ul {
  margin: 4px 0 0;
  padding-left: 18px;
}
</style>
