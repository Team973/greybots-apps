<script setup lang="ts">
import { computed, ref } from 'vue';
import { RouterLink } from 'vue-router';
import ComponentChips from './ComponentChips.vue';
import StageMenu from './StageMenu.vue';
import { formatDay } from '@/lib/dates';
import { isOverdue, statusText, type StageChoice, type Ticket, type TicketStatus } from '@/lib/tickets';
import { useAuthStore } from '@/stores/auth-store';
import { useDirectoryStore } from '@/stores/directory-store';

// One ticket on the board: number, title, due date, milestone, components
// and people. The card opens the ticket; it can be dragged to another column
// (where the person is allowed to move it), and its Move menu does the same
// without dragging (phones, keyboards). Pages add their own bits with slots:
// `select` goes at the top left, before the title (a checkbox to pick the
// card, as on a milestone), `tags` goes with the card's chips (a session plan's "Carried over"), and
// `actions` sits at the bottom, above the card's link, for buttons (a session
// plan's reorder and remove).
const props = defineProps<{ ticket: Ticket; choices: StageChoice[]; busy?: boolean }>();
const emit = defineEmits<{ move: [to: TicketStatus]; dragstart: []; dragend: [] }>();

const auth = useAuthStore();
const directory = useDirectoryStore();

const people = computed(() => {
  const ids = [props.ticket.owner_id, ...props.ticket.assignee_ids].filter((id, i, all): id is string => !!id && all.indexOf(id) === i);
  return ids.map((id) => directory.personName(id)).join(', ');
});
const mine = computed(() => !!auth.userId && (props.ticket.owner_id === auth.userId || props.ticket.assignee_ids.includes(auth.userId)));
const milestone = computed(() => directory.milestone(props.ticket.milestone_id));
const draggable = computed(() => props.choices.length > 0 && !props.busy);
// While this card is the one being dragged (it stays in place, faded).
const lifted = ref(false);

function onDragStart(event: DragEvent) {
  if (!event.dataTransfer) return;
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', `#${props.ticket.number}`);
  lifted.value = true;
  emit('dragstart');
}
function onDragEnd() {
  lifted.value = false;
  emit('dragend');
}
</script>

<template>
  <li
    class="ticket-card"
    :class="{ mine, busy, closed: ticket.status === 'closed', draggable, lifted }"
    :draggable="draggable"
    :title="draggable ? 'Drag to another column to change its stage' : undefined"
    @dragstart="onDragStart"
    @dragend="onDragEnd"
  >
    <div class="top">
      <div v-if="$slots.select" class="select">
        <slot name="select" />
      </div>
      <RouterLink :to="`/tickets/${ticket.number}`" class="title" draggable="false">
        <span class="number">#{{ ticket.number }}</span> {{ ticket.title }}
      </RouterLink>
      <!-- A grip, the usual sign that something can be dragged. -->
      <svg v-if="draggable" class="grip" viewBox="0 0 10 16" width="10" height="16" aria-hidden="true">
        <circle cx="2" cy="2" r="1.5" /><circle cx="8" cy="2" r="1.5" />
        <circle cx="2" cy="8" r="1.5" /><circle cx="8" cy="8" r="1.5" />
        <circle cx="2" cy="14" r="1.5" /><circle cx="8" cy="14" r="1.5" />
      </svg>
    </div>
    <div v-if="ticket.status === 'closed' || ticket.due_date || milestone || ticket.component_ids.length || $slots.tags" class="meta">
      <span v-if="ticket.status === 'closed'" class="chip" :class="[`status-${ticket.status}`, ticket.close_reason ? `reason-${ticket.close_reason}` : '']">
        {{ statusText(ticket) }}
      </span>
      <span v-if="ticket.due_date" class="chip" :class="{ overdue: isOverdue(ticket) }">
        {{ isOverdue(ticket) ? 'Past due · ' : 'Due ' }}{{ formatDay(ticket.due_date) }}
      </span>
      <span v-if="milestone" class="chip">{{ milestone.name }}</span>
      <ComponentChips :model-value="ticket.component_ids" />
      <slot name="tags" />
    </div>
    <div v-if="people || choices.length || $slots.actions" class="footer">
      <span class="people muted">{{ people }}</span>
      <div v-if="choices.length || $slots.actions" class="controls">
        <slot name="actions" />
        <StageMenu v-if="choices.length" compact :status="ticket.status" :label="statusText(ticket)" :choices="choices" @pick="emit('move', $event)" />
      </div>
    </div>
  </li>
</template>

<style scoped>
.ticket-card {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid rgba(128, 128, 128, 0.3);
  border-left: 4px solid transparent;
  background: var(--tile-background-color);
  list-style: none;
}

.ticket-card.draggable {
  cursor: grab;
  transition:
    transform 0.12s,
    box-shadow 0.12s,
    opacity 0.12s;
}

/* Lifts a little under the pointer, like something that can be picked up. */
.ticket-card.draggable:hover {
  transform: translateY(-2px);
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.25);
}

.ticket-card.draggable:active {
  cursor: grabbing;
}

/* Where the card was picked up from, while it's being dragged. */
.ticket-card.lifted {
  opacity: 0.4;
  border-style: dashed;
  transform: none;
  box-shadow: none;
}

.top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}

/* Above the stretched link, so ticking it doesn't open the ticket. */
.select {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: center;
  flex-shrink: 0;
  min-height: 1.5em;
}

/* A page can leave it empty for some cards (closed ones on a milestone). */
.select:empty {
  display: none;
}

.grip {
  flex-shrink: 0;
  margin-top: 3px;
  fill: currentColor;
  opacity: 0.35;
  transition: opacity 0.12s;
}

.ticket-card.draggable:hover .grip {
  opacity: 0.8;
}

/* On touch screens cards don't drag (the Move menu does it), so no grip. */
@media (hover: none), (pointer: coarse) {
  .grip {
    display: none;
  }
}

.ticket-card.mine {
  border-left-color: var(--header-color);
}

.ticket-card.busy {
  opacity: 0.6;
}

.ticket-card.closed .title {
  opacity: 0.65;
}

.ticket-card:hover {
  border-color: rgba(128, 128, 128, 0.55);
}

.title {
  flex: 1;
  min-width: 0;
  color: inherit;
  font-weight: 600;
  text-decoration: none;
  /* Breaks between words, and inside a word only if it can't fit at all. */
  overflow-wrap: break-word;
}

/* Stretched over the whole card, so anywhere on it opens the ticket. */
.title::after {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
}

.ticket-card:hover .title {
  text-decoration: underline;
}

.title:focus-visible {
  outline: none;
}

.title:focus-visible::after {
  outline: 2px solid var(--header-hover-color);
  outline-offset: -2px;
}

.number {
  opacity: 0.6;
  font-weight: 400;
}

.meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 6px;
}

.footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 8px;
}

/* The names take what room the buttons leave, but never less than a short
   name's width: past that, the buttons drop to their own line instead. */
.people {
  flex: 1 1 8em;
  font-size: 0.82rem;
  overflow-wrap: break-word;
}

/* Above the stretched link, so the menu and buttons still work. */
.controls {
  position: relative;
  z-index: 1;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
  margin-left: auto;
}
</style>
