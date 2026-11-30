<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { api, type Settings } from '@/lib/api'
import { operator } from '@/lib/operator'

type Editable = Omit<Settings, 'channels'>
const form = ref<Editable | null>(null)
const saving = ref(false)
const message = ref<string | null>(null)
const error = ref<string | null>(null)

async function load() {
  const s = await api.settings()
  const { channels: _channels, ...rest } = s
  form.value = rest
}
onMounted(() => load().catch((e) => (error.value = (e as Error).message)))

const blankToNull = (v: unknown) => (v === '' || v === undefined ? null : v)

async function save() {
  if (!form.value) return
  saving.value = true
  message.value = error.value = null
  try {
    const body = {
      ...form.value,
      voltage_min_v: blankToNull(form.value.voltage_min_v) as number | null,
      voltage_max_v: blankToNull(form.value.voltage_max_v) as number | null
    }
    const s = await api.saveSettings(body)
    const { channels: _channels, ...rest } = s
    form.value = rest
    message.value = 'Saved. Alerts use the new values now.'
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>Settings</h1>
      <p class="muted">Alert thresholds and timeouts, shared by everyone using this station.</p>
    </div>

    <section class="panel">
      <h2>You</h2>
      <label class="field narrow">
        <span>Your name</span>
        <input v-model="operator" autocomplete="name" placeholder="Goes in the command log with what you send" />
      </label>
      <p class="muted small">Remembered in this browser only.</p>
    </section>

    <form v-if="form" class="panel" @submit.prevent="save">
      <h2>Alerts</h2>
      <div class="fields">
        <label class="field">
          <span>Charging current limit (A)</span>
          <input v-model.number="form.current_limit_a" type="number" step="0.1" min="0.1" max="40" required />
          <small>The competition limit is 6 A. Also the top of the glass.</small>
        </label>
        <label class="field">
          <span>Hold time before alerting (s)</span>
          <input v-model.number="form.alert_debounce_s" type="number" step="0.5" min="0" max="600" required />
          <small>A threshold must stay crossed this long, so one noisy sample doesn’t alert.</small>
        </label>
        <label class="field">
          <span>Low voltage alert (V)</span>
          <input v-model.number="form.voltage_min_v" type="number" step="0.1" min="0" max="30" placeholder="Off" />
          <small>Off until the team agrees on a battery/charger profile.</small>
        </label>
        <label class="field">
          <span>High voltage alert (V)</span>
          <input v-model.number="form.voltage_max_v" type="number" step="0.1" min="0" max="30" placeholder="Off" />
          <small>These are operational alerts, not a battery-health diagnosis.</small>
        </label>
        <label class="field">
          <span>Expected firmware</span>
          <input v-model="form.expected_firmware" placeholder="1.0" pattern="\d+\.\d+" />
          <small>Boards reporting anything else get flagged. Blank turns it off.</small>
        </label>
        <label class="field">
          <span>Idle band (mA)</span>
          <input v-model.number="form.idle_deadband_ma" type="number" step="10" min="0" max="5000" required />
          <small>Current within ± this reads as idle rather than charging or discharging.</small>
        </label>
      </div>

      <h2 class="spaced">Timeouts</h2>
      <div class="fields">
        <label class="field">
          <span>Fast telemetry stale after (sample periods)</span>
          <input v-model.number="form.fast_stale_periods" type="number" step="0.5" min="2" max="50" required />
          <small>Voltage/current and power/temperature, at the board’s sample period.</small>
        </label>
        <label class="field">
          <span>…but never sooner than (ms)</span>
          <input v-model.number="form.fast_stale_min_ms" type="number" step="100" min="100" max="60000" required />
        </label>
        <label class="field">
          <span>Accumulator and status stale after (ms)</span>
          <input v-model.number="form.slow_stale_ms" type="number" step="500" min="1500" max="60000" required />
          <small>These arrive about once a second.</small>
        </label>
        <label class="field">
          <span>Discovery window (s)</span>
          <input v-model.number="form.discovery_window_s" type="number" step="1" min="1" max="120" required />
          <small>How long after startup before an expected node counts as missing.</small>
        </label>
      </div>

      <p v-if="error" class="error-text">{{ error }}</p>
      <p v-if="message" class="small">{{ message }}</p>
      <div class="row">
        <button class="primary" type="submit" :disabled="saving">Save settings</button>
      </div>
      <p class="muted small">
        Channel labels and which nodes are expected are on the Commission page. The CAN interface, database and
        recording rate are in the service’s config file (see deploy/README.md).
      </p>
    </form>
    <p v-else-if="error" class="panel error-text">{{ error }}</p>
  </div>
</template>

<style scoped>
.fields {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 280px), 1fr));
  gap: 16px;
}
.field small {
  font-size: 0.78rem;
}
.narrow {
  max-width: 360px;
}
.spaced {
  margin-top: 20px;
  margin-bottom: 12px;
}
form > .row {
  margin-top: 16px;
}
</style>
