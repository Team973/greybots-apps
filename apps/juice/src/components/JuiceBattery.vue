<script setup lang="ts">
// A battery that's also a juice box: terminal posts on top, a straw between
// them, juice inside. The level shows current as a share of the charging
// limit, not state of charge (Juice doesn't know that). Bubbles rise while
// charging and sink while discharging; a stale reading goes flat (grey and
// still); charging over the limit foams over the top.
import { computed } from 'vue'

const props = withDefaults(
  defineProps<{
    level: number // 0..1 of the limit; more than 1 foams over
    mode: 'charging' | 'discharging' | 'idle' | 'empty' | 'stale' | 'fault'
    size?: number
  }>(),
  { size: 64 }
)

const uid = `battery-${Math.random().toString(36).slice(2, 10)}`

// The inside of the case, in viewBox units.
const TOP = 19
const BOTTOM = 83
const over = computed(() => props.level > 1.02 && props.mode === 'charging')
const fill = computed(() => {
  if (props.mode === 'empty') return 0
  const l = Math.max(0, Math.min(1, props.level))
  // Always show a little juice when there is any reading at all.
  return 0.08 + l * 0.86
})
const liquidY = computed(() => BOTTOM - fill.value * (BOTTOM - TOP))
// Bubble speed follows the current.
const bubbleDur = computed(() => `${(3.2 - Math.min(1, props.level) * 2).toFixed(2)}s`)
const animated = computed(() => props.mode === 'charging' || props.mode === 'discharging')
const bubbles = [
  { x: 16, r: 1.8, delay: 0 },
  { x: 27, r: 1.3, delay: 0.7 },
  { x: 41, r: 2.1, delay: 1.3 },
  { x: 21, r: 1.1, delay: 1.9 },
  { x: 35, r: 1.5, delay: 2.4 }
]
</script>

<template>
  <svg
    class="battery"
    :class="[`mode-${mode}`, { over }]"
    :width="size"
    :height="size * 1.5"
    viewBox="0 0 60 90"
    aria-hidden="true"
  >
    <defs>
      <clipPath :id="`${uid}-in`">
        <rect x="8" y="19" width="44" height="64" rx="4.5" />
      </clipPath>
      <linearGradient :id="`${uid}-liq`" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" class="liq-top" />
        <stop offset="1" class="liq-bottom" />
      </linearGradient>
    </defs>

    <!-- terminal posts: + (red) and − -->
    <rect class="post pos" x="11" y="9" width="10" height="8" rx="2" />
    <rect class="post neg" x="39" y="9" width="10" height="8" rx="2" />
    <path class="mark" d="M16 4.2 V8.6 M13.8 6.4 H18.2 M41.8 6.4 H46.2" stroke-width="1.4" stroke-linecap="round" />

    <!-- the straw, behind the juice -->
    <path class="straw" d="M28 50 L31.5 6 L38 2.5" fill="none" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" />

    <!-- the case -->
    <rect class="case-fill" x="5" y="16" width="50" height="70" rx="7" />

    <g :clip-path="`url(#${uid}-in)`">
      <g v-if="mode !== 'empty'">
        <g class="wave" :class="{ moving: animated }">
          <path
            :d="`M-40 ${liquidY} q7.5 -3 15 0 t15 0 t15 0 t15 0 t15 0 t15 0 t15 0 t15 0 t15 0 L100 90 L-40 90 Z`"
            :fill="`url(#${uid}-liq)`"
          />
        </g>
        <template v-if="animated">
          <circle
            v-for="(b, i) in bubbles"
            :key="i"
            class="bubble"
            :class="mode === 'discharging' ? 'sink' : 'rise'"
            :cx="b.x"
            :r="b.r"
            :style="{
              '--from': `${BOTTOM - 2}px`,
              '--to': `${liquidY + 3}px`,
              animationDuration: bubbleDur,
              animationDelay: `${b.delay * (parseFloat(bubbleDur) / 3)}s`
            }"
          />
        </template>
      </g>
      <!-- the straw again, faint, where it's under the juice -->
      <path class="straw under" d="M28 50 L31.5 6" fill="none" stroke-width="3" stroke-linecap="round" />
    </g>

    <!-- bolt on the label -->
    <path class="bolt" d="M33.5 37 L23.5 55 H30 L26.5 70 L37.5 50 H31 Z" />

    <!-- foam over the top when charging over the limit -->
    <g v-if="over" class="spill">
      <circle cx="8" cy="17" r="4" />
      <circle cx="16" cy="15" r="5" />
      <circle cx="25" cy="14" r="5" />
      <circle cx="35" cy="14" r="5.5" />
      <circle cx="45" cy="15" r="5" />
      <circle cx="52" cy="17" r="4" />
      <path class="drip" d="M54.5 19 q2.2 6 0 10 q-2.2 -4 0 -10 Z" />
    </g>

    <rect class="case" x="5" y="16" width="50" height="70" rx="7" fill="none" stroke-width="2.5" />
    <path class="shine" d="M11.5 24 V68" stroke-width="2.5" stroke-linecap="round" />
    <path v-if="mode === 'fault'" class="crack" d="M50 26 L44 37 L49 43 L42 56" fill="none" stroke-width="1.6" stroke-linejoin="round" />
  </svg>
</template>

<style scoped>
.battery {
  display: block;
  flex: none;
  overflow: visible;
}
.case {
  stroke: var(--glass);
}
.case-fill {
  fill: color-mix(in srgb, var(--juice) 6%, transparent);
}
.mode-empty .case {
  stroke-dasharray: 4 4;
}
.over .case {
  stroke: var(--crit);
}
.post.pos {
  fill: #d8453a;
}
.post.neg {
  fill: #3a3a3a;
}
:root[data-theme='dark'] .post.neg {
  fill: #6b6b6b;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme='light']) .post.neg {
    fill: #6b6b6b;
  }
}
.mark {
  stroke: var(--text-muted);
}
.mode-empty .post,
.mode-stale .post {
  opacity: 0.45;
}
.shine {
  stroke: var(--glass-shine);
}
.straw {
  stroke: var(--juice-deep);
  opacity: 0.9;
}
.straw.under {
  opacity: 0.25;
}
.mode-empty .straw,
.mode-stale .straw {
  stroke: var(--stale);
  opacity: 0.5;
}
.bolt {
  fill: rgb(255 255 255 / 70%);
}
.mode-empty .bolt,
.mode-stale .bolt {
  fill: var(--glass);
}
.liq-top {
  stop-color: var(--juice-foam);
}
.liq-bottom {
  stop-color: var(--juice);
}
.mode-discharging .liq-top {
  stop-color: var(--juice);
}
.mode-discharging .liq-bottom {
  stop-color: var(--juice-deep);
}
.mode-stale .wave,
.mode-fault .wave {
  filter: saturate(0.1);
  opacity: 0.55;
}
.mode-fault .liq-bottom {
  stop-color: var(--crit);
}
.crack {
  stroke: var(--crit);
}
.bubble {
  fill: var(--juice-foam);
  opacity: 0;
  animation-iteration-count: infinite;
  animation-timing-function: ease-in;
}
.bubble.rise {
  animation-name: rise;
}
.bubble.sink {
  animation-name: sink;
  fill: color-mix(in srgb, var(--juice-foam) 50%, transparent);
}
@keyframes rise {
  0% {
    transform: translateY(var(--from));
    opacity: 0;
  }
  15% {
    opacity: 0.9;
  }
  100% {
    transform: translateY(var(--to));
    opacity: 0;
  }
}
@keyframes sink {
  0% {
    transform: translateY(var(--to));
    opacity: 0;
  }
  20% {
    opacity: 0.8;
  }
  100% {
    transform: translateY(var(--from));
    opacity: 0;
  }
}
.wave.moving {
  animation: slosh 3s linear infinite;
}
@keyframes slosh {
  from {
    transform: translateX(0);
  }
  to {
    transform: translateX(30px);
  }
}
.spill circle,
.spill .drip {
  fill: var(--juice-foam);
}
.spill .drip {
  animation: drip 1.6s ease-in infinite;
}
@keyframes drip {
  0% {
    transform: translateY(0);
    opacity: 1;
  }
  100% {
    transform: translateY(22px);
    opacity: 0;
  }
}
</style>
