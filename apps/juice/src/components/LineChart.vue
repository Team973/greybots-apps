<script setup lang="ts">
// A time-series line chart (Chart.js), one or two y axes. Colors come from
// the theme, so it follows the flavor and light/dark.
import {
  CategoryScale,
  Chart,
  Filler,
  Legend,
  LinearScale,
  LineController,
  LineElement,
  PointElement,
  Tooltip,
  type ChartDataset
} from 'chart.js'
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { cssVar, flavor, mode } from '@/lib/theme'

Chart.register(LineController, LineElement, PointElement, LinearScale, CategoryScale, Tooltip, Legend, Filler)

export interface Line {
  label: string
  color: string // a CSS color or var(--x)
  points: [number, number | null][]
  axis?: 'y' | 'y1'
  digits?: number
  fill?: boolean
}

const props = defineProps<{
  lines: Line[]
  yLabel?: string
  y1Label?: string
  fromMs: number
  toMs: number
  height?: number
}>()

const canvas = ref<HTMLCanvasElement>()
let chart: Chart<'line', { x: number; y: number | null }[]> | null = null

const resolve = (c: string) => (c.startsWith('var(') ? cssVar(c.slice(4, -1)) : c)

function fmtTime(ms: number) {
  const span = props.toMs - props.fromMs
  const d = new Date(ms)
  if (span > 2 * 86400_000) return d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit' })
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: span < 600_000 ? '2-digit' : undefined })
}

function datasets(): ChartDataset<'line', { x: number; y: number | null }[]>[] {
  return props.lines.map((l) => {
    const color = resolve(l.color)
    return {
      label: l.label,
      data: l.points.map(([x, y]) => ({ x, y })),
      borderColor: color,
      backgroundColor: color + '22',
      fill: l.fill ? 'origin' : false,
      yAxisID: l.axis ?? 'y',
      borderWidth: 2,
      pointRadius: 0,
      pointHitRadius: 6,
      tension: 0.2,
      spanGaps: false
    }
  })
}

function options() {
  const text = cssVar('--text-muted')
  const grid = cssVar('--border')
  const hasY1 = props.lines.some((l) => l.axis === 'y1')
  return {
    responsive: true,
    maintainAspectRatio: false,
    animation: false as const,
    interaction: { mode: 'index' as const, intersect: false },
    plugins: {
      legend: { labels: { color: text, boxWidth: 12, boxHeight: 3 } },
      tooltip: {
        callbacks: {
          title: (items: { parsed: { x: number } }[]) => (items.length ? new Date(items[0].parsed.x).toLocaleString() : ''),
          label: (item: { dataset: { label?: string }; datasetIndex: number; parsed: { y: number } }) => {
            const l = props.lines[item.datasetIndex]
            return `${item.dataset.label}: ${item.parsed.y.toFixed(l?.digits ?? 2)}`
          }
        }
      }
    },
    scales: {
      x: {
        type: 'linear' as const,
        min: props.fromMs,
        max: props.toMs,
        ticks: { color: text, maxTicksLimit: 7, callback: (v: string | number) => fmtTime(Number(v)) },
        grid: { color: grid }
      },
      y: {
        position: 'left' as const,
        title: { display: !!props.yLabel, text: props.yLabel, color: text },
        ticks: { color: text },
        grid: { color: grid }
      },
      y1: {
        display: hasY1,
        position: 'right' as const,
        title: { display: !!props.y1Label, text: props.y1Label, color: text },
        ticks: { color: text },
        grid: { drawOnChartArea: false }
      }
    }
  }
}

onMounted(() => {
  if (!canvas.value) return
  chart = new Chart<'line', { x: number; y: number | null }[]>(canvas.value, { type: 'line', data: { datasets: datasets() }, options: options() })
})

watch(
  () => [props.lines, props.fromMs, props.toMs],
  () => {
    if (!chart) return
    chart.data.datasets = datasets()
    chart.options = options()
    chart.update('none')
  },
  { deep: true }
)

// Re-read the theme's colors when the flavor or mode changes.
watch([flavor, mode], () =>
  requestAnimationFrame(() => {
    if (!chart) return
    chart.data.datasets = datasets()
    chart.options = options()
    chart.update('none')
  })
)

onBeforeUnmount(() => chart?.destroy())
</script>

<template>
  <div class="chart" :style="{ height: `${height ?? 240}px` }">
    <canvas ref="canvas" role="img" :aria-label="lines.map((l) => l.label).join(', ') + ' over time'" />
  </div>
</template>

<style scoped>
.chart {
  position: relative;
  width: 100%;
}
</style>
