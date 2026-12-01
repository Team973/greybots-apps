<script setup lang="ts">
// Commissioning: map each node ID to its charger slot, check each board
// with Identify, and work through the bring-up checklist (spec section 7).
import { computed, onMounted, ref } from 'vue'
import CommPill from '@/components/CommPill.vue'
import { api, type Channel, type Settings } from '@/lib/api'
import { amps, outcomeText } from '@/lib/format'
import { live } from '@/lib/live'
import { operatorOrNull } from '@/lib/operator'

const settings = ref<Settings | null>(null)
const draft = ref<Record<number, { label: string; expected: boolean }>>({})
const saving = ref(false)
const message = ref<string | null>(null)
const error = ref<string | null>(null)
const busyNode = ref<number | null>(null)

async function load() {
  settings.value = await api.settings()
  const d: Record<number, { label: string; expected: boolean }> = {}
  for (let n = 0; n < 16; n++) {
    const ch = settings.value.channels[String(n)]
    d[n] = { label: ch?.label ?? '', expected: ch?.expected ?? false }
  }
  draft.value = d
}
onMounted(() => load().catch((e) => (error.value = (e as Error).message)))

const byNode = computed(() => {
  const m: Record<number, Channel> = {}
  for (const c of live.snapshot?.channels ?? []) m[c.node_id] = c
  return m
})
const nodes = Array.from({ length: 16 }, (_, i) => i)
const dirty = computed(() =>
  nodes.some((n) => {
    const ch = settings.value?.channels[String(n)]
    return (ch?.label ?? '') !== draft.value[n]?.label || (ch?.expected ?? false) !== draft.value[n]?.expected
  })
)
const duplicateLabels = computed(() => {
  const seen = new Map<string, number>()
  for (const n of nodes) {
    const l = draft.value[n]?.label.trim().toLowerCase()
    if (l) seen.set(l, (seen.get(l) ?? 0) + 1)
  }
  return new Set([...seen].filter(([, c]) => c > 1).map(([l]) => l))
})

async function save() {
  saving.value = true
  message.value = error.value = null
  try {
    const channels: Settings['channels'] = {}
    for (const n of nodes) channels[String(n)] = { label: draft.value[n].label.trim(), expected: draft.value[n].expected }
    settings.value = await api.saveSettings({ channels })
    message.value = 'Saved.'
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    saving.value = false
  }
}

async function identify(n: number) {
  busyNode.value = n
  error.value = null
  try {
    await api.identify(n, 10_000, operatorOrNull())
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    busyNode.value = null
  }
}

async function confirm(n: number, seen: boolean) {
  const cmd = byNode.value[n]?.last_command
  if (!cmd) return
  try {
    await api.confirmIdentify(cmd.id, seen, operatorOrNull())
  } catch (e) {
    error.value = (e as Error).message
  }
}

// The bring-up checklist, ticked per browser.
const checklist = [
  { id: 'iface', text: 'System page: mcp251x, 500 kbit/s, no problems' },
  { id: 'wiring', text: 'CAN_H/CAN_L polarity correct; one daisy chain' },
  { id: 'term', text: '≈60 Ω across CAN_H–CAN_L, power off' },
  { id: 'power', text: '+5V_CAN in range at the farthest board' },
  { id: 'iso', text: 'CAN_GND isolated from BAT_GND on every board' },
  { id: 'one', text: 'Each board alone: right node ID, Identify blinks it' },
  { id: 'map', text: 'Every node labeled; no shared IDs' },
  { id: 'all', text: 'All 12 nodes online' },
  { id: 'dmm', text: 'Voltage and current match a reference meter' },
  { id: 'sign', text: 'Current positive while charging' },
  { id: 'reset', text: 'Reset zeroes the accumulators' },
  { id: 'period', text: 'Sample-period change shows in the cadence' }
]
function readChecks(): Record<string, boolean> {
  try {
    return JSON.parse(localStorage.getItem('juice.commission') ?? '{}')
  } catch {
    return {}
  }
}
const checks = ref<Record<string, boolean>>(readChecks())
function tick(id: string, v: boolean) {
  checks.value = { ...checks.value, [id]: v }
  try {
    localStorage.setItem('juice.commission', JSON.stringify(checks.value))
  } catch {
    // not remembered
  }
}
const done = computed(() => checklist.filter((c) => checks.value[c.id]).length)
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>Commission</h1>
    </div>

    <section class="panel">
      <div class="row head">
        <h2>Nodes</h2>
        <button class="primary save" :disabled="!dirty || saving" @click="save">Save labels</button>
      </div>
      <p v-if="message" class="small">{{ message }}</p>
      <p v-if="error" class="error-text">{{ error }}</p>
      <div v-if="settings" class="table-wrap">
        <table class="data">
          <thead>
            <tr>
              <th>Node</th>
              <th>Charger slot</th>
              <th>Expected</th>
              <th>Heard</th>
              <th class="right">Current</th>
              <th>Firmware</th>
              <th>Identify</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="n in nodes" :key="n" :class="{ dim: !draft[n].expected && !byNode[n] }">
              <td class="mono">{{ n }}</td>
              <td>
                <input
                  v-model="draft[n].label"
                  :placeholder="`Node ${n}`"
                  maxlength="40"
                  :aria-label="`Label for node ${n}`"
                  :class="{ clash: duplicateLabels.has(draft[n].label.trim().toLowerCase()) }"
                />
              </td>
              <td><input v-model="draft[n].expected" type="checkbox" :aria-label="`Node ${n} expected`" /></td>
              <td>
                <CommPill v-if="byNode[n]" :comm="byNode[n].comm" />
                <span v-else class="muted">—</span>
                <span v-if="byNode[n]?.duplicate_suspected" class="pill crit">Duplicate ID?</span>
              </td>
              <td class="right num">
                <template v-if="byNode[n]?.vi">
                  {{ amps(byNode[n].vi!.current_ma) }} A
                  <div class="small" :class="byNode[n].direction === 'discharging' ? 'warn-text' : 'muted'">
                    {{ byNode[n].direction }}
                  </div>
                </template>
                <span v-else class="muted">—</span>
              </td>
              <td>
                <span v-if="byNode[n]?.firmware" class="pill" :class="{ warn: byNode[n].firmware_mismatch }">{{ byNode[n].firmware }}</span>
              </td>
              <td>
                <div class="row id-cell">
                  <button :disabled="!byNode[n] || busyNode === n" @click="identify(n)">Blink</button>
                  <template v-if="byNode[n]?.last_command?.name === 'identify'">
                    <template v-if="byNode[n].last_command!.outcome === 'awaiting_visual'">
                      <span class="small">Blinking?</span>
                      <button class="primary" @click="confirm(n, true)">Yes</button>
                      <button @click="confirm(n, false)">No</button>
                    </template>
                    <span v-else class="pill" :class="{ ok: byNode[n].last_command!.outcome === 'observed', warn: byNode[n].last_command!.outcome === 'not_observed' }">
                      {{ outcomeText[byNode[n].last_command!.outcome] }}
                    </span>
                  </template>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <section class="panel">
      <div class="row head">
        <h2>Bring-up checklist</h2>
        <span class="pill" :class="done === checklist.length ? 'ok' : 'juice'">{{ done }}/{{ checklist.length }}</span>
      </div>
      <ul class="checklist">
        <li v-for="c in checklist" :key="c.id">
          <label>
            <input type="checkbox" :checked="!!checks[c.id]" @change="tick(c.id, ($event.target as HTMLInputElement).checked)" />
            <span :class="{ done: checks[c.id] }">{{ c.text }}</span>
          </label>
        </li>
      </ul>
    </section>
  </div>
</template>

<style scoped>
.head {
  margin-bottom: 10px;
}
.save {
  margin-left: auto;
}
tr.dim td {
  opacity: 0.55;
}
td {
  vertical-align: middle !important;
}
input.clash {
  border-color: var(--crit);
}
.id-cell {
  gap: 6px;
  flex-wrap: nowrap;
}
.id-cell button {
  min-height: 30px;
  padding: 3px 10px;
}
.warn-text {
  color: var(--warn);
}
.checklist {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 8px;
}
.checklist label {
  display: flex;
  gap: 10px;
  align-items: flex-start;
  cursor: pointer;
}
.checklist input {
  margin-top: 2px;
  flex: none;
}
.done {
  color: var(--text-muted);
  text-decoration: line-through;
}
</style>
