<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import AppDialog from '@greybots/common/components/AppDialog.vue';
import AddChecklistDialog from '@/components/AddChecklistDialog.vue';
import ChecklistRow from '@/components/ChecklistRow.vue';
import EditableField from '@/components/EditableField.vue';
import NewTicketDialog from '@/components/NewTicketDialog.vue';
import PeoplePicker from '@/components/PeoplePicker.vue';
import KanbanBoard from '@/components/KanbanBoard.vue';
import { addAutoChecklists, fetchComingChecklists, fetchSessionChecklists, type ChecklistTemplate, type FullChecklist } from '@/lib/checklists';
import { errorMessage } from '@/lib/db';
import { formatSessionTime } from '@/lib/dates';
import {
  addToPlan,
  fetchNeighbors,
  fetchPlan,
  fetchSession,
  removeFromPlan,
  reorderPlan,
  seedPlan,
  sessionKindLabels,
  updateSession,
  type PlanItem,
  type Session
} from '@/lib/sessions';
import { fetchTickets, fetchTicketsByIds, isInterested, type Ticket } from '@/lib/tickets';
import { useAuthStore } from '@/stores/auth-store';
import { useDirectoryStore } from '@/stores/directory-store';

// A session's plan: the tickets to work on, as a Kanban board with the
// stages stacked one under another (members move cards between stages, as on
// the Board page). It starts
// as the previous session's unfinished tickets (carried over automatically
// the first time anyone opens it), and leads and admins add, remove, and
// reorder from there, like planning a one-session sprint. Cards keep the
// plan's order within each column. Leads also add checklists to it
// (copies of the team's checklist templates, each with an owner), and some,
// like the End of Shop Checklist, go on every shop session by themselves. The
// session's details sit in a sidebar, like a ticket's: leads click the shop
// boss to change it, and the change saves straight away.
const auth = useAuthStore();
const directory = useDirectoryStore();
const route = useRoute();

const session = ref<Session | null>(null);
const neighbors = ref<{ previous: Session | null; next: Session | null }>({ previous: null, next: null });
const plan = ref<PlanItem[]>([]);
const tickets = ref<Map<string, Ticket>>(new Map());
const checklists = ref<FullChecklist[]>([]);
const comingChecklists = ref<ChecklistTemplate[]>([]);
const loaded = ref(false);
const error = ref('');
const notice = ref('');
const busy = ref(false);

async function load() {
  error.value = '';
  notice.value = '';
  loaded.value = false;
  try {
    const id = route.params.id as string;
    let found = await fetchSession(id);
    if (found && !found.plan_seeded) {
      const added = await seedPlan(found.id);
      if (added) notice.value = `${added} unfinished ${added === 1 ? 'ticket was' : 'tickets were'} carried over from the previous session.`;
      found = await fetchSession(id);
    }
    session.value = found;
    if (found) {
      await addAutoChecklists(found);
      neighbors.value = await fetchNeighbors(found);
      await loadPlan();
    }
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    loaded.value = true;
  }
}

async function loadPlan() {
  if (!session.value) return;
  const [items, lists, coming] = await Promise.all([fetchPlan(session.value.id), fetchSessionChecklists(session.value.id), fetchComingChecklists(session.value)]);
  plan.value = items;
  checklists.value = lists;
  // (A lead may have added one early.)
  comingChecklists.value = coming.filter((t) => !lists.some((c) => c.template_id === t.id));
  const found = await fetchTicketsByIds(plan.value.map((p) => p.ticket_id));
  tickets.value = new Map(found.map((t) => [t.id, t]));
}
watch(() => route.params.id, load, { immediate: true });

const planned = computed(() => plan.value.map((item) => ({ item, ticket: tickets.value.get(item.ticket_id) })).filter((p): p is { item: PlanItem; ticket: Ticket } => !!p.ticket));
const doneCount = computed(() => planned.value.filter((p) => p.ticket.status === 'closed').length);
const mineCount = computed(() => planned.value.filter((p) => isInterested(p.ticket, auth.userId)).length);
const past = computed(() => !!session.value && Date.parse(session.value.ends_at) < Date.now());

async function act(action: () => Promise<unknown>) {
  error.value = '';
  busy.value = true;
  try {
    await action();
    await loadPlan();
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    busy.value = false;
  }
}

const remove = (ticket: Ticket) => act(() => removeFromPlan(session.value!.id, ticket.id));

const boardTickets = computed(() => planned.value.map((p) => p.ticket));
const carriedOver = computed(() => new Set(plan.value.filter((p) => p.carried_over).map((p) => p.ticket_id)));

// A card moved on the board (its stage changed).
function onTicketUpdate(ticket: Ticket) {
  tickets.value = new Map(tickets.value).set(ticket.id, ticket);
}

// Swaps a ticket with its neighbour in the same column (`by` is -1 for up,
// 1 for down), keeping every other ticket where it is in the plan.
function moveWithin(ticket: Ticket, column: Ticket[], by: number) {
  const neighbour = column[column.indexOf(ticket) + by];
  if (!neighbour) return;
  const ids = planned.value.map((p) => p.ticket.id);
  const a = ids.indexOf(ticket.id);
  const b = ids.indexOf(neighbour.id);
  [ids[a], ids[b]] = [ids[b], ids[a]];
  return act(() => reorderPlan(session.value!.id, ids));
}

function pullFromPrevious() {
  return act(async () => {
    const added = await seedPlan(session.value!.id, true);
    notice.value = added ? `Added ${added} unfinished ${added === 1 ? 'ticket' : 'tickets'} from the previous session.` : 'Everything unfinished from the previous session is already in this plan.';
  });
}

// --- Adding tickets ---
const picking = ref(false);
const candidates = ref<Ticket[]>([]);
const chosen = ref<Set<string>>(new Set());
const search = ref('');

async function openPicker() {
  picking.value = true;
  chosen.value = new Set();
  search.value = '';
  try {
    candidates.value = await fetchTickets({ status: 'active' });
  } catch (e) {
    error.value = errorMessage(e);
  }
}

const inPlan = computed(() => new Set(plan.value.map((p) => p.ticket_id)));
const shownCandidates = computed(() => {
  const words = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return candidates.value
    .filter((t) => !inPlan.value.has(t.id))
    .filter((t) => {
      const text = `#${t.number} ${t.title} ${directory.milestone(t.milestone_id)?.name ?? ''} ${[t.owner_id, ...t.assignee_ids].map((id) => directory.personName(id)).join(' ')}`.toLowerCase();
      return words.every((w) => text.includes(w));
    });
});

function toggle(id: string) {
  const next = new Set(chosen.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  chosen.value = next;
}

function addChosen() {
  const ids = candidates.value.filter((t) => chosen.value.has(t.id)).map((t) => t.id);
  const last = Math.max(0, ...plan.value.map((p) => p.sort_order));
  picking.value = false;
  return act(() => addToPlan(session.value!.id, ids, last));
}

// Checklists on this session.
const addingChecklist = ref(false);
const signedOffCount = computed(() => checklists.value.filter((c) => c.signed_off_at).length);

// --- Details (the sidebar) ---
const editingBoss = ref(false);
const savingBoss = ref(false);
async function saveBoss(ids: string[]) {
  const current = session.value;
  editingBoss.value = false;
  if (!current) return;
  const shop_boss = ids[0] ?? null;
  if (shop_boss === current.shop_boss) return;
  error.value = '';
  savingBoss.value = true;
  try {
    await updateSession(current.id, { shop_boss });
    if (session.value?.id === current.id) {
      session.value = { ...session.value, shop_boss };
      // The new shop boss takes over the checklists that are theirs.
      checklists.value = await fetchSessionChecklists(current.id);
    }
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    savingBoss.value = false;
  }
}
watch(() => route.params.id, () => (editingBoss.value = false));

// A ticket opened from here goes straight into the plan.
const creating = ref(false);
function onCreated(ticket: Ticket) {
  const last = Math.max(0, ...plan.value.map((p) => p.sort_order));
  return act(() => addToPlan(session.value!.id, [ticket.id], last));
}
</script>

<template>
  <div class="page session-page">
    <div class="layout">
      <div class="main">
        <RouterLink to="/sessions" class="back">← Sessions</RouterLink>
        <p v-if="error" class="error-text">{{ error }}</p>
        <p v-if="!loaded" class="empty">Loading…</p>
        <p v-else-if="!session" class="empty">That session doesn't exist (it may have been cancelled).</p>

        <template v-else>
          <header class="page-header">
            <h1>{{ session.title }}</h1>
            <nav class="neighbors" aria-label="Other sessions">
              <RouterLink v-if="neighbors.previous" :to="`/sessions/${neighbors.previous.id}`" class="button small">← Previous</RouterLink>
              <RouterLink v-if="neighbors.next" :to="`/sessions/${neighbors.next.id}`" class="button small">Next →</RouterLink>
            </nav>
            <p class="hint">{{ formatSessionTime(session.starts_at, session.ends_at) }}{{ past ? ' · finished' : '' }}</p>
          </header>
          <p v-if="session.notes" class="notes">{{ session.notes }}</p>
          <p v-if="notice" class="success-text">{{ notice }}</p>

          <section class="panel">
            <div class="panel-header">
              <h2>Plan</h2>
              <span class="muted">{{ doneCount }} of {{ planned.length }} done<template v-if="mineCount"> · {{ mineCount }} yours</template></span>
            </div>
            <div v-if="auth.isLead" class="plan-actions">
              <button class="button small" :disabled="busy" @click="openPicker">Add tickets</button>
              <button class="button small" :disabled="busy" @click="creating = true">New ticket</button>
              <button v-if="session.kind !== 'driver_practice'" class="button small" :disabled="busy" @click="pullFromPrevious">Pull in unfinished from the previous session</button>
            </div>

            <KanbanBoard v-if="planned.length" layout="stacked" :tickets="boardTickets" @update="onTicketUpdate">
              <template #card-tags="{ ticket }">
                <span v-if="carriedOver.has(ticket.id)" class="chip" title="Carried over from the previous session">Carried over</span>
              </template>
              <template v-if="auth.isLead" #card-actions="{ ticket, column }">
                <button class="card-button" :disabled="busy || column.indexOf(ticket) === 0" :aria-label="`Move #${ticket.number} up`" @click="moveWithin(ticket, column, -1)">↑</button>
                <button
                  class="card-button"
                  :disabled="busy || column.indexOf(ticket) === column.length - 1"
                  :aria-label="`Move #${ticket.number} down`"
                  @click="moveWithin(ticket, column, 1)"
                >
                  ↓
                </button>
                <button class="card-button" :disabled="busy" :aria-label="`Remove #${ticket.number} from the plan`" @click="remove(ticket)">×</button>
              </template>
            </KanbanBoard>
            <p v-else class="empty">
              Nothing planned yet.<template v-if="auth.isLead"> Add tickets to set the goals for this session.</template>
            </p>
          </section>

          <section v-if="checklists.length || comingChecklists.length || auth.isLead" class="panel">
            <div class="panel-header">
              <h2>Checklists</h2>
              <span v-if="checklists.length" class="muted">{{ signedOffCount }} of {{ checklists.length }} signed off</span>
            </div>
            <div v-if="auth.isLead" class="plan-actions">
              <button class="button small" :disabled="busy" @click="addingChecklist = true">Add checklist</button>
            </div>
            <ul v-if="checklists.length" class="ticket-list">
              <ChecklistRow v-for="checklist in checklists" :key="checklist.id" :checklist="checklist" />
            </ul>
            <p v-for="template in comingChecklists" :key="template.id" class="hint">
              <RouterLink :to="`/checklists/templates/${template.id}`">{{ template.name }}</RouterLink> is added by itself once this is the next shop session.
            </p>
            <p v-if="!checklists.length && !comingChecklists.length" class="empty">No checklists on this session. Add one of the team's checklists, with an owner who hands out its steps.</p>
          </section>
        </template>
      </div>

      <aside v-if="loaded && session" class="side panel" aria-label="Details">
        <dl class="details">
          <div>
            <dt>Shop boss</dt>
            <dd>
              <EditableField
                label="shop boss"
                :editable="auth.isLead"
                :open="editingBoss"
                @open="editingBoss = true"
                @close="editingBoss = false"
                @cancel="editingBoss = false"
              >
                {{ session.shop_boss ? directory.personName(session.shop_boss) : 'Nobody yet' }}<span v-if="savingBoss" class="muted"> · saving…</span>
                <template #editor>
                  <PeoplePicker single label="Shop boss" :model-value="session.shop_boss ? [session.shop_boss] : []" @update:model-value="saveBoss" />
                </template>
              </EditableField>
            </dd>
          </div>
          <div>
            <dt>Type</dt>
            <dd>
              <span class="kind-dot" :class="'kind-' + (session.kind ?? 'shop')" aria-hidden="true"></span>
              {{ sessionKindLabels[session.kind ?? 'shop'] }}
            </dd>
          </div>
          <div>
            <dt>When</dt>
            <dd>{{ formatSessionTime(session.starts_at, session.ends_at) }}{{ past ? ' · finished' : '' }}</dd>
          </div>
          <div>
            <dt>Plan</dt>
            <dd>{{ doneCount }} of {{ planned.length }} {{ planned.length === 1 ? 'ticket' : 'tickets' }} done</dd>
          </div>
          <div v-if="checklists.length">
            <dt>Checklists</dt>
            <dd>{{ signedOffCount }} of {{ checklists.length }} signed off</dd>
          </div>
        </dl>
      </aside>
    </div>

    <AppDialog :open="picking" title="Add tickets to the plan" @close="picking = false">
      <input v-model="search" class="control" type="search" placeholder="Search by title, person, or milestone" aria-label="Search tickets" />
      <ul class="picker">
        <li v-for="ticket in shownCandidates" :key="ticket.id">
          <label>
            <input type="checkbox" :checked="chosen.has(ticket.id)" @change="toggle(ticket.id)" />
            <span>
              <span><span class="muted">#{{ ticket.number }}</span> {{ ticket.title }}</span>
              <small class="muted">{{ [ticket.owner_id, ...ticket.assignee_ids].filter(Boolean).map((id) => directory.personName(id)).join(', ') || 'Unassigned' }}</small>
            </span>
          </label>
        </li>
        <li v-if="!shownCandidates.length" class="empty">No open tickets to add.</li>
      </ul>
      <template #actions>
        <button class="button" @click="picking = false">Cancel</button>
        <button class="button primary" :disabled="!chosen.size" @click="addChosen">Add {{ chosen.size || '' }}</button>
      </template>
    </AppDialog>

    <NewTicketDialog :open="creating" @close="creating = false" @created="onCreated" />
    <AddChecklistDialog v-if="session" :open="addingChecklist" :session-id="session.id" :kind="session.kind ?? 'shop'" @close="addingChecklist = false" @added="act(async () => {})" />
  </div>
</template>

<style scoped>
/* The session (its plan board needs the room) with its details on the
   right, as on the ticket page. */
.layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(240px, 300px);
  gap: 24px;
  align-items: start;
}

.main {
  grid-column: 1;
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
}

.side {
  grid-column: 2;
  margin-top: 40px;
}

@media (max-width: 720px) {
  .layout {
    grid-template-columns: minmax(0, 1fr);
  }

  .main,
  .side {
    grid-column: 1;
    max-width: none;
    margin-top: 0;
  }
}

.details {
  display: flex;
  flex-direction: column;
  gap: 14px;
  margin: 0;
}

.details dt {
  margin-bottom: 4px;
  font-size: 0.8rem;
  opacity: 0.7;
}

.details dd {
  margin: 0;
}

.kind-dot {
  display: inline-block;
  width: 10px;
  height: 10px;
  margin-right: 4px;
  border-radius: 50%;
  background: var(--session-color);
}

.kind-dot.kind-driver_practice {
  background: var(--driver-practice-color);
}

.neighbors {
  display: flex;
  gap: 6px;
}

.notes {
  margin: 0;
  white-space: pre-wrap;
}

.plan-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.card-button {
  width: 26px;
  height: 26px;
  padding: 0;
  border: 1px solid var(--accent-color);
  border-radius: 6px;
  background: transparent;
  color: var(--primary-text-color);
  font: inherit;
  line-height: 1;
  cursor: pointer;
}

.card-button:disabled {
  opacity: 0.3;
  cursor: default;
}

.ticket-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding: 0;
}

.picker {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 50vh;
  margin: 0;
  padding: 0;
  overflow-y: auto;
  list-style: none;
}

.picker label {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 6px 4px;
  border-radius: 6px;
  cursor: pointer;
}

.picker label:hover {
  background: rgba(128, 128, 128, 0.12);
}

.picker label > span {
  display: flex;
  flex-direction: column;
}
</style>
