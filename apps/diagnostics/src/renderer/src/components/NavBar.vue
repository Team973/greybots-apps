<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { RouterLink } from 'vue-router';

import { active, mark, marked } from '@/performance';
import QuickSettings from '@/components/QuickSettings.vue';
import { captureChart, shareRequest, openRequest } from '@/sharing';
import { transferIcons, type TransferIndicator } from '@shared/log-library';
import { useSyncStore } from '@/stores/sync-store';

const settingsOpen = ref(false);
// Not over what an assistant's just brought up.
let unsubscribe: (() => void) | undefined;
onMounted(() => { unsubscribe = window.onOpenRequest(() => { settingsOpen.value = false; }); });
onUnmounted(() => unsubscribe?.());

// The robot's connection, as the main process last found it (it looks every
// 10 s), and whether a download is running or the last one was cut off.
const sync = useSyncStore();
const offload = computed(() => sync.view?.robot);
const indicator = computed(() => sync.view?.indicator ?? 'idle');
const transferLabel: Record<TransferIndicator,string> = {
  idle: '', running: 'Transferring logs', complete: 'Log transfers complete',
  attention: 'Log transfers need attention', cancelled: 'Log transfers interrupted'
};

const robot = computed(() => {
  const status = offload.value;
  if (!status) return { state: 'unknown', label: 'Robot', title: 'Looking for the robot' };
  if (status.running && status.stage === 'pulling') {
    const job = status.jobs.find((j) => j.label === 'From the robot');
    const count = job && job.filesTotal ? ` ${job.filesDone}/${job.filesTotal}` : '';
    return { state: 'busy', label: `Downloading${count}`, title: `Downloading logs from the robot${status.robotHost ? ` at ${status.robotHost}` : ''}` };
  }
  if (status.robotHost) return { state: 'online', label: 'Robot', title: `Robot connected at ${status.robotHost}` };
  return { state: 'offline', label: 'No robot', title: 'No robot connected (looked for every 10 s)' };
});
// The last download was cut off (the robot went away), until the next.
const interrupted = computed(() => !!offload.value && !offload.value.running && !!offload.value.lastRun?.interrupted);
</script>

<template>
  <header class="nav">
    <span class="brand">Greybots Diagnostics</span>
    <span class="spacer"></span>
    <RouterLink to="/signals" class="nav-button">Signals</RouterLink>
    <RouterLink to="/library" class="nav-button">Log Library
      <span v-if="indicator !== 'idle'" role="img" :title="transferLabel[indicator]"
        :aria-label="transferLabel[indicator]">{{ transferIcons[indicator] }}</span>
    </RouterLink>
    <RouterLink to="/reports" class="nav-button">Reports</RouterLink>
    <RouterLink to="/autos" class="nav-button">Autos</RouterLink>
    <RouterLink to="/import" class="nav-button">Log Import</RouterLink>
    <RouterLink to="/export" class="nav-button">Log Export</RouterLink>
    <RouterLink to="/debug" class="nav-button" title="Every file operation while logs come in or go out">Debug</RouterLink>
    <button v-if="captureChart" id="share" class="nav-button" @click="shareRequest = captureChart()">Get Share Link 📋</button>
    <button class="nav-button" @click="openRequest = ''">Go To Share Link 📋</button>
    <RouterLink id="robot-status" to="/import" class="robot-badge" :class="robot.state" :title="robot.title">
      <span class="dot" aria-hidden="true"></span>{{ robot.label }}<span v-if="interrupted" class="interrupted"> · Download interrupted</span>
    </RouterLink>
    <button v-if="active" id="mark-problem" class="nav-button" title="Recording · F8 to mark a problem" @click="mark">
      ● Mark problem ({{ marked }})
    </button>
    <button id="open-settings" class="nav-button settings-button" aria-label="Settings" title="Settings" @click="settingsOpen = true">
      <span aria-hidden="true">⚙️</span>
    </button>
  </header>
  <QuickSettings :open="settingsOpen" @close="settingsOpen = false" />
</template>

<style scoped>
.nav {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  height: 64px;
  overflow-x: auto;
  white-space: nowrap;
  z-index: 10;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 16px;
  box-sizing: border-box;
  background-color: var(--header-color);
  color: var(--header-text-color);
}

.brand {
  font-size: 1.4rem;
  font-weight: 600;
}

.spacer {
  flex: 1;
}

.nav-button {
  flex: none;
  padding: 8px 10px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font: inherit;
  text-decoration: none;
  white-space: nowrap;
  cursor: pointer;
}

#mark-problem, #open-settings {
  position: sticky;
  right: 0;
  background: var(--header-color);
}
#mark-problem { right: 44px; box-shadow: inset 0 0 0 1px currentColor; }
.nav-button:hover,
.nav-button.router-link-exact-active {
  background-color: var(--header-hover-color);
}

.robot-badge {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  margin-left: 6px;
  padding: 5px 11px;
  border-radius: 999px;
  /* Darker than the header, not its hover colour: a status, not a page. */
  background-color: rgba(0, 0, 0, 0.22);
  color: inherit;
  font-size: 0.9rem;
  text-decoration: none;
  white-space: nowrap;
}

.robot-badge .dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background-color: #9a9a9a;
}

.robot-badge.online .dot,
.robot-badge.busy .dot {
  background-color: #3ab83a;
  box-shadow: 0 0 0 2px rgba(58, 184, 58, 0.35);
}

.robot-badge.busy .dot {
  animation: pulse 1.2s ease-in-out infinite;
}

.robot-badge.offline .dot {
  background-color: #e05050;
  box-shadow: 0 0 0 2px rgba(224, 80, 80, 0.35);
}

.robot-badge .interrupted {
  font-weight: 600;
}

@keyframes pulse {
  50% {
    opacity: 0.35;
  }
}

@media (prefers-reduced-motion: reduce) {
  .robot-badge.busy .dot {
    animation: none;
  }
}

.settings-button {
  padding: 6px 10px;
  font-size: 1.15rem;
  line-height: 1;
}
@media (max-width: 1280px) {
  .nav { gap: 3px; padding: 0 8px; }
  .nav-button { padding: 8px 6px; }
  .brand { font-size: 1.1rem; }
}
@media (max-width: 1220px) {
  .nav { font-size: 0.9rem; }
  .nav-button { padding: 8px 4px; }
}
@media (max-width: 1080px) {
  .brand { display: none; }
  .spacer { flex: 0; }
}
</style>
