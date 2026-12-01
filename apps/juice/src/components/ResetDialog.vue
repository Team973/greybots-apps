<script setup lang="ts">
// Confirm an accumulator reset: names the channel and node, and the
// operator types the node ID. The service checks it too.
import { nextTick, ref, watch } from 'vue'
import { api, type Channel } from '@/lib/api'
import { ampHours, wattHours } from '@/lib/format'
import { operator, operatorOrNull } from '@/lib/operator'

const props = defineProps<{ channel: Channel; open: boolean }>()
const emit = defineEmits<{ close: []; sent: [] }>()

const dialog = ref<HTMLDialogElement>()
const confirm = ref('')
const reason = ref('')
const busy = ref(false)
const error = ref<string | null>(null)

watch(
  () => props.open,
  async (open) => {
    await nextTick()
    if (open) {
      confirm.value = ''
      reason.value = ''
      error.value = null
      dialog.value?.showModal()
    } else dialog.value?.close()
  }
)

async function send() {
  busy.value = true
  error.value = null
  try {
    await api.resetAccumulators(props.channel.node_id, confirm.value, operatorOrNull(), reason.value.trim() || null)
    emit('sent')
    emit('close')
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <dialog ref="dialog" class="panel" @close="emit('close')" @cancel.prevent="emit('close')">
    <form method="dialog" @submit.prevent="send">
      <h2>Reset {{ channel.label }} (node {{ channel.node_id }}) accumulators?</h2>
      <p class="num">
        Now <strong>{{ ampHours(channel.acc?.charge_uah) }} Ah</strong> · <strong>{{ wattHours(channel.acc?.energy_mwh) }} Wh</strong>
      </p>
      <label class="field">
        <span>Name</span>
        <input v-model="operator" autocomplete="name" placeholder="Optional" />
      </label>
      <label class="field">
        <span>Reason</span>
        <input v-model="reason" placeholder="Optional" maxlength="200" />
      </label>
      <label class="field">
        <span>Type {{ channel.node_id }} to confirm</span>
        <input v-model="confirm" inputmode="numeric" autocomplete="off" required />
      </label>
      <p v-if="error" class="error-text">{{ error }}</p>
      <div class="row actions">
        <button type="button" @click="emit('close')">Cancel</button>
        <button type="submit" class="danger" :disabled="busy || confirm.trim() !== String(channel.node_id)">
          Reset
        </button>
      </div>
    </form>
  </dialog>
</template>

<style scoped>
dialog {
  max-width: min(480px, calc(100vw - 32px));
  color: var(--text);
}
dialog::backdrop {
  background: rgb(0 0 0 / 45%);
}
form {
  display: grid;
  gap: 12px;
}
p {
  margin: 0;
}
.actions {
  justify-content: flex-end;
}
</style>
