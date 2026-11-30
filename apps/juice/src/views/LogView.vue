<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import AlertList from '@/components/AlertList.vue'
import { api, type BadFrame, type Command, type EventRow } from '@/lib/api'
import { commandText, dateTime, hex, outcomeText } from '@/lib/format'
import { live } from '@/lib/live'

type Tab = 'events' | 'commands' | 'frames'
const tab = ref<Tab>('events')
const level = ref('')
const events = ref<EventRow[]>([])
const commands = ref<Command[]>([])
const frames = ref<BadFrame[]>([])
const error = ref<string | null>(null)

async function load() {
  try {
    if (tab.value === 'events') events.value = await api.events({ limit: 300, level: level.value || undefined })
    else if (tab.value === 'commands') commands.value = await api.commands({ limit: 300 })
    else frames.value = await api.badFrames(300)
    error.value = null
  } catch (e) {
    error.value = (e as Error).message
  }
}

let timer: number | undefined
onMounted(() => {
  load()
  timer = window.setInterval(load, 5000)
})
onBeforeUnmount(() => window.clearInterval(timer))
watch([tab, level], load)

const alerts = computed(() => live.snapshot?.alerts ?? [])
const counts = computed(() => live.snapshot?.counts)
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>Log</h1>
      <p class="muted">Alerts, system events, every command sent, and frames that didn’t fit the protocol.</p>
    </div>

    <section class="panel">
      <h2>Active alerts</h2>
      <p v-if="!alerts.length" class="muted">Nothing to worry about. Everything’s fresh.</p>
      <AlertList v-else :alerts="alerts" />
    </section>

    <section class="panel">
      <div class="tabs" role="tablist">
        <button role="tab" :class="{ active: tab === 'events' }" :aria-selected="tab === 'events'" @click="tab = 'events'">Events</button>
        <button role="tab" :class="{ active: tab === 'commands' }" :aria-selected="tab === 'commands'" @click="tab = 'commands'">Commands</button>
        <button role="tab" :class="{ active: tab === 'frames' }" :aria-selected="tab === 'frames'" @click="tab = 'frames'">
          Odd frames
          <span v-if="counts && counts.malformed + counts.unknown + counts.foreign_command" class="pill warn">
            {{ counts.malformed + counts.unknown + counts.foreign_command }}
          </span>
        </button>
      </div>
      <p v-if="error" class="error-text">{{ error }}</p>

      <template v-if="tab === 'events'">
        <div class="row filter">
          <label class="field">
            <span>Level</span>
            <select v-model="level">
              <option value="">All</option>
              <option value="critical">Critical</option>
              <option value="warning">Warning</option>
              <option value="info">Info</option>
            </select>
          </label>
        </div>
        <div class="table-wrap">
          <table class="data">
            <thead>
              <tr>
                <th>When</th>
                <th>Level</th>
                <th>Node</th>
                <th>What happened</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="e in events" :key="e.id">
                <td class="small nowrap">{{ dateTime(e.ts_ms) }}</td>
                <td>
                  <span class="pill" :class="{ crit: e.level === 'critical', warn: e.level === 'warning' }">{{ e.level }}</span>
                </td>
                <td>
                  <RouterLink v-if="e.node_id !== null" :to="`/channel/${e.node_id}`">N{{ e.node_id }}</RouterLink>
                </td>
                <td>
                  {{ e.message }}
                  <div class="muted small mono">{{ e.code }}</div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>

      <div v-else-if="tab === 'commands'" class="table-wrap">
        <p v-if="!commands.length" class="muted">No commands sent yet.</p>
        <table v-else class="data">
          <thead>
            <tr>
              <th>When</th>
              <th>Node</th>
              <th>Command</th>
              <th>Frame</th>
              <th>By / why</th>
              <th>Outcome</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="c in commands" :key="c.id">
              <td class="small nowrap">{{ dateTime(c.ts_ms) }}</td>
              <td><RouterLink :to="`/channel/${c.node_id}`">N{{ c.node_id }}</RouterLink></td>
              <td>
                {{ commandText[c.name] }}
                <span v-if="c.name === 'set_sample_period'" class="num">{{ c.param }} ms</span>
              </td>
              <td class="mono small nowrap">{{ hex(c.can_id, 3) }} · {{ c.raw }}</td>
              <td class="small">
                {{ c.operator ?? '—' }}
                <div v-if="c.reason" class="muted">“{{ c.reason }}”</div>
              </td>
              <td class="small">
                {{ outcomeText[c.outcome] ?? c.outcome }}
                <div v-if="c.outcome_detail || c.send_error" class="muted">{{ c.outcome_detail ?? c.send_error }}</div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-else class="table-wrap">
        <p v-if="counts" class="muted small">
          Since startup: {{ counts.malformed }} malformed, {{ counts.unknown }} unknown ID,
          {{ counts.foreign_command }} command frames from another sender. Storage is rate-limited, so a flood is
          counted in full but only sampled here.
        </p>
        <p v-if="!frames.length" class="muted">None recorded.</p>
        <table v-else class="data">
          <thead>
            <tr>
              <th>When</th>
              <th>Kind</th>
              <th>CAN ID</th>
              <th>DLC</th>
              <th>Data</th>
              <th>Why</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="f in frames" :key="f.id">
              <td class="small nowrap">{{ dateTime(f.ts_ms) }}</td>
              <td>{{ f.kind }}</td>
              <td class="mono">{{ f.is_extended ? hex(f.can_id, 8) : hex(f.can_id, 3) }}</td>
              <td class="num">{{ f.dlc }}</td>
              <td class="mono small">{{ f.raw || '—' }}</td>
              <td class="small">{{ f.reason }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>
</template>

<style scoped>
.filter {
  margin-bottom: 10px;
}
.nowrap {
  white-space: nowrap;
}
</style>
