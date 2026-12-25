import { shallowRef } from 'vue';
import type { Snapshot } from '@shared/share';

// The active Signals component owns the current span, pin and filters.
export const captureChart = shallowRef<() => Snapshot>();
export const shareRequest = shallowRef<Snapshot>();
export const openRequest = shallowRef<string | null>(null);
