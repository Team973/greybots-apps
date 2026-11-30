<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import CommPill from '@/components/CommPill.vue'
import CommandPanel from '@/components/CommandPanel.vue'
import FlagTable from '@/components/FlagTable.vue'
import JuiceGlass from '@/components/JuiceGlass.vue'
import LineChart, { type Line } from '@/components/LineChart.vue'
import { api, type Command, type MsgType, type Series, type StatusSnapshot } from '@/lib/api'
import {
  age,
  ampHours,
  amps,
  celsius,
  commandText,
  dateTime,
  directionText,
  hex,
  outcomeText,
  volts,
  watts,
  wattHours
} from '@/lib/format'
import { live, useChannel } from '@/lib/live'

const props = defineProps<{ node: number }>()
const channel = useChannel(() => props.node)
const limit = computed(() => live.snapshot?.current_limit_a ?? 6)

const ranges = [
  { label: '15 min', ms: 15 * 60_000 },
  { label: '1 h', ms: 3600_000 },
  { label: '6 h', ms: 6 * 3600_000 },
  { label: '24 h', ms: 86400_000 },
  { label: '7 d', ms: 7 * 86400_000 }
]
const range = ref(ranges[1].ms)
const toMs = ref(Date.now())
const series = ref<Series>({})
const commands = ref<Command[]>([])
const statusHistory = ref<StatusSnapshot[]>([])
const loadError = ref<string | null>(null)

async function load() {
  toMs.value = Date.now()
  try {
    const [s, c, h] = await Promise.all([
      api.series(props.node, ['voltage_mv', 'current_ma', 'power_mw', 'temp_dc', 'charge_uah', 'energy_mwh'], toMs.value - range.value, toMs.value),
      api.commands({ node_id: props.node, limit: 20 }),
      api.statusHistory(props.node, 20)
    ])
    series.value = s.series
    commands.value = c
    statusHistory.value = h
    loadError.value = null
  } catch (e) {
    loadError.value = (e as Error).message
  }
}

let timer: number | undefined
onMounted(() => {
  load()
  timer = window.setInterval(load, 5000)
})
onBeforeUnmount(() => window.clearInterval(timer))
watch([() => props.node, range], load)

const scaled = (key: keyof Series, div: number) =>
  (series.value[key] ?? []).map(([t, v]) => [t, v == null ? null : v / div] as [number, number | null])

const viLines = computed<Line[]>(() => [
  { label: 'Voltage (V)', color: 'var(--series-2)', points: scaled('voltage_mv', 1000), axis: 'y' },
  { label: 'Current (A)', color: 'var(--juice)', points: scaled('current_ma', 1000), axis: 'y1', fill: true }
])
const ptLines = computed<Line[]>(() => [
  { label: 'Power (W)', color: 'var(--juice)', points: scaled('power_mw', 1000), axis: 'y', digits: 1 },
  { label: 'Sensor temp (°C)', color: 'var(--warn)', points: scaled('temp_dc', 10), axis: 'y1', digits: 1 }
])
const accLines = computed<Line[]>(() => [
  { label: 'Charge (Ah)', color: 'var(--series-2)', points: scaled('charge_uah', 1e6), axis: 'y', digits: 3 },
  { label: 'Energy (Wh)', color: 'var(--juice)', points: scaled('energy_mwh', 1000), axis: 'y1' }
])

const classNames: Record<MsgType, string> = {
  vi: 'Voltage / current',
  pt: 'Power / temperature',
  acc: 'Charge / energy',
  status: 'Status'
}
const classIds = (t: MsgType) => ({ vi: 0x200, pt: 0x220, acc: 0x240, status: 0x260 })[t] + props.node

const glassMode = computed(() => {
  const c = channel.value
  if (!c || !c.vi) return c?.sensor_health === 'fault' ? 'fault' : 'empty'
  if (c.sensor_health === 'fault') return 'fault'
  if (c.classes.vi.stale) return 'stale'
  return c.direction ?? 'idle'
})
</script>

<template>
  <div class="page">
    <RouterLink to="/" class="small back">← All channels</RouterLink>

    <div v-if="!channel" class="panel">
      <p v-if="live.snapshot">Node {{ node }} isn’t expected and hasn’t been heard from. Add it on the Commission page.</p>
      <p v-else>Loading…</p>
    </div>

    <template v-else>
      <div class="page-head">
        <h1>{{ channel.label }}</h1>
        <span class="mono muted">Node {{ channel.node_id }}</span>
        <CommPill :comm="channel.comm" juicy />
        <span v-if="channel.direction" class="pill juice">
          {{ directionText[channel.direction].label }} · {{ directionText[channel.direction].juice }}
        </span>
        <span v-if="channel.firmware" class="pill" :class="{ warn: channel.firmware_mismatch }">fw {{ channel.firmware }}</span>
      </div>

      <div v-if="channel.duplicate_suspected" class="notice crit spaced">
        Status frames from node {{ channel.node_id }} arrive about every {{ channel.observed_status_period_ms }} ms
        instead of 1000 ms. Two boards may have the same node ID: check the address jumpers (see Commission).
      </div>

      <section class="panel readouts">
        <JuiceGlass :level="Math.abs((channel.vi?.current_ma ?? 0) / 1000) / limit" :mode="glassMode" :size="70" />
        <div class="stat" :class="{ stale: channel.classes.vi.stale }">
          <span class="k">Voltage</span><span class="v num">{{ volts(channel.vi?.voltage_mv) }}<small>V</small></span>
        </div>
        <div class="stat" :class="{ stale: channel.classes.vi.stale }">
          <span class="k">Current</span><span class="v num">{{ amps(channel.vi?.current_ma) }}<small>A</small></span>
          <span class="muted small">+ charging, − discharging</span>
        </div>
        <div class="stat" :class="{ stale: channel.classes.pt.stale }">
          <span class="k">Power</span><span class="v num">{{ watts(channel.pt?.power_mw) }}<small>W</small></span>
        </div>
        <div class="stat" :class="{ stale: channel.classes.pt.stale }">
          <span class="k">Sensor temp</span><span class="v num">{{ celsius(channel.pt?.temp_dc) }}<small>°C</small></span>
          <span class="muted small">INA745 die, not the battery</span>
        </div>
        <div class="stat" :class="{ stale: channel.classes.acc.stale }">
          <span class="k">Charge since reset</span><span class="v num">{{ ampHours(channel.acc?.charge_uah) }}<small>Ah</small></span>
        </div>
        <div class="stat" :class="{ stale: channel.classes.acc.stale }">
          <span class="k">Energy since reset</span><span class="v num">{{ wattHours(channel.acc?.energy_mwh) }}<small>Wh</small></span>
        </div>
      </section>

      <section class="panel">
        <div class="row chart-head">
          <h2>History</h2>
          <div class="row range">
            <button v-for="r in ranges" :key="r.ms" :class="{ primary: range === r.ms }" @click="range = r.ms">{{ r.label }}</button>
          </div>
          <a class="button" :href="api.exportUrl([node], toMs - range, toMs)" download>Export CSV</a>
        </div>
        <p v-if="loadError" class="error-text">{{ loadError }}</p>
        <div class="charts">
          <LineChart :lines="viLines" y-label="V" y1-label="A" :from-ms="toMs - range" :to-ms="toMs" />
          <LineChart :lines="ptLines" y-label="W" y1-label="°C" :from-ms="toMs - range" :to-ms="toMs" />
          <LineChart :lines="accLines" y-label="Ah" y1-label="Wh" :from-ms="toMs - range" :to-ms="toMs" />
        </div>
      </section>

      <div class="grid-2 spaced">
        <section class="panel">
          <h2>Commands</h2>
          <CommandPanel :key="channel.node_id" :channel="channel" @sent="load" />
        </section>

        <section class="panel">
          <h2>Telemetry</h2>
          <div class="table-wrap">
            <table class="data">
              <thead>
                <tr>
                  <th>Message</th>
                  <th>CAN ID</th>
                  <th>Last</th>
                  <th class="right">Frames</th>
                  <th class="right">Stale after</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(info, t) in channel.classes" :key="t">
                  <td>{{ classNames[t] }}</td>
                  <td class="mono">{{ hex(classIds(t), 3) }}</td>
                  <td>
                    <span class="pill" :class="info.stale ? (info.last_ms ? 'warn' : '') : 'ok'">
                      {{ info.last_ms ? age(info.age_ms) : 'never' }}
                    </span>
                  </td>
                  <td class="right num">{{ info.count }}</td>
                  <td class="right num">{{ (info.stale_after_ms / 1000).toFixed(1) }} s</td>
                </tr>
              </tbody>
            </table>
          </div>
          <dl class="facts spaced">
            <dt>Status cadence</dt>
            <dd>{{ channel.observed_status_period_ms ? `${channel.observed_status_period_ms} ms (expected ~1000)` : '—' }}</dd>
            <dt>Frame oddities</dt>
            <dd>{{ channel.quality.length ? channel.quality.join(', ') : 'none' }}</dd>
          </dl>
        </section>
      </div>

      <section class="panel">
        <h2>Diagnostics</h2>
        <p v-if="!channel.status" class="muted">No status frame yet.</p>
        <template v-else>
          <dl class="facts">
            <dt>Sensor health</dt>
            <dd>
              <span class="pill" :class="channel.sensor_health === 'ok' ? 'ok' : 'crit'">
                {{ channel.sensor_health === 'ok' ? 'OK' : channel.faults.join(', ') }}
              </span>
            </dd>
            <dt>DIAG_ALRT (raw)</dt>
            <dd class="mono">{{ hex(channel.status.diag, 4) }}</dd>
            <dt>Application status (raw)</dt>
            <dd class="mono">
              {{ hex(channel.status.app_status, 2) }}
              <span v-if="channel.status.unknown_app_bits" class="pill warn">unknown bits {{ hex(channel.status.unknown_app_bits, 2) }}</span>
            </dd>
            <dt>Firmware</dt>
            <dd>{{ channel.firmware }}<span v-if="channel.firmware_mismatch" class="pill warn">not the expected version</span></dd>
          </dl>
          <div class="grid-2 spaced">
            <div>
              <h3>Application status</h3>
              <FlagTable :flags="channel.status.app_flags" />
            </div>
            <div>
              <h3>INA745 diagnostics</h3>
              <FlagTable :flags="channel.status.diag_flags" :inverted-healthy="['MEMSTAT']" />
            </div>
          </div>
        </template>
      </section>

      <div class="grid-2 spaced">
        <section class="panel">
          <h2>Command log</h2>
          <p v-if="!commands.length" class="muted">No commands sent to this node yet.</p>
          <div v-else class="table-wrap">
            <table class="data">
              <thead>
                <tr>
                  <th>When</th>
                  <th>Command</th>
                  <th>By</th>
                  <th>Outcome</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="c in commands" :key="c.id">
                  <td class="small">{{ dateTime(c.ts_ms) }}</td>
                  <td>
                    {{ commandText[c.name] }}
                    <span v-if="c.name === 'set_sample_period'" class="num">{{ c.param }} ms</span>
                    <span v-if="c.name === 'identify'" class="num">{{ (c.param || 5000) / 1000 }} s</span>
                    <div v-if="c.reason" class="muted small">“{{ c.reason }}”</div>
                  </td>
                  <td class="small">{{ c.operator ?? '—' }}</td>
                  <td class="small">
                    {{ outcomeText[c.outcome] ?? c.outcome }}
                    <div v-if="c.outcome_detail || c.send_error" class="muted">{{ c.outcome_detail ?? c.send_error }}</div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <section class="panel">
          <h2>Status changes</h2>
          <p v-if="!statusHistory.length" class="muted">None recorded yet.</p>
          <div v-else class="table-wrap">
            <table class="data">
              <thead>
                <tr>
                  <th>When</th>
                  <th>DIAG</th>
                  <th>Status</th>
                  <th>Faults</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="s in statusHistory" :key="s.id">
                  <td class="small">{{ dateTime(s.ts_ms) }}</td>
                  <td class="mono">{{ hex(s.diag, 4) }}</td>
                  <td class="mono">{{ hex(s.app_status, 2) }}</td>
                  <td class="small">{{ [...s.app_faults, ...s.diag_faults].join(', ') || 'none' }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </template>
  </div>
</template>

<style scoped>
.back {
  display: inline-block;
  margin-bottom: 8px;
  text-decoration: none;
}
.spaced {
  margin-top: 16px;
}
.readouts {
  display: flex;
  flex-wrap: wrap;
  gap: 18px 28px;
  align-items: center;
  margin-bottom: 16px;
}
.stat {
  display: grid;
  gap: 2px;
}
.stat .k {
  font-size: 0.78rem;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--text-muted);
  font-weight: 650;
}
.stat .v {
  font-size: 1.8rem;
  font-weight: 700;
  line-height: 1.1;
}
.stat .v small {
  font-size: 0.5em;
  margin-left: 3px;
  color: var(--text-muted);
}
.stat.stale .v {
  opacity: 0.45;
}
.stat.stale .k::after {
  content: ' · stale';
  color: var(--warn);
}
.chart-head {
  justify-content: space-between;
  margin-bottom: 12px;
}
.range button {
  min-height: 32px;
  padding: 4px 10px;
}
.charts {
  display: grid;
  gap: 18px;
}
</style>
