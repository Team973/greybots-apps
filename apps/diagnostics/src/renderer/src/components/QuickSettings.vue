<script setup lang="ts">
import '@material/web/button/filled-button';
import '@material/web/button/outlined-button';
import { ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import PerformanceSettings from './PerformanceSettings.vue';
import AppDialog from '@greybots/common/components/AppDialog.vue';
import Switch from '@greybots/common/components/Switch.vue';
import { useViewModeStore } from '@greybots/common/stores/view-mode-store';

import type { McpStatus } from '@shared/mcp';

// The gear in the nav bar: light or dark, the MCP server, and the way to the
// rest of the settings.
const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ close: [] }>();
const router = useRouter();
const viewMode = useViewModeStore();

const mcp = ref<McpStatus | null>(null);
const busy = ref(false);
const copied = ref(false);
const problem = ref('');

async function run(action: () => Promise<McpStatus>) {
  busy.value = true;
  problem.value = '';
  try {
    mcp.value = await action();
  } catch (error) {
    problem.value = String(error).replace(/^.*?Error: (?:Error: )?/, '');
  } finally {
    busy.value = false;
  }
}
watch(() => props.open, (open) => {
  copied.value = false;
  if (open) run(() => window.diagnostics.getMcpStatus());
});

function setMcp(on: boolean) {
  if (busy.value) return;
  copied.value = false;
  run(() => window.diagnostics.setMcpServer(on));
}

async function copy() {
  try {
    await navigator.clipboard.writeText(mcp.value?.prompt ?? '');
    copied.value = true;
  } catch {
    problem.value = 'Select the prompt and copy it.';
  }
}

function allSettings() {
  emit('close');
  router.push('/settings');
}
</script>

<template>
  <AppDialog :open="open" title="Settings" @close="emit('close')">
    <div class="row">
      <span id="theme-label">Theme</span>
      <div class="choices" role="group" aria-labelledby="theme-label">
        <button v-for="theme in (['light', 'dark'] as const)" :id="`theme-${theme}`" :key="theme"
          :aria-pressed="viewMode.isDarkMode === (theme === 'dark')" @click="viewMode.setThemePreference(theme)">
          {{ theme === 'light' ? '☀ Light' : '☾ Dark' }}
        </button>
      </div>
    </div>

    <PerformanceSettings :open="open" :server="!!mcp?.running" />
    <div class="row">
      <label for="mcp-switch">Enable MCP server</label>
      <Switch id="mcp-switch" aria-label="Enable MCP server" :disabled="busy || !mcp" :model-value="mcp?.enabled ?? false" @update:model-value="setMcp($event as boolean)"></Switch>
    </div>
    <p class="hint">
      Lets Claude Code or Codex on this computer read logs and reports, control log sync, and show you things in this app.
    </p>
    <template v-if="mcp?.prompt">
      <label for="mcp-prompt">Paste this into Claude Code or Codex to connect it:</label>
      <textarea id="mcp-prompt" readonly rows="7" :value="mcp.prompt" @focus="($event.target as HTMLTextAreaElement).select()"></textarea>
      <div class="copy">
        <span class="hint">It includes a password for this app. Don't share it.</span>
        <md-filled-button id="copy-mcp-prompt" @click="copy">{{ copied ? 'Copied' : 'Copy prompt' }}</md-filled-button>
      </div>
    </template>
    <p v-if="problem || mcp?.error" class="error-text" role="alert">{{ problem || mcp?.error }}</p>

    <template #actions>
      <md-outlined-button id="all-settings" @click="allSettings">All settings</md-outlined-button>
      <md-outlined-button @click="emit('close')">Close</md-outlined-button>
    </template>
  </AppDialog>
</template>

<style scoped>
.row,
.copy {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.row {
  min-height: 40px;
}

p {
  margin: 0;
}

.choices {
  display: flex;
  gap: 4px;
}

.choices button {
  padding: 6px 12px;
  border: 1px solid currentColor;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}

.choices button[aria-pressed='true'] {
  background: var(--header-color);
  color: var(--header-text-color);
}

textarea {
  box-sizing: border-box;
  width: 100%;
  padding: 8px;
  border: 1px solid currentColor;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font: 0.8rem ui-monospace, monospace;
  resize: vertical;
}
</style>
