<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import BulkTicketBar from '@/components/BulkTicketBar.vue';
import NewTicketDialog from '@/components/NewTicketDialog.vue';
import TicketRow from '@/components/TicketRow.vue';
import { errorMessage } from '@/lib/db';
import { fetchTickets, ticketMatches, type Ticket } from '@/lib/tickets';
import { useAuthStore } from '@/stores/auth-store';
import { useDirectoryStore } from '@/stores/directory-store';

// Every ticket, filterable by status, milestone, component, and person. The
// filters live in the URL, so a filtered list can be shared or bookmarked.
// Members and above tick tickets to change several at once.
const auth = useAuthStore();
const directory = useDirectoryStore();
const route = useRoute();
const router = useRouter();

type StatusFilter = 'active' | 'closed' | 'all';
const query = (key: string) => (typeof route.query[key] === 'string' ? (route.query[key] as string) : '');

const status = ref<StatusFilter>((query('status') as StatusFilter) || 'active');
const milestone = ref(query('milestone'));
const component = ref(query('component'));
const person = ref(query('person'));
const search = ref(query('q'));

const tickets = ref<Ticket[]>([]);
const loaded = ref(false);
const error = ref('');
const creating = ref(false);

async function load() {
  error.value = '';
  try {
    tickets.value = await fetchTickets({ status: status.value });
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    loaded.value = true;
  }
}
watch(status, load, { immediate: true });

watch([status, milestone, component, person, search], () => {
  const next: Record<string, string> = {};
  if (status.value !== 'active') next.status = status.value;
  if (milestone.value) next.milestone = milestone.value;
  if (component.value) next.component = component.value;
  if (person.value) next.person = person.value;
  if (search.value.trim()) next.q = search.value.trim();
  router.replace({ query: next });
});

const shown = computed(() =>
  tickets.value.filter((t) => ticketMatches(t, { milestone: milestone.value, component: component.value, person: person.value, search: search.value }))
);

// --- Changing several at once ---
const ticked = ref<Set<string>>(new Set());
// Only what's on the list: one that's been filtered out isn't changed unseen.
const selected = computed(() => shown.value.filter((t) => ticked.value.has(t.id)));
const allSelected = computed(() => shown.value.length > 0 && selected.value.length === shown.value.length);
function toggle(id: string) {
  const next = new Set(ticked.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  ticked.value = next;
}
function toggleAll() {
  ticked.value = allSelected.value ? new Set() : new Set(shown.value.map((t) => t.id));
}

function onCreated(ticket: Ticket) {
  router.push(`/tickets/${ticket.number}`);
}
</script>

<template>
  <div class="page">
    <header class="page-header">
      <h1>Tickets</h1>
      <button v-if="auth.isMember" class="button primary" @click="creating = true">New ticket</button>
    </header>

    <div class="filters">
      <div class="segmented" role="group" aria-label="Status">
        <button :class="{ on: status === 'active' }" @click="status = 'active'">Open</button>
        <button :class="{ on: status === 'closed' }" @click="status = 'closed'">Closed</button>
        <button :class="{ on: status === 'all' }" @click="status = 'all'">All</button>
      </div>
      <input v-model="search" class="control search" type="search" placeholder="Search tickets" aria-label="Search tickets" />
      <select v-model="person" class="control" aria-label="Person">
        <option value="">Anyone</option>
        <option :value="auth.userId">Me</option>
        <option value="unassigned">Unassigned</option>
        <option v-for="p in directory.assignable" :key="p.user_id" :value="p.user_id">{{ p.name }}</option>
      </select>
      <select v-model="milestone" class="control" aria-label="Milestone">
        <option value="">Any milestone</option>
        <option value="none">No milestone</option>
        <option v-for="m in directory.milestones" :key="m.id" :value="m.id">{{ m.name }}</option>
      </select>
      <select v-model="component" class="control" aria-label="Component">
        <option value="">Any component</option>
        <option v-for="c in directory.components" :key="c.id" :value="c.id">{{ c.name }}</option>
      </select>
    </div>

    <p v-if="error" class="error-text">{{ error }}</p>
    <p v-if="!loaded" class="empty">Loading…</p>
    <template v-else>
      <div class="list-header">
        <label v-if="auth.isMember && shown.length" class="select-all">
          <input type="checkbox" :checked="allSelected" :indeterminate="selected.length > 0 && !allSelected" @change="toggleAll" /> Select all
        </label>
        <span class="muted">{{ shown.length }} {{ shown.length === 1 ? 'ticket' : 'tickets' }}</span>
      </div>
      <ul v-if="shown.length" class="ticket-list">
        <TicketRow v-for="ticket in shown" :key="ticket.id" :ticket="ticket" show-milestone>
          <template v-if="auth.isMember" #select>
            <label class="pick"><input type="checkbox" :checked="ticked.has(ticket.id)" :aria-label="`Select #${ticket.number}`" @change="toggle(ticket.id)" /></label>
          </template>
        </TicketRow>
      </ul>
      <p v-else class="empty">No tickets match.</p>
      <!-- Stays (to say what it did) when a change takes them all off this list. -->
      <BulkTicketBar v-if="auth.isMember && ticked.size" :tickets="selected" :reload="load" @clear="ticked = new Set()" />
    </template>

    <NewTicketDialog :open="creating" @close="creating = false" @created="onCreated" />
  </div>
</template>

<style scoped>
.filters {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.filters .control {
  flex: 1 1 150px;
}

.filters .search {
  flex: 2 1 200px;
}

.list-header {
  display: flex;
  align-items: center;
  gap: 12px;
  font-size: 0.85rem;
}

.select-all {
  display: flex;
  align-items: center;
  gap: 6px;
  padding-left: 16px;
  cursor: pointer;
}

/* A bigger target than the box itself: missing it opens the ticket. */
.pick {
  margin: -8px;
  padding: 8px;
  cursor: pointer;
}

.pick input,
.select-all input {
  width: 18px;
  height: 18px;
  margin: 0;
  cursor: pointer;
}

.pick input {
  display: block;
}

.ticket-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding: 0;
}
</style>
