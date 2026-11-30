<script setup lang="ts">
// A glass of juice. The level shows current as a share of the charging
// limit (how fast the juice is pouring in), not state of charge: Juice
// doesn't know that. Bubbles rise while charging and sink while
// discharging; a stale reading goes flat (grey and still).
import { computed } from 'vue'

const props = withDefaults(
  defineProps<{
    level: number // 0..1 of the limit; more than 1 spills over
    mode: 'charging' | 'discharging' | 'idle' | 'empty' | 'stale' | 'fault'
    size?: number
  }>(),
  { size: 64 }
)

const uid = `glass-${Math.random().toString(36).slice(2, 10)}`

const TOP = 8
const BOTTOM = 86
const over = computed(() => props.level > 1.02 && props.mode === 'charging')
const fill = computed(() => {
  if (props.mode === 'empty') return 0
  const l = Math.max(0, Math.min(1, props.level))
  // Always show a little juice when there is any reading at all.
  return 0.08 + l * 0.86
})
const liquidY = computed(() => BOTTOM - fill.value * (BOTTOM - TOP))
// Bubble speed follows the current: faster pour, faster bubbles.
const bubbleDur = computed(() => `${(3.2 - Math.min(1, props.level) * 2).toFixed(2)}s`)
const animated = computed(() => props.mode === 'charging' || props.mode === 'discharging')
const bubbles = [
  { x: 20, r: 1.8, delay: 0 },
  { x: 31, r: 1.3, delay: 0.7 },
  { x: 40, r: 2.1, delay: 1.3 },
  { x: 26, r: 1.1, delay: 1.9 },
  { x: 36, r: 1.5, delay: 2.4 }
]
</script>

<template>
  <svg
    class="glass"
    :class="[`mode-${mode}`, { over }]"
    :width="size"
    :height="size * 1.5"
    viewBox="0 0 60 90"
    aria-hidden="true"
  >
    <defs>
      <clipPath :id="`${uid}-in`">
        <path d="M7.5 8 L13 84 Q13.3 86 15.3 86 L44.7 86 Q46.7 86 47 84 L52.5 8 Z" />
      </clipPath>
      <linearGradient :id="`${uid}-liq`" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" class="liq-top" />
        <stop offset="1" class="liq-bottom" />
      </linearGradient>
    </defs>

    <!-- straw -->
    <path class="straw" d="M36 30 L44 2 L52 0" fill="none" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" />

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
    </g>

    <!-- foam spilling over the rim when charging over the limit -->
    <g v-if="over" class="spill">
      <circle cx="12" cy="8" r="4" />
      <circle cx="20" cy="6" r="5" />
      <circle cx="30" cy="5.5" r="5.5" />
      <circle cx="40" cy="6" r="5" />
      <circle cx="48" cy="8" r="4" />
      <path class="drip" d="M51 9 q2 6 0 10 q-2 -4 0 -10 Z" />
    </g>

    <!-- the glass -->
    <path
      class="rim"
      d="M5 6 L11 85 Q11.5 88 15 88 L45 88 Q48.5 88 49 85 L55 6"
      fill="none"
      stroke-width="2.5"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
    <path class="shine" d="M12 14 L15.5 70" stroke-width="2.5" stroke-linecap="round" />
    <path v-if="mode === 'fault'" class="crack" d="M47 20 L42 30 L46 36 L40 48" fill="none" stroke-width="1.6" stroke-linejoin="round" />
  </svg>
</template>

<style scoped>
.glass {
  display: block;
  flex: none;
  overflow: visible;
}
.rim {
  stroke: var(--glass);
}
.mode-empty .rim {
  stroke-dasharray: 4 4;
}
.over .rim {
  stroke: var(--crit);
}
.shine {
  stroke: var(--glass-shine);
}
.straw {
  stroke: var(--juice-deep);
  opacity: 0.85;
}
.mode-empty .straw,
.mode-stale .straw {
  stroke: var(--stale);
  opacity: 0.5;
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
