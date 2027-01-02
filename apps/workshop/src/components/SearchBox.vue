<script lang="ts">
// Ids for the list and its options, unique per box on the page.
let count = 0;
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch, type CSSProperties } from 'vue';
import { searchOptions, type SearchOption } from '@/lib/search';

// Type to find one of some options, then Enter (or click) to pick it: a
// combobox, so the arrow keys move through the matches. Escape closes the
// list first (and only then reaches whatever's around it).
// Without `chosen` it's for adding things one after another: it empties after
// each pick, and stays open. With `chosen` (the name of what's picked now, or
// '') it's a dropdown: it shows that until it's opened, and closes on a pick.
// `autofocus` puts the cursor in the box (and opens the list) as soon as it
// appears, for a box shown by clicking something else.
const props = withDefaults(defineProps<{ options: SearchOption[]; label: string; placeholder?: string; chosen?: string; autofocus?: boolean }>(), {
  placeholder: 'Type to search…',
  chosen: undefined,
  autofocus: false
});
const emit = defineEmits<{ pick: [id: string] }>();

const query = ref('');
const open = ref(false);
const active = ref(0);
const id = `search-box-${++count}`;

const matches = computed(() => searchOptions(props.options, query.value));
const dropdown = computed(() => props.chosen !== undefined);
const text = computed(() => (dropdown.value && !open.value ? props.chosen : query.value));

// The list is fixed to the screen, next to the box, so it hangs over the
// edge of whatever it's in (a dialog, a panel) rather than making that scroll.
// It opens upward when there isn't room below.
const input = ref<HTMLInputElement | null>(null);
const listStyle = ref<CSSProperties>({});
const LIST_MAX = 240;
function place() {
  const box = input.value?.getBoundingClientRect();
  if (!box) return;
  const below = window.innerHeight - box.bottom - 8;
  const above = box.top - 8;
  const up = below < Math.min(LIST_MAX, 160) && above > below;
  listStyle.value = {
    left: `${box.left}px`,
    width: `${box.width}px`,
    maxHeight: `${Math.max(80, Math.min(LIST_MAX, up ? above : below))}px`,
    ...(up ? { bottom: `${window.innerHeight - box.top + 4}px` } : { top: `${box.bottom + 4}px` })
  };
}
// Keep it next to the box while anything scrolls or the window resizes.
function follow(on: boolean) {
  const method = on ? 'addEventListener' : 'removeEventListener';
  window[method]('scroll', place, true);
  window[method]('resize', place);
}
watch(open, (isOpen) => {
  follow(isOpen);
  if (isOpen) place();
});
onBeforeUnmount(() => follow(false));
// Keep the highlighted option in sight.
const list = ref<HTMLElement | null>(null);
watch([active, open], () => list.value?.children[active.value]?.scrollIntoView?.({ block: 'nearest' }), { flush: 'post' });
onMounted(() => {
  if (props.autofocus) input.value?.focus();
});

// Opened by going to the box: a dropdown starts from every option, with
// what's picked as the placeholder.
function start() {
  if (open.value) return;
  if (dropdown.value) query.value = '';
  show();
  // On what's picked, so Enter straight away changes nothing.
  if (dropdown.value) active.value = Math.max(0, matches.value.findIndex((o) => o.name === props.chosen));
}
function onInput(event: Event) {
  query.value = (event.target as HTMLInputElement).value;
  show();
}
// Close a dropdown but stay on it, ready to type over what's picked.
function shut() {
  open.value = false;
  if (dropdown.value) nextTick(() => input.value?.select());
}
function show() {
  open.value = true;
  active.value = 0;
  place();
}
function pick(option: SearchOption | undefined) {
  if (!option) return;
  emit('pick', option.id);
  query.value = '';
  active.value = 0;
  // The box may have moved (a picked name's chip goes in front of it).
  if (dropdown.value) shut();
  else nextTick(place);
}
function onKeydown(event: KeyboardEvent) {
  if (event.key === 'ArrowDown') {
    if (!open.value) start();
    else active.value = Math.min(matches.value.length - 1, active.value + 1);
  } else if (event.key === 'ArrowUp') {
    active.value = Math.max(0, active.value - 1);
  } else if (event.key === 'Enter') {
    if (open.value && matches.value.length) pick(matches.value[active.value]);
  } else if (event.key === 'Escape') {
    if (!open.value) return;
    shut();
    event.stopPropagation();
  } else {
    return;
  }
  event.preventDefault();
}
</script>

<template>
  <div class="search-box">
    <input
      ref="input"
      :value="text"
      type="text"
      class="control"
      role="combobox"
      autocomplete="off"
      :aria-label="label"
      :aria-expanded="open"
      :aria-controls="`${id}-list`"
      :aria-activedescendant="open && matches.length ? `${id}-${active}` : undefined"
      :placeholder="chosen || placeholder"
      @focus="start"
      @click="start"
      @input="onInput"
      @blur="open = false"
      @keydown="onKeydown"
    />
    <ul v-if="open" ref="list" :id="`${id}-list`" class="results" role="listbox" :aria-label="label" :style="listStyle">
      <li
        v-for="(option, i) in matches"
        :id="`${id}-${i}`"
        :key="option.id"
        role="option"
        :aria-selected="i === active"
        :class="{ active: i === active }"
        @mousedown.prevent="pick(option)"
        @mousemove="active = i"
      >
        {{ option.name }}
      </li>
      <li v-if="!matches.length" class="none" role="option" aria-disabled="true">Nothing matches “{{ query }}”</li>
    </ul>
  </div>
</template>

<style scoped>
.search-box {
  position: relative;
  flex: 1 1 160px;
  min-width: 0;
  max-width: 260px;
}

.search-box input {
  width: 100%;
  box-sizing: border-box;
}

.results {
  position: fixed;
  z-index: 1000;
  box-sizing: border-box;
  max-height: 240px;
  overflow-y: auto;
  margin: 0;
  padding: 4px;
  list-style: none;
  border-radius: 8px;
  border: 1px solid rgba(128, 128, 128, 0.35);
  background: var(--tile-background-color);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.3);
}

.results li {
  padding: 7px 10px;
  border-radius: 6px;
  cursor: pointer;
}

.results li.active {
  background: rgba(128, 128, 128, 0.2);
}

.results li.none {
  opacity: 0.7;
  cursor: default;
}
</style>
