<script setup lang="ts">
import { onMounted, ref, shallowRef } from 'vue';
import { RouterView, useRoute, useRouter } from 'vue-router';
import { useViewModeStore } from '@greybots/common/stores/view-mode-store';

import { liveSessions } from '@shared/live';
import { shortcutFromPress } from '@shared/shortcuts';
import ShareDialog from '@/components/ShareDialog.vue';
import type { LogView } from '@shared/mcp';
import NavBar from '@/components/NavBar.vue';
import { useSettingsStore } from '@/stores/settings-store';
import { useSyncStore } from '@/stores/sync-store';

// Light or dark follows the device unless the person picked one (nav bar).
const viewMode = useViewModeStore();
window.addEventListener('resize', () => {
  viewMode.updateScreenWidth(window.innerWidth);
  viewMode.updateScreenHeight(window.innerHeight);
});
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => viewMode.updateDarkMode());
viewMode.updateDarkMode();

// Shortcuts from any page, as set in Settings (Ctrl+K for the robot's live
// signals, Ctrl+Shift+K for a simulator's, unless changed). The Signals
// page picks the session up from the address.
const router = useRouter();
const route = useRoute();
const initial = shallowRef<LogView>();
const revision = ref(0);
async function openShared(view: LogView) {
  initial.value = view;
  revision.value++;
  await router.push('/signals');
}
router.afterEach(to => { if (to.name !== 'signals') initial.value = undefined; });
const settings = useSettingsStore();
const sync = useSyncStore();
onMounted(() => {
  settings.load();
  if (route.meta.bare) return;
  sync.load().catch((error) => console.error(error));
  // Settings can be changed by more than this window: an assistant's sync
  // controls, say. An old copy saved again would undo them.
  window.onSettingsChanged(() => settings.load());
  window.onOpenRequest(showRequested);
  showRequested();
});
// What an assistant, or one of its links, wants shown.
async function showRequested() {
  const request = await window.diagnostics.takeOpenRequest();
  if (!request) return;
  if ('view' in request) await openShared(request.view);
  else await router.push(request);
}
window.addEventListener('keydown', (event) => {
  const pressed = shortcutFromPress(event);
  if (!pressed) return;
  const live = liveSessions.find((session) => settings.settings.shortcuts[session.shortcut] === pressed);
  if (!live) return;
  event.preventDefault();
  router.push({ name: 'signals', query: { session: live.id } });
});
</script>

<template>
  <RouterView v-if="route.meta.bare" />
  <template v-else>
    <NavBar />
    <ShareDialog @open="openShared" />
    <main class="main-content">
      <RouterView v-slot="{ Component }">
        <component v-if="route.name === 'signals'" :is="Component" :key="revision" :initial-view="initial" />
        <component v-else :is="Component" />
      </RouterView>
    </main>
  </template>
</template>
