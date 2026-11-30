<script setup lang="ts">
// Commands for one node. There's no acknowledgment in the protocol, so the
// panel shows what was sent and what's been observed since, never
// "succeeded" on its own.
import { computed, ref } from 'vue'
import { api, type Channel } from '@/lib/api'
import { commandText, outcomeText, outcomeTone, time } from '@/lib/format'
import { operatorOrNull } from '@/lib/operator'
import ResetDialog from './ResetDialog.vue'

const props = defineProps<{ channel: Channel }>()
const emit = defineEmits<{ sent: [] }>()

const identifyS = ref(5)
const period = ref(props.channel.requested_period_ms ?? 100)
const busy = ref(false)
const error = ref<string | null>(null)
const resetOpen = ref(false)

const last = computed(() => props.channel.last_command)

async function run(fn: () => Promise<unknown>) {
  busy.value = true
  error.value = null
  try {
    await fn()
    emit('sent')
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    busy.value = false
  }
}

const identify = () => run(() => api.identify(props.channel.node_id, Math.round(identifyS.value * 1000), operatorOrNull()))
const setPeriod = () => run(() => api.samplePeriod(props.channel.node_id, Math.round(period.value), operatorOrNull()))
const confirmSeen = (seen: boolean) => last.value && run(() => api.confirmIdentify(last.value!.id, seen, operatorOrNull()))
const periodValid = computed(() => Number.isInteger(period.value) && period.value >= 100 && period.value <= 10000)
</script>

<template>
  <div class="commands">
    <div class="cmd">
      <div>
        <h3>Identify</h3>
        <p class="muted small">Blinks this board’s LED, to find it on the bench.</p>
      </div>
      <div class="row">
        <label class="field inline">
          <span>Seconds</span>
          <input v-model.number="identifyS" type="number" min="1" max="30" step="1" />
        </label>
        <button class="primary" :disabled="busy || identifyS < 1 || identifyS > 30" @click="identify">Blink LED</button>
      </div>
    </div>

    <div class="cmd">
      <div>
        <h3>Sample period</h3>
        <p class="muted small">
          How often voltage, current, power and temperature are sent (100–10000 ms).
          Requested: <strong class="num">{{ channel.requested_period_ms ?? 'not set by this Pi' }}{{ channel.requested_period_ms ? ' ms' : '' }}</strong>
          · Observed: <strong class="num">{{ channel.observed_period_ms ? `${channel.observed_period_ms} ms` : '—' }}</strong>
        </p>
      </div>
      <div class="row">
        <label class="field inline">
          <span>ms</span>
          <input v-model.number="period" type="number" min="100" max="10000" step="50" />
        </label>
        <button :disabled="busy || !periodValid" @click="setPeriod">Apply</button>
      </div>
    </div>

    <div class="cmd">
      <div>
        <h3>Reset accumulators</h3>
        <p class="muted small">Zeroes charge and energy “since reset”. Never automatic; always logged.</p>
      </div>
      <div class="row">
        <button class="danger" :disabled="busy" @click="resetOpen = true">Reset…</button>
      </div>
    </div>

    <p v-if="error" class="error-text">{{ error }}</p>

    <div v-if="last" class="last notice" :class="{ warn: outcomeTone(last.outcome) === 'bad' }">
      <div class="row">
        <strong>{{ commandText[last.name] }}</strong>
        <span class="muted small">sent {{ time(last.sent_ms) }}</span>
        <span class="pill" :class="{ ok: outcomeTone(last.outcome) === 'ok', warn: outcomeTone(last.outcome) === 'bad', juice: outcomeTone(last.outcome) === 'pending' }">
          {{ outcomeText[last.outcome] ?? last.outcome }}
        </span>
      </div>
      <p v-if="last.detail" class="small">{{ last.detail }}</p>
      <div v-if="last.name === 'identify' && last.outcome === 'awaiting_visual'" class="row">
        <span class="small">Is the LED on this board blinking?</span>
        <button class="primary" @click="confirmSeen(true)">Yes, I see it</button>
        <button @click="confirmSeen(false)">No</button>
      </div>
    </div>

    <ResetDialog :channel="channel" :open="resetOpen" @close="resetOpen = false" @sent="emit('sent')" />
  </div>
</template>

<style scoped>
.commands {
  display: grid;
  gap: 14px;
}
.cmd {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.cmd p {
  margin: 2px 0 0;
  max-width: 48ch;
}
.field.inline {
  display: flex;
  align-items: center;
  gap: 6px;
}
.field.inline input {
  width: 90px;
}
.last p {
  margin: 6px 0 0;
}
.last .row + .row {
  margin-top: 8px;
}
</style>
