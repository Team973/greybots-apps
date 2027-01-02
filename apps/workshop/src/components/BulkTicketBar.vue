<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import SearchBox from './SearchBox.vue';
import { applyBulk, bulkActionLabels, type BulkAction } from '@/lib/bulk';
import { errorMessage } from '@/lib/db';
import type { SearchOption } from '@/lib/search';
import { statusLabels, type Ticket } from '@/lib/tickets';
import { useDirectoryStore } from '@/stores/directory-store';

// What to do with the tickets ticked on the Tickets page: pick one thing to
// change, what to change it to, and Apply. They stay ticked, to change
// something else next. It calls `reload` after every try, since one that fails
// part way may have changed some of them.
const props = defineProps<{ tickets: Ticket[]; reload: () => Promise<void> }>();
const emit = defineEmits<{ clear: [] }>();

const directory = useDirectoryStore();

const action = ref<BulkAction>('milestone');
// An option's id or a date; null until one's picked.
const value = ref<string | null>(null);
const busy = ref(false);
const error = ref('');
const notice = ref('');

watch(action, () => {
  // An empty date clears it.
  value.value = action.value === 'due' ? '' : null;
});
// What the last one did is old news once the selection changes (but not if
// that's because the change took some off the page's filtered list).
watch(
  () => props.tickets.map((t) => t.id).join(),
  () => {
    if (!busy.value) notice.value = '';
  }
);

const people = (list: { user_id: string; name: string }[]) => list.map((p) => ({ id: p.user_id, name: p.name }));
const options = computed<SearchOption[]>(() => {
  switch (action.value) {
    case 'milestone':
      return [...directory.openMilestones, { id: '', name: 'No milestone' }];
    case 'owner':
      return [...people(directory.assignable), { id: '', name: 'Nobody' }];
    case 'addAssignee':
      return people(directory.assignable);
    // Only what some of them have.
    case 'removeAssignee':
      return people(directory.people.filter((p) => props.tickets.some((t) => t.assignee_ids.includes(p.user_id))));
    case 'addComponent':
      return directory.activeComponents;
    case 'removeComponent':
      return directory.components.filter((c) => props.tickets.some((t) => t.component_ids.includes(c.id)));
    case 'stage':
      return (['open', 'in_progress', 'overdue'] as const).map((id) => ({ id, name: statusLabels[id] }));
    default:
      return [];
  }
});
const chosen = computed(() => options.value.find((o) => o.id === value.value)?.name ?? '');
const ready = computed(() => action.value === 'due' || !!chosen.value);

async function apply() {
  if (!ready.value || busy.value) return;
  error.value = '';
  notice.value = '';
  busy.value = true;
  const ids = props.tickets.map((t) => t.id);
  try {
    const changed = (await applyBulk(ids, action.value, value.value ?? '')).length;
    const same = ids.length - changed;
    notice.value = `Changed ${changed} ${changed === 1 ? 'ticket' : 'tickets'}.${same ? ` ${same} left as ${same === 1 ? 'it was' : 'they were'} (already set, or can't change that way).` : ''}`;
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    await props.reload();
    await nextTick();
    busy.value = false;
  }
}
</script>

<template>
  <div class="bulk-bar" role="region" aria-label="Change the selected tickets">
    <form class="controls" @submit.prevent="apply">
      <strong>{{ tickets.length }} selected</strong>
      <select v-model="action" class="control" aria-label="What to change">
        <option v-for="(label, key) in bulkActionLabels" :key="key" :value="key">{{ label }}</option>
      </select>
      <input v-if="action === 'due'" v-model="value" class="control" type="date" aria-label="Estimated completion" />
      <SearchBox v-else :key="action" :label="bulkActionLabels[action]" placeholder="Pick one" :options="options" :chosen="chosen" @pick="value = $event" />
      <button type="submit" class="button small primary" :disabled="busy || !ready || !tickets.length">{{ action === 'due' && !value ? 'Clear date' : 'Apply' }}</button>
      <button type="button" class="button small" :disabled="busy" @click="emit('clear')">Unselect</button>
    </form>
    <p v-if="error" class="error-text" role="alert">{{ error }}</p>
    <p v-else-if="notice" class="muted" role="status">{{ notice }}</p>
  </div>
</template>

<style scoped>
/* Stays in view at the bottom while the list scrolls. */
.bulk-bar {
  position: sticky;
  bottom: 12px;
  z-index: 10;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--header-color);
  background: var(--tile-background-color);
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.35);
}

.controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.bulk-bar p {
  margin: 0;
  font-size: 0.85rem;
}
</style>
