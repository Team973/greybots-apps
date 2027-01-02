<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { fetchTemplate, saveTemplate, setTemplateArchived, type ChecklistTemplate } from '@/lib/checklists';
import { moveRow, newRow, toRows, toSteps, type EditorRow } from '@/lib/checklistSections';
import { formatDate } from '@/lib/dates';
import { errorMessage } from '@/lib/db';
import { useAuthStore } from '@/stores/auth-store';
import { useDirectoryStore } from '@/stores/directory-store';

// One checklist template: its name, what it's for, and its steps, which can be
// under sections and groups within them. Members and above write and edit
// them; everyone else reads them. Leads also choose whether it goes on every
// shop session by itself. Saving changes the
// template only: checklists already added to sessions keep the steps they
// were added with.
const auth = useAuthStore();
const directory = useDirectoryStore();
const route = useRoute();
const router = useRouter();

const isNew = computed(() => route.name === 'checklist-template-new');
const template = ref<ChecklistTemplate | null>(null);
const name = ref('');
const description = ref('');
const everyShopSession = ref(false);
// The steps, with a row for each heading.
const rows = ref<EditorRow[]>([]);
const loaded = ref(false);
const missing = ref(false);
const error = ref('');
const notice = ref('');
const busy = ref(false);
const dirty = ref(false);

async function load() {
  error.value = '';
  notice.value = '';
  loaded.value = false;
  missing.value = false;
  try {
    if (isNew.value) {
      template.value = null;
      name.value = '';
      description.value = '';
      everyShopSession.value = false;
      rows.value = [newRow('step')];
    } else {
      const found = await fetchTemplate(route.params.id as string);
      if (!found) {
        missing.value = true;
        return;
      }
      template.value = found.template;
      name.value = found.template.name;
      description.value = found.template.description;
      everyShopSession.value = !!found.template.every_shop_session;
      rows.value = toRows(found.steps);
    }
    // After the watcher below has seen the loaded values.
    await nextTick();
    dirty.value = false;
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    loaded.value = true;
  }
}
// Only while on this page (not as it's left for another).
watch(
  () => route.fullPath,
  () => {
    if (route.name === 'checklist-template' || route.name === 'checklist-template-new') load();
  },
  { immediate: true }
);
watch([name, description, everyShopSession, rows], () => (dirty.value = true), { deep: true });

const editable = computed(() => auth.isMember);

// Each step's number, counting past the headings.
const numbers = computed(() => {
  let n = 0;
  return rows.value.map((row) => (row.kind === 'step' ? ++n : 0));
});
// What each row is called, for its buttons and screen readers.
const rowLabel = (row: EditorRow, index: number) =>
  row.kind === 'step' ? `Step ${numbers.value[index]}` : `${row.kind === 'section' ? 'Section' : 'Group'} ${row.title}`.trim();
const placeholders: Record<EditorRow['kind'], string> = { section: 'Section name', subsection: 'Group name', step: 'What to do' };

// Focus the new row's title, so steps can be typed one after another.
const list = ref<HTMLElement | null>(null);
async function addRow(kind: EditorRow['kind'], at = rows.value.length) {
  rows.value.splice(at, 0, newRow(kind));
  await nextTick();
  list.value?.querySelectorAll<HTMLInputElement>('input.step-title')[at]?.focus();
}
// Removing a heading leaves its steps, under the heading above.
function removeRow(index: number) {
  rows.value.splice(index, 1);
}
function move(index: number, by: -1 | 1) {
  rows.value = moveRow(rows.value, index, by) ?? rows.value;
}
// Enter in a title starts a step below it.
function onTitleEnter(index: number) {
  addRow('step', index + 1);
}

async function save() {
  error.value = '';
  notice.value = '';
  busy.value = true;
  try {
    const id = await saveTemplate(template.value?.id ?? null, name.value, description.value, toSteps(rows.value), auth.isLead ? everyShopSession.value : null);
    if (isNew.value) {
      await router.replace(`/checklists/templates/${id}`);
    } else {
      await load();
    }
    notice.value = 'Saved. Checklists already on sessions keep the steps they were added with.';
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    busy.value = false;
  }
}

async function toggleArchived() {
  if (!template.value) return;
  error.value = '';
  busy.value = true;
  try {
    await setTemplateArchived(template.value.id, !template.value.archived);
    await load();
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="page">
    <RouterLink to="/checklists" class="back">← Checklists</RouterLink>
    <p v-if="error" class="error-text">{{ error }}</p>
    <p v-if="!loaded" class="empty">Loading…</p>
    <p v-else-if="missing" class="empty">That checklist doesn't exist.</p>

    <template v-else>
      <header class="page-header">
        <h1>{{ isNew ? 'New checklist' : template?.name }}</h1>
        <span v-if="template?.archived" class="chip">Archived</span>
        <p v-if="template" class="hint">
          Last changed {{ formatDate(template.updated_at) }}<template v-if="template.updated_by"> by {{ directory.personName(template.updated_by) }}</template>
        </p>
      </header>
      <p v-if="notice" class="success-text">{{ notice }}</p>

      <form class="panel" @submit.prevent="save">
        <label class="field">
          <span>Name</span>
          <input v-model="name" type="text" maxlength="120" placeholder="Pre-match check, End-of-night teardown…" :disabled="!editable" required />
        </label>
        <label class="field">
          <span>What it's for</span>
          <textarea v-model="description" rows="2" placeholder="When to use it, anything to know first" :disabled="!editable"></textarea>
        </label>

        <label v-if="auth.isLead || everyShopSession" class="every-session">
          <input v-model="everyShopSession" type="checkbox" :disabled="!auth.isLead" />
          <span>
            Add to every shop session
            <span class="muted">Goes on each one by itself as it becomes the next session, owned by the shop boss. Not on driver practice.</span>
          </span>
        </label>

        <h2>Steps</h2>
        <p class="hint">Steps can be done in any order.<template v-if="editable"> Sections, and groups within them, are headings for the steps below them, and move with their steps.</template></p>
        <ol ref="list" class="steps">
          <li v-for="(row, index) in rows" :key="index" :class="row.kind">
            <span v-if="row.kind === 'step'" class="number">{{ numbers[index] }}</span>
            <div class="step-fields">
              <input
                v-model="row.title"
                class="control step-title"
                type="text"
                maxlength="200"
                :placeholder="placeholders[row.kind]"
                :aria-label="row.kind === 'step' ? rowLabel(row, index) : placeholders[row.kind]"
                :disabled="!editable"
                @keydown.enter.prevent="onTitleEnter(index)"
              />
              <textarea
                v-if="row.kind === 'step' && (editable || row.details)"
                v-model="row.details"
                class="control details"
                rows="1"
                placeholder="Details (optional)"
                :aria-label="`${rowLabel(row, index)} details`"
                :disabled="!editable"
              ></textarea>
            </div>
            <div v-if="editable" class="step-actions">
              <button type="button" class="icon-small" :disabled="!moveRow(rows, index, -1)" :aria-label="`Move ${rowLabel(row, index)} up`" @click="move(index, -1)">↑</button>
              <button type="button" class="icon-small" :disabled="!moveRow(rows, index, 1)" :aria-label="`Move ${rowLabel(row, index)} down`" @click="move(index, 1)">↓</button>
              <button type="button" class="icon-small" :disabled="rows.length === 1" :aria-label="`Remove ${rowLabel(row, index)}`" @click="removeRow(index)">×</button>
            </div>
          </li>
        </ol>

        <div v-if="editable" class="form-actions">
          <button type="button" class="button small" @click="addRow('step')">Add a step</button>
          <button type="button" class="button small" @click="addRow('subsection')">Add a group</button>
          <button type="button" class="button small" @click="addRow('section')">Add a section</button>
          <span class="actions-spacer"></span>
          <button v-if="template" type="button" class="button" :disabled="busy" @click="toggleArchived">{{ template.archived ? 'Restore' : 'Archive' }}</button>
          <button type="submit" class="button primary" :disabled="busy || (!dirty && !isNew)">{{ isNew ? 'Create' : 'Save' }}</button>
        </div>
      </form>
    </template>
  </div>
</template>

<style scoped>
.panel h2 {
  margin-top: 6px;
}

.steps {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.steps li {
  display: flex;
  align-items: flex-start;
  gap: 8px;
}

.steps .section {
  margin-top: 12px;
}

.section .step-title {
  font-size: 1.1rem;
  font-weight: 700;
}

.subsection {
  padding-left: 32px;
}

.subsection .step-title {
  font-weight: 600;
}

.every-session {
  display: flex;
  align-items: flex-start;
  gap: 8px;
}

.every-session .muted {
  display: block;
  font-size: 0.85rem;
}

.number {
  flex: none;
  width: 24px;
  padding-top: 8px;
  text-align: right;
  opacity: 0.6;
}

.step-fields {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex: 1;
  min-width: 0;
}

.details {
  font-size: 0.85rem;
  resize: vertical;
}

.step-actions {
  display: flex;
  gap: 4px;
  padding-top: 2px;
}

.icon-small {
  flex: none;
  width: 30px;
  height: 30px;
  border: 1px solid var(--accent-color);
  border-radius: 6px;
  background: transparent;
  color: var(--primary-text-color);
  font: inherit;
  cursor: pointer;
}

.icon-small:disabled {
  opacity: 0.3;
  cursor: default;
}

.form-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
}
</style>
