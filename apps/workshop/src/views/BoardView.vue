<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import KanbanBoard from '@/components/KanbanBoard.vue';
import NewTicketDialog from '@/components/NewTicketDialog.vue';
import { errorMessage } from '@/lib/db';
import { fetchBoardTickets, ticketMatches, type Ticket } from '@/lib/tickets';
import { useAuthStore } from '@/stores/auth-store';
import { useDirectoryStore } from '@/stores/directory-store';

// Every ticket as a Kanban board (KanbanBoard does the columns and moving).
// The Closed column only shows what was closed recently. The filters live in
// the URL, as on Tickets.
const auth = useAuthStore();
const directory = useDirectoryStore();
const route = useRoute();
const router = useRouter();

const closedDays = 14;

const query = (key: string) => (typeof route.query[key] === 'string' ? (route.query[key] as string) : '');
const milestone = ref(query('milestone'));
const component = ref(query('component'));
const person = ref(query('person'));
const search = ref(query('q'));

watch([milestone, component, person, search], () => {
  const next: Record<string, string> = {};
  if (milestone.value) next.milestone = milestone.value;
  if (component.value) next.component = component.value;
  if (person.value) next.person = person.value;
  if (search.value.trim()) next.q = search.value.trim();
  router.replace({ query: next });
});

const tickets = ref<Ticket[]>([]);
const loaded = ref(false);
const error = ref('');
const creating = ref(false);

async function load() {
  error.value = '';
  try {
    tickets.value = await fetchBoardTickets(closedDays);
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    loaded.value = true;
  }
}
load();

const shown = computed(() =>
  tickets.value.filter((t) => ticketMatches(t, { milestone: milestone.value, component: component.value, person: person.value, search: search.value }))
);

// Soonest due first (undated after), then oldest; Closed is newest closed first.
function order(a: Ticket, b: Ticket): number {
  if (a.status === 'closed') return (b.closed_at ?? '').localeCompare(a.closed_at ?? '');
  if (a.due_date !== b.due_date) return !a.due_date ? 1 : !b.due_date ? -1 : a.due_date.localeCompare(b.due_date);
  return a.number - b.number;
}

function replace(ticket: Ticket) {
  tickets.value = tickets.value.map((t) => (t.id === ticket.id ? ticket : t));
}

function onCreated(ticket: Ticket) {
  tickets.value = [...tickets.value, ticket];
}
</script>

<template>
  <div class="page">
    <header class="page-header">
      <h1>Board</h1>
      <button v-if="auth.isMember" class="button primary" @click="creating = true">New ticket</button>
    </header>

    <div class="filters">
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

    <p v-if="error" class="error-text" role="alert">{{ error }}</p>
    <p v-if="!loaded" class="empty">Loading…</p>
    <KanbanBoard v-else :tickets="shown" :order="order" @update="replace">
      <template #column-hint="{ column }">
        <p v-if="column === 'closed'" class="muted hint">The last {{ closedDays }} days. <RouterLink to="/tickets?status=closed">All closed</RouterLink></p>
      </template>
    </KanbanBoard>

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

.hint {
  margin: -4px 0 0;
  font-size: 0.8rem;
}
</style>
