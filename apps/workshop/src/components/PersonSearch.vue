<script setup lang="ts">
import { computed } from 'vue';
import SearchBox from './SearchBox.vue';
import { useDirectoryStore } from '@/stores/directory-store';

// Type to find someone with a Workshop role. `membersOnly` leaves out
// observers (for checklists, which they can't work on).
const props = withDefaults(defineProps<{ exclude?: string[]; placeholder?: string; label: string; membersOnly?: boolean; autofocus?: boolean }>(), {
  exclude: () => [],
  placeholder: 'Type a name…',
  membersOnly: false,
  autofocus: false
});
const emit = defineEmits<{ pick: [userId: string] }>();

const directory = useDirectoryStore();
const options = computed(() =>
  (props.membersOnly ? directory.members : directory.assignable).filter((p) => !props.exclude.includes(p.user_id)).map((p) => ({ id: p.user_id, name: p.name }))
);
</script>

<template>
  <SearchBox :options="options" :label="label" :placeholder="placeholder" :autofocus="autofocus" @pick="emit('pick', $event)" />
</template>
