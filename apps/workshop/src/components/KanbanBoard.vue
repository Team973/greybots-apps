<script setup lang="ts">
import { computed, ref } from 'vue';
import CloseTicketDialog from './CloseTicketDialog.vue';
import TicketCard from './TicketCard.vue';
import { formatSessionTime } from '@/lib/dates';
import { errorMessage } from '@/lib/db';
import { fetchNextSession, type Session } from '@/lib/sessions';
import { patchTicket, reopenTicket, stageChoicesFor, statusLabels, type Ticket, type TicketStatus } from '@/lib/tickets';
import { useAuthStore } from '@/stores/auth-store';

// Tickets as a Kanban board: a column per stage. Drag a card to another
// column, or use its Move menu, to change its stage; only the moves the
// ticket page allows are offered (members move open tickets, leads and admins
// also close and reopen). Closing asks why, as on the ticket page. Moving a
// ticket to In progress puts it on the plan for the shop session happening
// now or the next one (the database does that), and a note says which.
//
// The page owns the tickets: the board shows them (sorted by `order` within
// each column, or as given) and emits `update` with a ticket's new state as
// it moves (straight away, then as saved, or back as it was if saving fails).
// Slots: `card-select` (top left), `card-tags` (chips) and `card-actions`
// (buttons) on each card,
// `column-hint` under a column's heading.
//
// `layout` is 'columns' (side by side, the usual board) or 'stacked' (the
// stages one under another, each a full-width band of full-width cards, as on
// a session page beside its details).
const props = withDefaults(defineProps<{ tickets: Ticket[]; order?: (a: Ticket, b: Ticket) => number; layout?: 'columns' | 'stacked' }>(), {
  order: undefined,
  layout: 'columns'
});
const emit = defineEmits<{ update: [ticket: Ticket] }>();

const auth = useAuthStore();

const columns: TicketStatus[] = ['open', 'in_progress', 'overdue', 'closed'];

const error = ref('');
const notice = ref('');
// Tickets with a move being saved.
const busy = ref(new Set<string>());

const byColumn = computed(() => {
  const groups = Object.fromEntries(columns.map((c) => [c, [] as Ticket[]])) as Record<TicketStatus, Ticket[]>;
  for (const t of props.tickets) groups[t.status]?.push(t);
  if (props.order) for (const c of columns) groups[c].sort(props.order);
  return groups;
});

const choicesFor = (t: Ticket) => stageChoicesFor(t, auth);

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
  emit('update', { ...ticket, status: to, close_reason: null, closed_at: null, closed_by: null });
  busy.value = new Set(busy.value).add(ticket.id);
  try {
    emit('update', ticket.status === 'closed' ? await reopenTicket(ticket) : await patchTicket(ticket, { status: to }));
    if (to === 'in_progress') notice.value = planNotice(ticket, await fetchNextSession());
  } catch (e) {
    emit('update', ticket);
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
</script>

<template>
  <div class="kanban">
    <p v-if="error" class="error-text" role="alert">{{ error }}</p>
    <p v-if="notice" class="notice" role="status">{{ notice }}</p>

    <div class="board" :class="[layout, { dragging: !!dragging }]">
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
        <slot name="column-hint" :column="column" />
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
          >
            <template v-if="$slots['card-select']" #select>
              <slot name="card-select" :ticket="ticket" />
            </template>
            <template v-if="$slots['card-tags']" #tags>
              <slot name="card-tags" :ticket="ticket" />
            </template>
            <template v-if="$slots['card-actions']" #actions>
              <slot name="card-actions" :ticket="ticket" :column="byColumn[column]" />
            </template>
          </TicketCard>
        </ul>
        <p v-if="!byColumn[column].length" class="muted empty-column">Nothing here.</p>
      </section>
    </div>

    <CloseTicketDialog v-if="closing" :open="!!closing" :ticket="closing" @close="closing = null" @closed="emit('update', $event)" />
  </div>
</template>

<style scoped>
.kanban {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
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

/* Stacked: every band, and every card in it, is full width. */
.board.stacked {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  overflow-x: visible;
}

.board.stacked .column {
  min-height: 0;
}

.board.stacked .empty-column {
  text-align: left;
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
