<script setup lang="ts">
import '@material/web/button/filled-button';
import '@material/web/button/outlined-button';
import { onMounted, onUnmounted, ref, watch } from 'vue';
import AppDialog from '@greybots/common/components/AppDialog.vue';
import { shareRequest, openRequest } from '@/sharing';
import type { Snapshot } from '@shared/share';

const emit = defineEmits<{ open: [view: Snapshot] }>();
const mode = ref<'open' | 'share' | ''>('');
const link = ref('');
const busy = ref(false);
const copied = ref(false);
const message = ref('');
let revision = 0;

function reset(next: typeof mode.value, url = '') {
  revision++;
  mode.value = next;
  link.value = url;
  busy.value = copied.value = false;
  message.value = '';
}

async function copy() {
  const current = revision;
  try {
    await navigator.clipboard.writeText(link.value);
    if (current === revision) copied.value = true;
  } catch {
    if (current === revision) message.value = 'Select the link below and copy it manually.';
  }
}

async function run(action: () => Promise<void>) {
  const current = revision;
  busy.value = true;
  message.value = '';
  try {
    await action();
  } catch (error) {
    if (current === revision) message.value = String(error).replace(/^.*?Error: (?:Error: )?/, '');
  } finally {
    if (current === revision) busy.value = false;
  }
}

watch(shareRequest, snapshot => {
  if (!snapshot) return;
  shareRequest.value = undefined;
  reset('share');
  const current = revision;
  run(async () => {
    const url = await window.diagnostics.createShare(snapshot);
    if (current !== revision) return;
    link.value = url;
    await copy();
  });
});

watch(openRequest, url => {
  if (url === null) return;
  openRequest.value = null;
  reset('open', url);
});

function open(locate = false) {
  if (!link.value || busy.value) return;
  const current = revision;
  run(async () => {
    const view = await window.diagnostics.resolveShare(link.value, locate);
    if (current !== revision) return;
    if (!view) {
      message.value = 'No matching WPILOG in your library. Locate a copy to import it.';
      return;
    }
    reset('');
    emit('open', view);
  });
}

async function receive() {
  const url = await window.diagnostics.takeShare();
  if (url) openRequest.value = url;
}
let unsubscribe: (() => void) | undefined;
onMounted(() => {
  unsubscribe = window.onShareRequest(receive);
  receive();
});
onUnmounted(() => unsubscribe?.());
</script>

<template>
  <AppDialog :open="!!mode" :title="mode === 'share' ? 'Get Share Link 📋' : 'Go To Share Link 📋'" @close="reset('')">
    <p v-if="mode === 'share'">The link includes your view settings. Recipients need their own copy of the WPILOG.</p>
    <p v-if="busy" role="status">Checking the log…</p>
    <p v-if="message" role="alert">{{ message }}</p>
    <input v-if="mode === 'open'" v-model.trim="link" aria-label="Share link" placeholder="Paste a share link"
      :disabled="busy" autofocus @keydown.enter.prevent="open()" />
    <input v-else-if="link" aria-label="Share link" readonly :value="link" @click="($event.target as HTMLInputElement).select()" />
    <template #actions>
      <md-outlined-button @click="reset('')">Close</md-outlined-button>
      <template v-if="mode === 'open'">
        <md-outlined-button :disabled="busy || !link" @click="open(true)">Locate WPILOG…</md-outlined-button>
        <md-filled-button :disabled="busy || !link" @click="open()">Open in Signals</md-filled-button>
      </template>
      <md-filled-button v-else :disabled="busy || !link" @click="copy">{{ copied ? 'Copied' : 'Copy link' }}</md-filled-button>
    </template>
  </AppDialog>
</template>

<style scoped>
input {
  font: inherit;
  padding: 10px;
  border-radius: 6px;
  color: inherit;
  background: var(--tile-background-color);
  border: 1px solid currentColor;
}
</style>
