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
    message.value = 'Saved.'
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
    </div>

    <section class="panel">
      <h2>You</h2>
      <label class="field narrow">
        <span>Your name</span>
        <input v-model="operator" autocomplete="name" placeholder="For the command log" />
      </label>
    </section>

    <form v-if="form" class="panel" @submit.prevent="save">
      <h2>Alerts</h2>
      <div class="fields">
        <label class="field">
          <span>Current limit (A)</span>
          <input v-model.number="form.current_limit_a" type="number" step="0.1" min="0.1" max="40" required />
        </label>
        <label class="field">
          <span>Alert delay (s)</span>
          <input v-model.number="form.alert_debounce_s" type="number" step="0.5" min="0" max="600" required />
        </label>
        <label class="field">
          <span>Low voltage (V)</span>
          <input v-model.number="form.voltage_min_v" type="number" step="0.1" min="0" max="30" placeholder="Off" />
        </label>
        <label class="field">
          <span>High voltage (V)</span>
          <input v-model.number="form.voltage_max_v" type="number" step="0.1" min="0" max="30" placeholder="Off" />
        </label>
        <label class="field">
          <span>Expected firmware</span>
          <input v-model="form.expected_firmware" placeholder="Off" pattern="\d+\.\d+" />
        </label>
        <label class="field">
          <span>Idle band (± mA)</span>
          <input v-model.number="form.idle_deadband_ma" type="number" step="10" min="0" max="5000" required />
        </label>
      </div>

      <h2 class="spaced">Timeouts</h2>
      <div class="fields">
        <label class="field">
          <span>V/I stale after (periods)</span>
          <input v-model.number="form.fast_stale_periods" type="number" step="0.5" min="2" max="50" required />
        </label>
        <label class="field">
          <span>V/I stale minimum (ms)</span>
          <input v-model.number="form.fast_stale_min_ms" type="number" step="100" min="100" max="60000" required />
        </label>
        <label class="field">
          <span>Charge/status stale after (ms)</span>
          <input v-model.number="form.slow_stale_ms" type="number" step="500" min="1500" max="60000" required />
        </label>
        <label class="field">
          <span>Discovery window (s)</span>
          <input v-model.number="form.discovery_window_s" type="number" step="1" min="1" max="120" required />
        </label>
      </div>

      <p v-if="error" class="error-text">{{ error }}</p>
      <p v-if="message" class="small">{{ message }}</p>
      <div class="row">
        <button class="primary" type="submit" :disabled="saving">Save settings</button>
      </div>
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
