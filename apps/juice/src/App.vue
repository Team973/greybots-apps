<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { RouterLink, RouterView } from 'vue-router'
import JuiceLogo from './components/JuiceLogo.vue'
import { live, startLive } from './lib/live'
import { flavor, flavors, mode, type Mode } from './lib/theme'

onMounted(startLive)

const snap = computed(() => live.snapshot)
const transport = computed(() => snap.value?.transport)
const iface = computed(() => snap.value?.interface)
const alerts = computed(() => snap.value?.alerts ?? [])
const critical = computed(() => alerts.value.filter((a) => a.level === 'critical').length)
const warnings = computed(() => alerts.value.filter((a) => a.level === 'warning').length)

const canTone = computed(() => {
  const t = transport.value
  if (!t) return ''
  if (t.state !== 'up' || iface.value?.can_state === 'BUS-OFF') return 'crit'
  if (iface.value && iface.value.problems.length) return 'warn'
  return 'ok'
})
const canText = computed(() => {
  const t = transport.value
  if (!t) return 'CAN —'
  if (t.state !== 'up') return `${t.channel} ${t.state}`
  const rate = iface.value?.bitrate ? ` · ${iface.value.bitrate / 1000} kbit/s` : ''
  return `${t.channel} up${rate} · ${Math.round(t.rx_rate)} frames/s`
})

const nav = [
  { to: '/', label: 'Dashboard' },
  { to: '/history', label: 'History' },
  { to: '/log', label: 'Log' },
  { to: '/commission', label: 'Commission' },
  { to: '/system', label: 'System' },
  { to: '/settings', label: 'Settings' }
]

const pickerOpen = ref(false)
const modes: { id: Mode; label: string }[] = [
  { id: 'auto', label: 'Auto' },
  { id: 'light', label: 'Light' },
  { id: 'dark', label: 'Dark' }
]
</script>

<template>
  <header class="top">
    <div class="bar">
      <RouterLink to="/" class="brand" aria-label="Juice home">
        <JuiceLogo />
        <span class="word">Juice</span>
      </RouterLink>
      <nav aria-label="Main">
        <RouterLink v-for="n in nav" :key="n.to" :to="n.to" class="nav-link" active-class="" exact-active-class="active">
          {{ n.label }}
        </RouterLink>
      </nav>
      <div class="flavor">
        <button class="ghost swatch-btn" :aria-expanded="pickerOpen" aria-label="Pick a flavor" @click="pickerOpen = !pickerOpen">
          <span class="swatch" :style="{ background: flavors.find((f) => f.id === flavor)?.swatch }" />
          <span class="flavor-name">{{ flavors.find((f) => f.id === flavor)?.name }}</span>
        </button>
        <div v-if="pickerOpen" class="picker panel" @click.stop>
          <h3>Flavor</h3>
          <div class="swatches">
            <button
              v-for="f in flavors"
              :key="f.id"
              class="ghost flavor-option"
              :class="{ active: f.id === flavor }"
              @click="flavor = f.id"
            >
              <span class="swatch" :style="{ background: f.swatch }" />{{ f.name }}
            </button>
          </div>
          <h3>Light or dark</h3>
          <div class="row">
            <button v-for="m in modes" :key="m.id" :class="{ primary: mode === m.id }" @click="mode = m.id">{{ m.label }}</button>
          </div>
        </div>
      </div>
    </div>
    <div class="strip">
      <span class="pill" :class="live.connected ? 'ok' : 'crit'">
        <span class="dot" />{{ live.connected ? 'Service connected' : 'Service unreachable' }}
      </span>
      <span class="pill" :class="canTone"><span class="dot" />{{ canText }}</span>
      <RouterLink v-if="critical" to="/" class="pill crit">{{ critical }} critical</RouterLink>
      <RouterLink v-if="warnings" to="/" class="pill warn">{{ warnings }} warning{{ warnings === 1 ? '' : 's' }}</RouterLink>
      <span v-if="snap?.simulated" class="pill juice">Simulated boards</span>
    </div>
  </header>
  <div v-if="pickerOpen" class="scrim" @click="pickerOpen = false" />
  <main>
    <RouterView />
  </main>
</template>

<style scoped>
.top {
  position: sticky;
  top: 0;
  z-index: 10;
  background: color-mix(in srgb, var(--bg) 88%, transparent);
  backdrop-filter: blur(10px);
  border-bottom: 1px solid var(--border);
}
.bar {
  max-width: 1400px;
  margin: 0 auto;
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 8px 16px;
}
.brand {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--text);
  text-decoration: none;
  flex: none;
}
.word {
  font-size: 1.35rem;
  font-weight: 800;
  letter-spacing: -0.02em;
}
nav {
  display: flex;
  gap: 2px;
  overflow-x: auto;
  flex: 1;
  scrollbar-width: none;
}
.nav-link {
  padding: 6px 12px;
  border-radius: 999px;
  color: var(--text-muted);
  text-decoration: none;
  font-weight: 600;
  white-space: nowrap;
}
.nav-link:hover {
  color: var(--text);
}
.nav-link.active {
  background: var(--juice);
  color: var(--on-juice);
}
.flavor {
  position: relative;
  flex: none;
}
.swatch {
  width: 16px;
  height: 16px;
  border-radius: 50%;
  display: inline-block;
  box-shadow: inset 0 0 0 2px rgb(255 255 255 / 35%);
}
.picker {
  position: absolute;
  right: 0;
  top: calc(100% + 8px);
  width: 240px;
  z-index: 20;
  display: grid;
  gap: 10px;
}
.swatches {
  display: grid;
  gap: 2px;
}
.flavor-option {
  justify-content: flex-start;
  border-color: transparent;
}
.flavor-option.active {
  border-color: var(--juice);
}
.scrim {
  position: fixed;
  inset: 0;
  z-index: 5;
}
.strip {
  max-width: 1400px;
  margin: 0 auto;
  display: flex;
  gap: 8px;
  padding: 0 16px 8px;
  flex-wrap: wrap;
}
.strip a.pill {
  text-decoration: none;
}
@media (max-width: 720px) {
  .bar {
    flex-wrap: wrap;
    gap: 8px;
  }
  nav {
    order: 3;
    flex-basis: 100%;
  }
  .flavor {
    margin-left: auto;
  }
  .flavor-name {
    display: none;
  }
}
</style>
