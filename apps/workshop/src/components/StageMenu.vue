<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch, type CSSProperties } from 'vue';
import type { StageChoice, TicketStatus } from '@/lib/tickets';

// The ticket's stage as a pill in its colour. With choices, clicking it opens
// a menu of only the stages it can move to; clicking anywhere else (or Escape)
// closes it without changing anything. Without choices it's just the pill.
// `compact` is a small "Move" button instead (on the board, where the column
// already says the stage).
const props = withDefaults(defineProps<{ status: TicketStatus; label: string; choices: StageChoice[]; compact?: boolean }>(), { compact: false });
const emit = defineEmits<{ pick: [to: TicketStatus] }>();

const open = ref(false);
const root = ref<HTMLElement | null>(null);
const button = ref<HTMLButtonElement | null>(null);
const items = ref<HTMLButtonElement[]>([]);
const menu = ref<HTMLElement | null>(null);

// The menu is a popover: drawn over the whole page, so the cards below it
// don't cover it and the board it's in doesn't cut it off. It sits under the
// button, lined up with its right edge, or above if there isn't room below.
const menuStyle = ref<CSSProperties>({});
function place() {
  const box = button.value?.getBoundingClientRect();
  const size = menu.value?.getBoundingClientRect();
  if (!box || !size) return;
  const up = box.bottom + 6 + size.height > window.innerHeight && box.top - 6 - size.height > 0;
  menuStyle.value = {
    left: `${Math.max(8, box.right - size.width)}px`,
    top: `${up ? box.top - 6 - size.height : box.bottom + 6}px`
  };
}
// Keep it next to the button while anything scrolls or the window resizes.
function follow(on: boolean) {
  const method = on ? 'addEventListener' : 'removeEventListener';
  window[method]('scroll', place, true);
  window[method]('resize', place);
}

function onPointerDown(event: PointerEvent) {
  if (root.value && !root.value.contains(event.target as Node)) open.value = false;
}
watch(open, async (isOpen) => {
  if (isOpen) {
    document.addEventListener('pointerdown', onPointerDown, true);
    follow(true);
    await nextTick();
    menu.value?.showPopover?.();
    place();
    items.value[0]?.focus({ preventScroll: true });
  } else {
    follow(false);
    document.removeEventListener('pointerdown', onPointerDown, true);
  }
});
onBeforeUnmount(() => {
  follow(false);
  document.removeEventListener('pointerdown', onPointerDown, true);
});

function close(refocus = true) {
  open.value = false;
  if (refocus) button.value?.focus();
}
function pick(to: TicketStatus) {
  close(false);
  emit('pick', to);
}
function onKeydown(event: KeyboardEvent) {
  if (!open.value) return;
  const i = items.value.indexOf(document.activeElement as HTMLButtonElement);
  if (event.key === 'Escape') close();
  else if (event.key === 'ArrowDown') items.value[(i + 1) % items.value.length]?.focus();
  else if (event.key === 'ArrowUp') items.value[(i - 1 + items.value.length) % items.value.length]?.focus();
  else if (event.key === 'Tab') close(false);
  else return;
  if (event.key !== 'Tab') event.preventDefault();
}
</script>

<template>
  <div ref="root" class="stage-menu" :class="[`stage-${props.status}`, { compact }]" @keydown="onKeydown">
    <button
      v-if="choices.length"
      ref="button"
      type="button"
      class="pill"
      aria-haspopup="menu"
      :aria-expanded="open"
      :aria-label="compact ? `Move from ${label}` : `Stage: ${label}. Change stage`"
      @click="open = !open"
    >
      {{ compact ? 'Move' : label }}<span class="caret" aria-hidden="true">▾</span>
    </button>
    <span v-else-if="!compact" class="pill static">{{ label }}</span>

    <div v-if="open" ref="menu" popover="manual" class="menu" :style="menuStyle" role="menu" :aria-label="`Move from ${label} to`">
      <button
        v-for="choice in choices"
        :key="choice.to"
        ref="items"
        type="button"
        role="menuitem"
        class="item"
        :class="`to-${choice.to}`"
        @click="pick(choice.to)"
      >
        <span class="swatch" aria-hidden="true"></span>{{ choice.label }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.stage-menu {
  --stage: var(--stage-open);
  position: relative;
  display: inline-flex;
}

.stage-menu.stage-in_progress {
  --stage: var(--stage-in_progress);
}

.stage-menu.stage-overdue {
  --stage: var(--stage-overdue);
}

.stage-menu.stage-closed {
  --stage: var(--stage-closed);
}

.pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 8px 14px;
  border-radius: 999px;
  border: 2px solid var(--stage);
  background: color-mix(in srgb, var(--stage) 16%, transparent);
  color: var(--primary-text-color);
  font: inherit;
  font-weight: 600;
  cursor: pointer;
}

.compact .pill {
  gap: 4px;
  padding: 2px 10px;
  border-width: 1px;
  font-size: 0.8rem;
  font-weight: 500;
}

.pill.static {
  cursor: default;
}

.pill:focus-visible {
  outline: 2px solid var(--stage);
  outline-offset: 2px;
}

.caret {
  color: var(--stage);
}

.menu {
  position: fixed;
  inset: auto;
  z-index: 1000;
  margin: 0;
  display: flex;
  flex-direction: column;
  min-width: 220px;
  padding: 6px;
  border-radius: 10px;
  border: 1px solid rgba(128, 128, 128, 0.35);
  background: var(--tile-background-color);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.3);
}

.item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--primary-text-color);
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.item:hover,
.item:focus-visible {
  background: rgba(128, 128, 128, 0.16);
  outline: none;
}

.swatch {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: var(--stage-open);
}

.to-in_progress .swatch {
  background: var(--stage-in_progress);
}

.to-overdue .swatch {
  background: var(--stage-overdue);
}

.to-closed .swatch {
  background: var(--stage-closed);
}
</style>
