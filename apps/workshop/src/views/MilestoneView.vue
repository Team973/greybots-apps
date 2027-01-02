<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import AppDialog from '@greybots/common/components/AppDialog.vue';
import BurnupChart from '@/components/BurnupChart.vue';
import ForecastSettingsFields from '@/components/ForecastSettingsFields.vue';
import NewTicketDialog from '@/components/NewTicketDialog.vue';
import KanbanBoard from '@/components/KanbanBoard.vue';
import SearchBox from '@/components/SearchBox.vue';
import { errorMessage } from '@/lib/db';
import { formatDate } from '@/lib/dates';
import { burnup, draftColumns, forecastDraft, forecastDraftProblem, milestoneProgress, type ForecastDraft } from '@/lib/milestones';
import { fetchForecastSessions, type Session } from '@/lib/sessions';
import { boardOrder, fetchTickets, moveTickets, type Ticket } from '@/lib/tickets';
import { useAuthStore } from '@/stores/auth-store';
import { useDirectoryStore } from '@/stores/directory-store';

// One milestone: its progress and burnup, and its tickets as a Kanban board
// (as on the Board page: members move cards between stages). Leads and
// admins edit it, close it, pick which burnup forecasts everyone sees, and
// move open tickets to other milestones (tick some, then pick where they go).
const auth = useAuthStore();
const directory = useDirectoryStore();
const route = useRoute();
const router = useRouter();

const tickets = ref<Ticket[]>([]);
const sessions = ref<Session[]>([]);
const loaded = ref(false);
const error = ref('');
const busy = ref(false);

const milestone = computed(() => directory.milestone(route.params.id as string));

async function load() {
  error.value = '';
  try {
    [tickets.value, sessions.value] = await Promise.all([fetchTickets({ status: 'all', milestoneId: route.params.id as string }), fetchForecastSessions()]);
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    loaded.value = true;
  }
}
watch(() => route.params.id, load, { immediate: true });

const progress = computed(() => milestoneProgress(tickets.value));
const chart = computed(() => (milestone.value ? burnup(tickets.value, milestone.value, sessions.value) : null));
const open = computed(() => tickets.value.filter((t) => t.status !== 'closed'));

// A card moved on the board (its stage changed). Progress and the burnup
// follow, since they're worked out from the tickets.
function replace(ticket: Ticket) {
  tickets.value = tickets.value.map((t) => (t.id === ticket.id ? ticket : t));
  if (ticket.status === 'closed' && selected.value.has(ticket.id)) toggle(ticket.id);
}

// --- Moving tickets ---
const selected = ref<Set<string>>(new Set());
const destination = ref<string>('');
function toggle(id: string) {
  const next = new Set(selected.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  selected.value = next;
}
const allSelected = computed(() => open.value.length > 0 && open.value.every((t) => selected.value.has(t.id)));
function toggleAll() {
  selected.value = allSelected.value ? new Set() : new Set(open.value.map((t) => t.id));
}
const destinations = computed(() => [...directory.openMilestones.filter((m) => m.id !== milestone.value?.id), { id: 'none', name: 'No milestone' }]);
const destinationName = computed(() => destinations.value.find((d) => d.id === destination.value)?.name ?? '');
async function moveSelected() {
  if (!selected.value.size || !destination.value) return;
  error.value = '';
  busy.value = true;
  try {
    await moveTickets([...selected.value], destination.value === 'none' ? null : destination.value);
    selected.value = new Set();
    destination.value = '';
    await load();
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    busy.value = false;
  }
}

// --- Editing ---
const editing = ref(false);
const draft = ref({ name: '', description: '', target_date: '' });
const confirmingDelete = ref(false);
const dialogError = ref('');
function startEdit() {
  if (!milestone.value) return;
  draft.value = { name: milestone.value.name, description: milestone.value.description, target_date: milestone.value.target_date ?? '' };
  confirmingDelete.value = false;
  dialogError.value = '';
  editing.value = true;
}
async function run(action: () => Promise<unknown>) {
  dialogError.value = '';
  busy.value = true;
  try {
    await action();
    editing.value = false;
  } catch (e) {
    dialogError.value = errorMessage(e);
  } finally {
    busy.value = false;
  }
}
const saveEdit = () =>
  run(() => directory.saveMilestone({ ...milestone.value!, name: draft.value.name, description: draft.value.description, target_date: draft.value.target_date || null }));
const setClosed = (value: boolean) => run(() => directory.saveMilestone({ ...milestone.value!, closed_at: value ? new Date().toISOString() : null }));
// Its tickets stay, with no milestone.
const remove = () =>
  run(async () => {
    await directory.deleteMilestone(milestone.value!.id);
    router.replace('/milestones');
  });

// --- Forecast settings (leads and admins) ---
const configuring = ref(false);
const forecasts = ref<ForecastDraft>(forecastDraft({}));
function startForecasts() {
  if (!milestone.value) return;
  forecasts.value = forecastDraft(milestone.value);
  dialogError.value = '';
  configuring.value = true;
}
const forecastProblem = computed(() => forecastDraftProblem(forecasts.value));
const saveForecasts = () =>
  run(async () => {
    await directory.saveMilestone({ ...milestone.value!, ...draftColumns(forecasts.value) });
    configuring.value = false;
  });

const creating = ref(false);
</script>

<template>
  <div class="page">
    <RouterLink to="/milestones" class="back">← Milestones</RouterLink>
    <p v-if="error" class="error-text">{{ error }}</p>
    <p v-if="!milestone" class="empty">That milestone doesn't exist.</p>

    <template v-else>
      <header class="page-header">
        <h1>{{ milestone.name }}</h1>
        <div class="header-actions">
          <button v-if="auth.isMember && !milestone.closed_at" class="button" @click="creating = true">New ticket</button>
          <button v-if="auth.isLead" class="button" @click="startEdit">Edit</button>
        </div>
        <p class="hint">
          <template v-if="milestone.closed_at">Closed {{ formatDate(milestone.closed_at) }} · </template>
          <template v-if="milestone.target_date">Target {{ formatDate(milestone.target_date) }} · </template>
          {{ progress.done }} of {{ progress.scope }} done
        </p>
      </header>
      <p v-if="milestone.description" class="description">{{ milestone.description }}</p>

      <section v-if="chart && loaded" class="panel">
        <BurnupChart :data="chart" :target-date="milestone.target_date" />
        <div v-if="auth.isLead" class="chart-actions">
          <button class="button small" @click="startForecasts">Forecasts…</button>
        </div>
      </section>

      <section class="panel">
        <div class="panel-header">
          <h2>Tickets ({{ tickets.length }})</h2>
          <label v-if="auth.isLead && open.length" class="select-all"><input type="checkbox" :checked="allSelected" @change="toggleAll" /> Select all open</label>
        </div>
        <div v-if="auth.isLead && selected.size" class="move-bar">
          <span>{{ selected.size }} selected. Move to</span>
          <SearchBox label="Move to milestone" placeholder="Pick a milestone" :options="destinations" :chosen="destinationName" @pick="destination = $event" />
          <button class="button small primary" :disabled="busy || !destination" @click="moveSelected">Move</button>
        </div>
        <p v-if="!loaded" class="empty">Loading…</p>
        <KanbanBoard v-else-if="tickets.length" :tickets="tickets" :order="boardOrder" @update="replace">
          <!-- Leads tick open tickets to move them to another milestone. -->
          <template v-if="auth.isLead" #card-select="{ ticket }">
            <input
              v-if="ticket.status !== 'closed'"
              class="pick"
              type="checkbox"
              :checked="selected.has(ticket.id)"
              :title="`Select #${ticket.number} to move it to another milestone`"
              :aria-label="`Select #${ticket.number}`"
              @change="toggle(ticket.id)"
            />
          </template>
        </KanbanBoard>
        <p v-else class="empty">No tickets in this milestone yet.</p>
      </section>
    </template>

    <AppDialog :open="editing" title="Edit milestone" @close="editing = false">
      <form id="milestone-edit-form" class="form-grid" @submit.prevent="saveEdit">
        <label class="field full">
          <span>Name</span>
          <input v-model="draft.name" type="text" maxlength="100" required />
        </label>
        <label class="field full">
          <span>Description</span>
          <textarea v-model="draft.description" rows="3"></textarea>
        </label>
        <label class="field">
          <span>Target date</span>
          <input v-model="draft.target_date" type="date" />
        </label>
      </form>
      <p v-if="dialogError" class="error-text">{{ dialogError }}</p>
      <template #actions>
        <button v-if="!confirmingDelete" class="button danger" :disabled="busy" @click="confirmingDelete = true">Delete…</button>
        <button v-else class="button danger" :disabled="busy" @click="remove">Confirm: delete (tickets stay)</button>
        <button v-if="milestone && !milestone.closed_at" class="button" :disabled="busy" @click="setClosed(true)">Close milestone</button>
        <button v-else-if="milestone" class="button" :disabled="busy" @click="setClosed(false)">Reopen milestone</button>
        <span class="actions-spacer"></span>
        <button class="button" @click="editing = false">Cancel</button>
        <button type="submit" form="milestone-edit-form" class="button primary" :disabled="busy || !draft.name.trim()">Save</button>
      </template>
    </AppDialog>

    <AppDialog :open="configuring" title="Burnup forecasts" @close="configuring = false">
      <form id="milestone-forecast-form" class="forecast-form" @submit.prevent="saveForecasts">
        <p class="hint">Everyone sees the forecasts you turn on here.</p>
        <ForecastSettingsFields v-model="forecasts" />
      </form>
      <p v-if="dialogError" class="error-text">{{ dialogError }}</p>
      <template #actions>
        <span class="actions-spacer"></span>
        <button class="button" @click="configuring = false">Cancel</button>
        <button type="submit" form="milestone-forecast-form" class="button primary" :disabled="busy || !!forecastProblem">Save</button>
      </template>
    </AppDialog>

    <NewTicketDialog v-if="milestone" :open="creating" :preset="{ milestone_id: milestone.id }" @close="creating = false" @created="load" />
  </div>
</template>

<style scoped>
.chart-actions {
  display: flex;
  justify-content: flex-end;
}

.forecast-form {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.header-actions {
  display: flex;
  gap: 8px;
}

.description {
  margin: 0;
  white-space: pre-wrap;
}

.select-all {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 0.9rem;
}

.move-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  background: rgba(128, 128, 128, 0.12);
}

.pick {
  width: 18px;
  height: 18px;
  margin: 0;
  cursor: pointer;
}
</style>
