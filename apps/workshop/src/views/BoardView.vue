<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import CloseTicketDialog from '@/components/CloseTicketDialog.vue';
import NewTicketDialog from '@/components/NewTicketDialog.vue';
import TicketCard from '@/components/TicketCard.vue';
import { formatSessionTime } from '@/lib/dates';
import { errorMessage } from '@/lib/db';
import { fetchNextSession, type Session } from '@/lib/sessions';
import {
  fetchBoardTickets,
  patchTicket,
  reopenTicket,
  stageChoicesFor,
  statusLabels,
  ticketMatches,
  type Ticket,
  type TicketStatus
} from '@/lib/tickets';
import { useAuthStore } from '@/stores/auth-store';
import { useDirectoryStore } from '@/stores/directory-store';

// The tickets as a Kanban board: a column per stage. Drag a card to another
// column, or use its Move menu, to change its stage; only the moves the
// ticket page allows are offered (members move open tickets, leads and admins
// also close and reopen). Closing asks why, as on the ticket page. Moving a
// ticket to In progress puts it on the plan for the shop session happening
// now or the next one (the database does that). The Closed column only shows
// what was closed recently. The filters live in the URL, as on Tickets.
const auth = useAuthStore();
const directory = useDirectoryStore();
const route = useRoute();
const router = useRouter();

const closedDays = 14;
const columns: TicketStatus[] = ['open', 'in_progress', 'overdue', 'closed'];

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
const notice = ref('');
const creating = ref(false);
// Tickets with a move being saved.
const busy = ref(new Set<string>());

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
const byColumn = computed(() => {
  const groups = Object.fromEntries(columns.map((c) => [c, [] as Ticket[]])) as Record<TicketStatus, Ticket[]>;
  for (const t of shown.value) groups[t.status]?.push(t);
  for (const c of columns) groups[c].sort(order);
  return groups;
});

const choicesFor = (t: Ticket) => stageChoicesFor(t, auth);

function replace(ticket: Ticket) {
  tickets.value = tickets.value.map((t) => (t.id === ticket.id ? ticket : t));
}

// Moves a ticket, showing it in its new column straight away and putting it
// back if the save fails.
async function move(ticket: Ticket, to: TicketStatus) {
  if (to === ticket.status || busy.value.has(ticket.id)) return;
  if (!choicesFor(ticket).some((c) => c.to === to)) return;
  error.value = '';
  notice.value = '';
  if (to === 'closed') {
    closing.value = ticket;
    return;
  }
  replace({ ...ticket, status: to, close_reason: null, closed_at: null, closed_by: null });
  busy.value = new Set(busy.value).add(ticket.id);
  try {
    replace(ticket.status === 'closed' ? await reopenTicket(ticket) : await patchTicket(ticket, { status: to }));
    if (to === 'in_progress') notice.value = planNotice(ticket, await fetchNextSession());
  } catch (e) {
    replace(ticket);
    error.value = `Couldn't move #${ticket.number}: ${errorMessage(e)}`;
  } finally {
    const next = new Set(busy.value);
    next.delete(ticket.id);
    busy.value = next;
  }
}

function planNotice(ticket: Ticket, session: Session | null): string {
  if (!session) return `#${ticket.number} is in progress. There's no shop session coming up to plan it for.`;
  return `#${ticket.number} is in progress, and on the plan for ${session.title} · ${formatSessionTime(session.starts_at, session.ends_at)}.`;
}

// --- Closing (asks why) ---

const closing = ref<Ticket | null>(null);
function onClosed(closed: Ticket) {
  replace(closed);
}

// --- Dragging ---

const dragging = ref<Ticket | null>(null);
const over = ref<TicketStatus | null>(null);
const canDrop = (column: TicketStatus) => !!dragging.value && choicesFor(dragging.value).some((c) => c.to === column);

function onDragOver(event: DragEvent, column: TicketStatus) {
  if (!canDrop(column)) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
  over.value = column;
}
function onDragLeave(event: DragEvent, column: TicketStatus) {
  const target = event.currentTarget as HTMLElement;
  if (over.value === column && !target.contains(event.relatedTarget as Node)) over.value = null;
}
function onDrop(event: DragEvent, column: TicketStatus) {
  event.preventDefault();
  const ticket = dragging.value;
  dragging.value = null;
  over.value = null;
  if (ticket) move(ticket, column);
}
function onDragEnd() {
  dragging.value = null;
  over.value = null;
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
    <p v-if="notice" class="notice" role="status">{{ notice }}</p>
    <p v-if="!loaded" class="empty">Loading…</p>

    <div v-else class="board" :class="{ dragging: !!dragging }">
      <section
        v-for="column in columns"
        :key="column"
        class="column"
        :class="[`stage-${column}`, { droppable: canDrop(column), over: over === column, blocked: dragging && !canDrop(column) && dragging.status !== column }]"
        :aria-label="statusLabels[column]"
        @dragover="onDragOver($event, column)"
        @dragleave="onDragLeave($event, column)"
        @drop="onDrop($event, column)"
      >
        <header class="column-header">
          <h2>{{ statusLabels[column] }}</h2>
          <span class="count">{{ byColumn[column].length }}</span>
        </header>
        <p v-if="column === 'closed'" class="muted hint">The last {{ closedDays }} days. <RouterLink to="/tickets?status=closed">All closed</RouterLink></p>
        <ul class="cards">
          <TicketCard
            v-for="ticket in byColumn[column]"
            :key="ticket.id"
            :ticket="ticket"
            :choices="choicesFor(ticket)"
            :busy="busy.has(ticket.id)"
            @move="move(ticket, $event)"
            @dragstart="dragging = ticket"
            @dragend="onDragEnd"
          />
        </ul>
        <p v-if="!byColumn[column].length" class="muted empty-column">Nothing here.</p>
      </section>
    </div>

    <NewTicketDialog :open="creating" @close="creating = false" @created="onCreated" />
    <CloseTicketDialog v-if="closing" :open="!!closing" :ticket="closing" @close="closing = null" @closed="onClosed" />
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

.notice {
  margin: 0;
  padding: 8px 12px;
  border-radius: 8px;
  border-left: 4px solid var(--stage-in_progress);
  background: color-mix(in srgb, var(--stage-in_progress) 12%, transparent);
}

/* A column per stage; on narrow screens they scroll sideways inside the
   board, not the page. */
.board {
  display: grid;
  grid-template-columns: repeat(4, minmax(240px, 1fr));
  gap: 12px;
  align-items: start;
  overflow-x: auto;
  padding-bottom: 4px;
}

.column {
  --stage: var(--stage-open);
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 160px;
  padding: 10px;
  border-radius: 10px;
  border: 2px solid transparent;
  border-top: 4px solid var(--stage);
  background: rgba(128, 128, 128, 0.08);
  transition:
    border-color 0.1s,
    opacity 0.1s;
}

.column.stage-in_progress {
  --stage: var(--stage-in_progress);
}

.column.stage-overdue {
  --stage: var(--stage-overdue);
}

.column.stage-closed {
  --stage: var(--stage-closed);
}

/* While dragging: where the card can go is outlined, where it can't is
   dimmed, and the column under it is filled in. */
.board.dragging .column.droppable {
  border-color: color-mix(in srgb, var(--stage) 50%, transparent);
  border-top-color: var(--stage);
}

.column.over {
  border-color: var(--stage);
  background: color-mix(in srgb, var(--stage) 14%, transparent);
}

.column.blocked {
  opacity: 0.45;
}

.column-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.column-header h2 {
  margin: 0;
  font-size: 1rem;
}

.count {
  min-width: 1.6em;
  padding: 0 6px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--stage) 20%, transparent);
  font-size: 0.8rem;
  font-weight: 600;
  text-align: center;
}

.hint {
  margin: -4px 0 0;
  font-size: 0.8rem;
}

.cards {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 0;
  padding: 0;
}

.empty-column {
  margin: 0;
  font-size: 0.85rem;
  text-align: center;
}
</style>
