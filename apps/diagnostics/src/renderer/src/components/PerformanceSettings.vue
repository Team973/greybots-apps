<script setup lang="ts">
import { computed, watch } from 'vue';
import { active, busy, marked, problem, refresh, review, run, saved, start, stop } from '@/performance';

const props = defineProps<{ open: boolean; server: boolean }>();
const report = computed(() => review.value.report);
const id = computed(() => report.value?.recordingId ?? '');
const ms = (n?: number) => n === undefined ? 'Unknown' : n.toFixed(1) + ' ms';
const seconds = (n: number) => (n / 1000).toFixed(2) + ' s';
const labels = {
  ipc: 'IPC handlers', longTask: 'Window long tasks', sort: 'Inventory sort', filter: 'Filter', group: 'Group',
  usbDiscovery: 'USB discovery', usbDirectory: 'Directory reads', usbMetadata: 'Metadata reads',
  usbScan: 'USB scan', usbGroup: 'USB grouping', usbApply: 'USB inventory', usbClaim: 'USB claims', usbImport: 'USB import'
};
watch(() => [props.open, props.server], () => {
  if (props.open && !active.value) void run(refresh);
}, { immediate: true });

async function share() {
  await window.recorder.share(id.value, !review.value.shared);
  await refresh();
}
async function save() {
  if (await window.recorder.save(id.value)) saved.value = true;
}
async function discard() {
  if (!saved.value && !confirm('Discard this unsaved recording?')) return;
  await window.recorder.discard(id.value);
  await refresh();
}
</script>

<template>
  <details class="perf" :open="active || !!report">
    <summary>Performance · Diagnostics app developers</summary>
    <p>Investigating robot performance? Use Signals and Reports. This recorder measures the desktop app itself and is mainly useful with a local clone of <code>greybots-apps</code>.</p>
    <p>Collects timings, counts and problem marks. The latest recording stays in memory until replaced, discarded or you quit. Export to keep a copy.</p>
    <div class="actions">
      <button v-if="active" id="stop-recording" :disabled="busy" @click="run(stop)">Stop and review</button>
      <button v-else id="start-recording" :disabled="busy" @click="run(start)">Start recording</button>
      <span role="status">{{ busy ? 'Working…' : active ? 'Recording · F8 to mark · ' + marked + ' marked' : '' }}</span>
    </div>
    <p v-if="problem" role="alert">{{ problem }}</p>
    <section v-if="report" aria-live="polite">
      <h3>Performance results</h3>
      <p>{{ seconds(report.duration) }} · {{ report.logs?.join('–') ?? 'Unknown' }} logs · {{ report.snapshots }} snapshots</p>
      <p>{{ report.coverage.main.count }} main and {{ report.coverage.renderer.count }} window events.
        {{ report.coverage.main.evicted + report.coverage.renderer.evicted }} evicted,
        {{ report.coverage.main.rejected + report.coverage.renderer.rejected }} rejected.</p>
      <p v-if="report.coverage.interrupted" role="alert">Recording interrupted. Window history is missing or incomplete.</p>
      <p v-if="report.coverage.suspended">Computer suspended. Timing across sleep is unreliable.</p>
      <p>Shared time range {{ report.coverage.overlap?.map(seconds).join(' – ') ?? 'unknown' }}.
        Clock uncertainty ±{{ ms(report.coverage.start?.uncertainty) }} at start, ±{{ ms(report.coverage.stop?.uncertainty) }} at stop.</p>
      <h3>Problem marks · {{ report.marks.length }}</h3>
      <p v-if="report.marksLost">{{ report.marksLost }} earlier marks omitted.</p>
      <details v-for="m in report.marks" :key="m.id">
        <summary>Mark #{{ m.id }} at {{ seconds(m.at) }}</summary>
        <p>Within five seconds either side, retained events show {{ m.inline }} inline plans.
          Worst callback wait {{ ms(m.wait) }}. Longest USB claim batch {{ ms(m.batch) }}.
          Longest window task {{ ms(m.longTask) }}. Worst probe delay over 50 ms {{ ms(m.late) }}.</p>
      </details>
      <h3>Resource health</h3>
      <p v-if="report.mainThreadCpu !== undefined">Main-thread CPU · {{ (100 * report.mainThreadCpu).toFixed(1) }}% of one core</p>
      <p v-if="report.utilization !== undefined">Main event-loop utilization · {{ (100 * report.utilization).toFixed(1) }}%</p>
      <p>Main loop · {{ report.main.samples }} probes.
        Worst lateness {{ report.main.samples ? ms(report.main.worstLate) + ' at ' + seconds(report.main.worstDeadline) : 'unknown' }}.</p>
      <p>Reconciliation · {{ report.main.callbacks }} callbacks. Worst wait {{ report.main.callbacks ? ms(report.main.worstWait) + ' at ' + seconds(report.main.worstScheduledAt) : 'unknown' }}.
        Up to {{ report.main.maxPending }} pending, oldest {{ ms(report.main.oldest) }}.</p>
      <p>{{ report.main.plans }} plans ({{ report.main.inline }} inline), {{ ms(report.main.planning) }} total, {{ report.main.failures }} failed.
        {{ report.sameInventory }} repeat sorts on the same inventory.</p>
      <p v-if="report.main.batches">Slowest USB claim batch · {{ ms(report.main.worstBatch) }} at {{ seconds(report.main.worstBatchAt) }} with {{ report.main.worstBatchInline }} inline plans.</p>
      <table>
        <caption>Retained durations in ms</caption>
        <thead><tr><th>Work</th><th>Count</th><th>Median</th><th>p95</th><th>Worst</th></tr></thead>
        <tbody><tr v-for="(row, key) in report.timings" :key="key">
          <th>{{ labels[key] }}</th><td>{{ row.samples }}</td>
          <td>{{ row.median?.toFixed(1) ?? '—' }}</td><td>{{ row.p95?.toFixed(1) ?? '—' }}</td><td>{{ row.worst?.toFixed(1) ?? '—' }}</td>
        </tr></tbody>
      </table>
      <p>Slowest IPC handler · {{ report.slowestChannel ?? 'unknown' }}. {{ report.ipcErrors }} errors. {{ report.main.unfinished }} unfinished IPC or USB operations.</p>
      <p>Unavailable · {{ report.unavailable.join(', ') }}.</p>
      <div class="actions">
        <button :disabled="busy" @click="run(save)">{{ saved ? 'Export again' : 'Export' }}</button>
        <button :disabled="busy" @click="run(discard)">Discard</button>
      </div>
      <p>Connected assistants can send this recording to their providers. Unsharing ends future access. Data already returned cannot be recalled.</p>
      <button id="share-performance" :disabled="busy || !server" @click="run(share)">
        {{ review.shared ? 'Unshare recording' : 'Share this recording with MCP' }}
      </button>
      <p v-if="!server">Enable the MCP server below to share.</p>
    </section>
  </details>
</template>

<style scoped>
.perf { border-block: 1px solid color-mix(in srgb, currentColor 20%, transparent); padding: 10px 0; }
summary, button { cursor: pointer; font-weight: 600; }
p, table { font-size: .86rem; line-height: 1.45; margin: 8px 0; }
h3 { font-size: 1rem; margin: 12px 0 4px; }
.actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
button { padding: 7px 12px; background: var(--header-color); color: var(--header-text-color); border: none; border-radius: 6px; }
button:disabled { opacity: .55; cursor: default; }
table { width: 100%; text-align: right; font-variant-numeric: tabular-nums; }
th:first-child { text-align: left; }
caption { text-align: left; font-weight: 600; }
</style>
