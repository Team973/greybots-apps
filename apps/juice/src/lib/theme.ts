// Flavors (the juice themes) and light/dark. Both are per-viewer choices,
// remembered in this browser only.

import { ref, watch } from 'vue'

export interface Flavor {
  id: string
  name: string
  swatch: string // the swatch in the picker
}

export const flavors: Flavor[] = [
  { id: 'orange', name: 'Orange', swatch: '#f28c18' },
  { id: 'grape', name: 'Grape', swatch: '#8e4fd6' },
  { id: 'lime', name: 'Lime', swatch: '#5fb82e' },
  { id: 'punch', name: 'Fruit punch', swatch: '#e8414f' },
  { id: 'blueraz', name: 'Blue raspberry', swatch: '#1f8fe0' }
]

export type Mode = 'auto' | 'light' | 'dark'

function read(key: string, fallback: string) {
  try {
    return localStorage.getItem(key) ?? fallback
  } catch {
    return fallback
  }
}

function write(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
  } catch {
    // private window or storage blocked: the choice just isn't remembered
  }
}

export const flavor = ref(read('juice.flavor', 'orange'))
export const mode = ref<Mode>(read('juice.mode', 'auto') as Mode)

function apply() {
  const root = document.documentElement
  root.dataset.flavor = flavors.some((f) => f.id === flavor.value) ? flavor.value : 'orange'
  if (mode.value === 'auto') delete root.dataset.theme
  else root.dataset.theme = mode.value
  const meta = document.querySelector('meta[name="theme-color"]')
  meta?.setAttribute('content', flavors.find((f) => f.id === flavor.value)?.swatch ?? '#f28c18')
}

export function initTheme() {
  apply()
  watch([flavor, mode], () => {
    write('juice.flavor', flavor.value)
    write('juice.mode', mode.value)
    apply()
  })
}

// Read a CSS custom property, for charts.
export function cssVar(name: string) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim()
}
