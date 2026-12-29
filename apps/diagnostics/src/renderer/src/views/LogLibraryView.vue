<script setup lang="ts">
import { capture } from '@/performance';
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { useSettingsStore } from '@/stores/settings-store';
import { useSyncStore } from '@/stores/sync-store';
import { maxDriveWorkers } from '@shared/settings';
import { formatBytes, formatWhen } from '@/format';
import {
  groupInfo,
  batchIndicator,
  storeCounts,
  transferIcons,
  type TransferProgress,
  type LibraryAction,
  type LogEntry,
  type Source,
  type Destination,
  type StoreOptions
} from '@shared/log-library';

const router = useRouter();
const store = useSettingsStore();
const api = window.diagnostics;
const sync = useSyncStore();
const state = computed(() => sync.view && { ...sync.view.library, files: sync.view.files });
const robotSync = computed(() => sync.view?.robot);
const working = ref(false);
const stopping = ref(false);
const error = ref('');
const active = ref<Source>();
const folder = ref('');
const editing = ref(false);
// Off each time: only someone's choice keeps their sign-in on this computer.
const stay = ref(false);
const stores = [
  { id: 'local', name: 'Local', icon: 'M3 4h18v12H3z M1 20h22 M9 16v4m6-4v4' },
  { id: 'drive', name: 'Google Drive', icon: 'M6 19a5 5 0 0 1-1-10 7 7 0 0 1 13.5 1A4.5 4.5 0 0 1 18 19Z' },
  { id: 'robot', name: 'Robot', icon: 'M4 8h16v12H4z M12 4v4 M8 13v2m8-2v2 M1 12v4m22-4v4 M11 4h2' },
  { id: 'usb', name: 'USB', icon: 'M6 9h12v10l-3 3H9l-3-3Z M8 9V2h8v7 M11 5v1m2-1v1' }
] as const;
const destinations: Destination[] = ['drive', 'usb'];
const enabled = (id: Source) => id === 'local' || isOn(id);
const sources = computed(() => stores.filter((s) => enabled(s.id)));
// Something this page asked for is under way. What the sync's doing by
// itself holds nothing up.
const busy = computed(() => working.value);
const driveTransfer = computed(() => {
  const activity = state.value?.driveActivity;
  return activity === 'push' || activity === 'pull' ? activity : undefined;
});
const message = (e: unknown) => String(e).replace(/^.*?Error: (?:Error: )?/, '');
// Signing in or checking a Drive folder, which can be cancelled.
const asking = ref(false);
const cancel = (store?: Destination) =>
  api
    .libraryAction({ kind: 'cancel', store })
    .catch((e) => {
      error.value = message(e);
    })
    .finally(() => store || (asking.value = false));
// Stopped by turning its direction off, since it'd only start again.
async function stop(p: TransferProgress) {
  stopping.value = true;
  await cancel(p.store);
  await store.load();
  stopping.value = false;
}
const search = ref(''),
  year = ref(''),
  event = ref(''),
  robot = ref(''),
  location = ref<Source | ''>('');
const mode = ref<'Matches' | 'Files'>('Matches');
const selected = ref(new Set<string>());
const folded = ref(new Set<string>());
const expanded = ref(new Set<string>());
function toggle(set: Set<string>, key: string) {
  if (set.has(key)) set.delete(key);
  else set.add(key);
}
const sum = (files: LogEntry[]) => formatBytes(files.reduce((n, f) => n + f.bytes, 0));
const countFiles = (n: number) => n + (n === 1 ? ' file' : ' files');
function summary(id: Source) {
  const files = state.value!.files.filter((f) => f.copies.includes(id));
  return !enabled(id)
    ? 'Off · Hidden from library'
    : !state.value?.checked[id]
      ? !state.value?.connected[id]
        ? 'Not connected'
        : state.value.errors[id]
          ? "Couldn't be checked"
          : 'Scanning…'
      : countFiles(files.length) + ' · ' + sum(files);
}
// How each store that's been checked compares with this computer.
const counts = computed(() =>
  Object.fromEntries(
    sources.value
      .filter((s) => s.id !== 'local' && state.value?.checked[s.id])
      .map((s) => [s.id, storeCounts(state.value!.files, s.id)])
  )
);
// Nothing's planned from the robot while a download runs, so what's left of it
// is counted from the download, for its card to read like the others.
const robotPending = computed(() => {
  const job = robotSync.value?.running && robotPull.value?.job;
  return job ? job.filesTotal - job.filesDone : 0;
});
const stuck = computed(() => (active.value && counts.value[active.value]?.stuck) || []);
// A log only on USB or Drive was coming here; one that's here was going.
const stuckRoute = (f: LogEntry, name: string) =>
  f.copies.includes('local') ? 'To ' + name : 'From ' + name + ' to this computer';
// A transfer's last result is only of use while its store's on.
const transfers = computed(() => (state.value?.transfers ?? []).filter((p) => enabled(p.store) || p.status === 'running'));
const scanText = (id: Source) => {
  const { folder, folders, logs } = state.value!.scanning[id] ?? {};
  return folder ? `Scanning folder ${folder} of ${folders} · ${logs} ${logs === 1 ? 'log' : 'logs'} found` : 'Scanning…';
};
const scannedAt = (iso: string) => {
  const at = new Date(iso);
  const today = at.toDateString() === new Date().toDateString();
  return at.toLocaleString([], today ? { timeStyle: 'short' } : { dateStyle: 'medium', timeStyle: 'short' });
};
const rescanning = ref(new Set<Source>());
async function rescan(id: Source) {
  rescanning.value.add(id);
  error.value = '';
  try {
    await api.libraryAction({ kind: 'refresh', store: id });
  } catch (e) {
    error.value = message(e);
  } finally {
    await read();
    rescanning.value.delete(id);
  }
}
// Progress updates replace the sync view but keep the same files array.
// Let Vue compare its identity before rebuilding the sorted rows.
const inventory = computed(() => sync.view?.files);
const files = computed(() => {
  const all = inventory.value ?? [];
  const finish = capture?.inventory(0, all);
  const sessions = new Map(
    all.filter((f) => f.session && f.name.toLowerCase().endsWith('.wpilog')).map((f) => [f.session, groupInfo(f)])
  );
  const sorted = all
    .map((file) => ({ file, ...(sessions.get(file.session) || groupInfo(file)) }))
    .sort((a, b) => b.date.localeCompare(a.date) || a.label.localeCompare(b.label, undefined, { numeric: true }));
  finish?.();
  return sorted;
});
const values = (key: 'year' | 'event' | 'robot') =>
  [...new Set(files.value.map((r) => (key === 'robot' ? r.file.robot : r[key])))].filter(Boolean);
const visible = computed(() => {
  const finish = capture?.inventory(1, files.value);
  const filtered = files.value.filter(
    (r) =>
      (!year.value || year.value === r.year) &&
      (!event.value || r.event === event.value) &&
      (!robot.value || r.file.robot === robot.value) &&
      (!location.value || r.file.copies.includes(location.value)) &&
      (r.file.name + ' ' + r.label + ' ' + r.event + ' ' + r.file.robot)
        .toLowerCase()
        .includes(search.value.trim().toLowerCase())
  );
  finish?.();
  return filtered;
});
const groups = computed(() => {
  const finish = capture?.inventory(2, visible.value);
  const result = new Map<string, Map<string, { label: string; robot: string; date: string; files: LogEntry[] }>>();
  for (const item of visible.value) {
    const title = item.year + ' · ' + item.event;
    if (!result.has(title)) result.set(title, new Map());
    const matches = result.get(title)!;
    if (!matches.has(item.key))
      matches.set(item.key, { label: item.label, robot: item.file.robot, date: item.date, files: [] });
    matches.get(item.key)!.files.push(item.file);
  }
  finish?.();
  return result;
});
const picked = computed(() => visible.value.map((r) => r.file).filter((f) => selected.value.has(f.key)));
function select(files: LogEntry[]) {
  const check = !files.every((f) => selected.value.has(f.key));
  for (const f of files)
    if (check) selected.value.add(f.key);
    else selected.value.delete(f.key);
}
function presence(files: LogEntry[], id: Source) {
  if (!state.value?.checked[id]) return '?';
  const n = files.filter((f) => f.copies.includes(id)).length;
  if (files.length === 1 && !n && files[0].older?.includes(id)) return '◐';
  return files.length === 1
    ? n
      ? id === 'robot'
        ? '≈'
        : '✓'
      : files[0].waiting?.[id]
        ? '⋯'
        : '—'
    : (n === files.length ? '✓ ' : '') + n + ' / ' + files.length;
}
// Why it isn't in a store yet, for that store's column.
const waitingFor = (files: LogEntry[], id: Source) => [...new Set(files.flatMap((f) => f.waiting?.[id] ?? []))].join(' ');
// And in words below the file, but not what's only waiting for something to
// be plugged in, which would be every log.
const waitingNote = (f: LogEntry) =>
  sources.value
    .filter((s) => f.waiting?.[s.id] && state.value?.checked[s.id] && !(f.live && s.id !== 'local'))
    .map((s) => (s.id === 'local' ? 'This computer' : s.name) + ': ' + f.waiting![s.id])
    .join(' ');
// This computer has none of it, or only a shorter version.
const downloadable = (f: LogEntry) =>
  !f.copies.includes('local') &&
  (f.copies.includes('drive') || f.copies.includes('usb')) &&
  (!f.session || !!f.older?.includes('local'));
function open(files: LogEntry[]) {
  const log = files.find((f) => f.session && /\.wpilog$/i.test(f.name)) || files.find((f) => f.session);
  if (log) router.push({ name: 'signals', query: { log: log.session } });
}
// A log the robot's still writing: fetched again only when asked, and pushed
// by itself once it's finished or the robot's gone.
const liveHelp =
  "What's here is the log as it was when last fetched. It's pushed automatically once it's finished, or the robot has been disconnected for a minute.";
const liveSince = (files: LogEntry[]) => files.map((f) => f.live).find(Boolean);
async function fetchAgain() {
  working.value = true;
  error.value = '';
  try {
    error.value = await api.startOffload(false);
    if (!error.value) error.value = await sync.load().then(() => robotSync.value?.lastRun?.errors[0] ?? '');
  } catch (e) {
    error.value = String(e);
  } finally {
    working.value = false;
  }
  if (!error.value) await act({ kind: 'refresh' });
}
function reset() {
  search.value = year.value = event.value = robot.value = '';
  location.value = '';
  folded.value.clear();
}
let mounted = true;
const read = () => sync.load();
watch(state, () => {
  if (location.value && !enabled(location.value)) location.value = '';
});
async function act(action: LibraryAction) {
  working.value = true;
  asking.value = action.kind === 'signIn' || action.kind === 'folder';
  error.value = '';
  try {
    await api.libraryAction(action);
    if (action.kind === 'folder') editing.value = false;
    if (action.kind === 'transfer') selected.value.clear();
  } catch (e) {
    error.value = message(e);
  } finally {
    working.value = asking.value = false;
    await read();
  }
}
onMounted(async () => {
  await store.load();
  await read();
  if (!mounted) return;
  await act({ kind: 'open' });
});
onUnmounted(() => {
  mounted = false;
});
// Switches someone's just clicked: shown as they'll be, and put back if that
// couldn't be saved.
const clicked = ref<Partial<StoreOptions>>({});
const isOn = (key: keyof StoreOptions) => clicked.value[key] ?? !!state.value?.options[key];
async function flip(key: keyof StoreOptions, value: boolean) {
  // Only once the click is over: the browser then puts a prevented checkbox
  // back as it was, over anything shown before that.
  await new Promise((resolve) => setTimeout(resolve));
  clicked.value[key] = value;
  error.value = '';
  try {
    await api.libraryAction({ kind: 'option', key, value });
    await store.load();
  } catch (e) {
    error.value = message(e);
  } finally {
    await read();
    delete clicked.value[key];
  }
}
// Drive needs a sign-in as well, so its settings open if there isn't one.
async function toggleStore(id: Destination | 'robot') {
  const value = !isOn(id);
  await flip(id, value);
  if (id === 'drive' && value && enabled('drive') && !state.value?.account) active.value = 'drive';
}
function option(key: keyof StoreOptions, value: boolean) {
  if (value && ['drivePull', 'drivePush'].includes(key)) {
    const target =
      key === 'drivePull'
        ? 'Download all missing Drive logs to this computer'
        : 'Back up all local logs to the selected Google Drive folder';
    if (!confirm(target + ' automatically, including future logs?')) return;
  }
  return flip(key, value);
}
// Push to USB needs a folder: asked for here rather than leaving the box
// greyed out.
async function usbPush(value: boolean) {
  if (value && !state.value?.usbFolder) {
    await changeUsb({ kind: 'usbFolder' });
    if (!state.value?.usbFolder) return;
  }
  if (value && !confirm('Back up all local logs to the selected USB folder automatically, including future logs, whenever this USB drive is plugged in?')) return;
  return flip('usbPush', value);
}
const usbChanging = ref(false);
async function changeUsb(action: LibraryAction) {
  usbChanging.value = true;
  error.value = '';
  try {
    await api.libraryAction(action);
  } catch (e) {
    error.value = message(e);
  } finally {
    await read();
    usbChanging.value = false;
  }
}
const savingWorkers = ref(false);
async function setWorkers(event: Event) {
  const select = event.target as HTMLSelectElement;
  const count = Number(select.value);
  savingWorkers.value = true;
  try {
    const errors = await store.save({ ...store.settings, driveUploadWorkers: count });
    if (Object.keys(errors).length) error.value = 'Could not save upload worker count.';
  } catch {
    error.value = 'Could not save upload worker count.';
  } finally {
    select.value = String(store.settings.driveUploadWorkers);
    savingWorkers.value = false;
  }
}
const clock = (iso: string) => new Date(iso).toLocaleTimeString();
// When a store was last looked in, and when the transfer described ended:
// a look that finds nothing to do leaves that as it was.
function transferTimes(p: TransferProgress) {
  const checked = state.value?.checked[p.store];
  return (checked ? ' · Last checked ' + clock(checked) : '') + (p.total ? ' · Last transfer ' + clock(p.updated) : '');
}
// Logs coming from the robot, alongside the transfers to and from the other
// stores: the fetch under way, or how the last one went.
const robotPull = computed(() => {
  const now = robotSync.value;
  if (!now || !enabled('robot')) return undefined;
  const kind = (automatic: boolean) => (automatic ? 'Automatic' : 'Manual');
  if (now.running) {
    const job = now.jobs.find((j) => j.label === 'From the robot');
    const seconds = now.runStartedAt ? (Date.now() - Date.parse(now.runStartedAt)) / 1000 : 0;
    return {
      icon: transferIcons.running,
      title: kind(now.runAutomatic) + ' · ' + (job ? job.active.length + ' active' : 'Connecting…'),
      detail: job?.bytesDone ? seconds.toFixed(1) + ' s' : '',
      job,
      counts: job
        ? job.filesDone + ' of ' + job.filesTotal + ' fetched' + (job.searching ? ' so far' : '') +
          ' · ' + (job.filesFound - job.filesTotal) + ' already here'
        : '',
      errors: []
    };
  }
  const last = now.lastRun;
  // One that found no robot has nothing to say here.
  if (!last?.host) return undefined;
  const seconds = (Date.parse(last.finishedAt) - Date.parse(last.startedAt)) / 1000;
  const failed = last.errors.length > 0;
  return {
    icon: failed ? transferIcons.attention : transferIcons.complete,
    title:
      kind(last.automatic) +
      ' · ' +
      (last.interrupted ? 'Interrupted' : failed ? 'Finished with errors' : last.copied ? 'completed' : 'Up to date'),
    detail:
      (now.scannedAt ? 'Last scanned ' + clock(now.scannedAt) + ' · ' : '') +
      'Last fetch ' +
      clock(last.finishedAt) +
      (last.bytes && seconds > 0
        ? ' · ' + seconds.toFixed(1) + ' s · ' + formatBytes(Math.round(last.bytes / seconds)) + '/s average'
        : ''),
    job: undefined,
    counts:
      last.copied + ' fetched (' + formatBytes(last.bytes) + ') · ' + last.skipped + ' already here' +
      (last.tooOld ? ' · ' + last.tooOld + ' too old' : ''),
    errors: last.errors
  };
});
function transferRate(p: TransferProgress) {
  const seconds = (p.status === 'running' ? Date.now() - p.started : p.elapsedMs) / 1000;
  const bytes = p.completedBytes + p.active.reduce((sum, file) => sum + file.bytes, 0);
  return seconds > 0 && bytes
    ? seconds.toFixed(1) + ' s · ' + formatBytes(Math.round(bytes / seconds)) + '/s average'
    : '';
}
async function changeDirectory() {
  const path = await api.chooseDataDirectory();
  if (
    path &&
    confirm('Use ' + path + ' as the Diagnostics data directory? Existing data stays in the previous folder.')
  ) {
    const errors = await store.save({ ...store.settings, dataDirectory: path });
    if (errors.dataDirectory) {
      error.value = errors.dataDirectory;
      return;
    }
    await act({ kind: 'refresh' });
  }
}
function transfer(id: Destination, direction: 'pull' | 'push') {
  const keys = picked.value.map((f) => f.key);
  return act({ kind: 'transfer', store: id, direction, keys });
}
</script>
<template>
  <div id="grey-library" v-if="state" :style="{ '--store-count': sources.length }">
    <div id="gl-stores">
      <section v-for="s in stores" :key="s.id" class="gl-store" :class="{ 'gl-current': active === s.id }">
        <button
          class="gl-config"
          :aria-expanded="active === s.id"
          @click="active = active === s.id ? undefined : s.id"
        >
          <svg
            width="20"
            height="20"
            viewBox="0 0 24 24"
            stroke="currentColor"
            stroke-linejoin="round"
            stroke-linecap="round"
            stroke-width="1.7"
            fill="none"
            aria-hidden="true"
          >
            <path :d="s.icon" />
          </svg>
          <span class="gl-store-text"
            ><strong>{{ s.name }}</strong
            ><small>{{ summary(s.id) }}</small></span
          ><i class="gl-caret"></i>
        </button>
        <label v-if="s.id !== 'local'" class="gl-switch"
          ><input
            type="checkbox"
            role="switch"
            :aria-label="'Enable ' + s.name"
            :checked="enabled(s.id)"
            @click.prevent="toggleStore(s.id)"
        /></label>
        <div class="gl-directions">
          <span v-if="s.id === 'local'">Always on · This computer</span>
          <template v-else>
            <label v-if="s.id === 'drive'"
              ><input
                type="checkbox"
                :disabled="!enabled(s.id) || !state.folder"
                :checked="isOn('drivePull')"
                @click.prevent="option('drivePull', !isOn('drivePull'))"
              />↓ Pull</label
            >
            <label v-else-if="s.id === 'robot'"
              ><input
                type="checkbox"
                :disabled="!enabled(s.id)"
                :checked="store.settings.autoOffload"
                @change="store.save({ ...store.settings, autoOffload: !store.settings.autoOffload })"
              />↓ Pull</label
            >
            <label v-else
              ><input
                type="checkbox"
                :disabled="!enabled(s.id)"
                :checked="store.settings.usbAutoImport"
                @change="store.save({ ...store.settings, usbAutoImport: !store.settings.usbAutoImport })"
              />↓ Pull</label
            >
            <label v-if="s.id === 'drive'"
              ><input
                type="checkbox"
                :disabled="!enabled(s.id) || !state.writable"
                :checked="isOn('drivePush')"
                @click.prevent="option('drivePush', !isOn('drivePush'))"
              />↑ Push</label
            >
            <label v-if="s.id === 'usb'"
              ><input
                type="checkbox"
                :disabled="usbChanging || !enabled(s.id)"
                :title="state.usbFolder ? '' : 'Asks for a USB folder first'"
                :checked="isOn('usbPush')"
                @click.prevent="usbPush(!isOn('usbPush'))"
              />↑ Push</label
            >
          </template>
        </div>
        <div v-if="enabled(s.id) && (state.connected[s.id] || counts[s.id])" class="gl-status">
          <div v-if="counts[s.id]" class="gl-counts">
            <span v-if="counts[s.id].inSync">✓ {{ counts[s.id].inSync }} in sync</span>
            <span v-if="counts[s.id].pull">↓ {{ counts[s.id].pull }} pending pull</span>
            <span v-if="counts[s.id].push">↑ {{ counts[s.id].push }} pending push</span>
            <span v-if="counts[s.id].checking">Checking {{ counts[s.id].checking }}…</span>
            <template v-else>
              <span v-if="counts[s.id].onlyHere && s.id !== 'robot'">{{ counts[s.id].onlyHere }} not on {{ s.name }}</span>
              <span v-if="counts[s.id].onlyThere && !(s.id === 'robot' && robotSync?.running)"
                >{{ counts[s.id].onlyThere }} not on this computer</span
              >
            </template>
            <span v-if="counts[s.id].left" title="Older than the days set in Log Import, or never named by the robot."
              >{{ counts[s.id].left }} left on the robot</span
            >
            <button
              v-if="counts[s.id].stuck.length"
              class="gl-stuck"
              :aria-expanded="active === s.id"
              @click="active = active === s.id ? undefined : s.id"
            >
              ⚠ {{ counts[s.id].stuck.length }} {{ counts[s.id].stuck.length === 1 ? 'needs' : 'need' }} attention
            </button>
          </div>
          <div v-if="s.id === 'robot' && robotSync?.running" class="gl-counts">
            <span>{{ robotPending ? `↓ ${robotPending} pending pull` : 'Checking for logs…' }}</span>
          </div>
          <small v-for="w in counts[s.id]?.waiting" :key="w.why" :title="w.names.join('\n')">
            {{ w.names.length }} waiting: {{ w.why }}
            <span v-for="name in w.names.slice(0, 2)" :key="name" class="gl-waiting-name">{{ name }}</span>
            <span v-if="w.names.length > 2">and {{ w.names.length - 2 }} more</span>
          </small>
          <div v-if="state.connected[s.id]" class="gl-scanned">
            <small v-if="state.scanning[s.id]" class="gl-scanning" role="status"
              >{{ scanText(s.id) }}
              <progress
                v-if="state.scanning[s.id]!.folder"
                :value="state.scanning[s.id]!.folder! - 1"
                :max="state.scanning[s.id]!.folders"
                :aria-label="'Scanning ' + s.name"
              ></progress>
            </small>
            <small v-else-if="state.checked[s.id]" :title="new Date(state.checked[s.id]!).toLocaleString()"
              >Last scanned {{ scannedAt(state.checked[s.id]!) }}</small
            >
            <button
              v-if="!state.scanning[s.id]"
              :disabled="rescanning.has(s.id)"
              :aria-label="'Rescan ' + s.name"
              @click="rescan(s.id)"
            >
              {{ rescanning.has(s.id) ? 'Waiting to scan…' : '↻ Rescan' }}
            </button>
          </div>
        </div>
      </section>
      <section v-if="active" id="gl-panel">
        <div v-if="stuck.length" class="gl-problems">
          <strong>{{ stuck.length }} {{ stuck.length === 1 ? 'log needs' : 'logs need' }} attention</strong>
          <p>These won't copy by themselves. Nothing has been lost: each is still where it was.</p>
          <ul>
            <li v-for="f in stuck" :key="f.key">
              <code>{{ f.name }}</code>
              <small
                >{{ formatBytes(f.bytes) }} · {{ f.robot }} ·
                {{ stuckRoute(f, stores.find((s) => s.id === active)!.name) }}</small
              >
              <span>{{ f.sync?.[active]?.why }}</span>
            </li>
          </ul>
        </div>
        <div class="gl-data">
          <template v-if="active === 'local'"
            ><div>
              <strong>This computer</strong>
              <p>{{ state.directory }}</p>
            </div>
            <div>Pull saves logs here. Push copies local logs to the chosen destination.</div>
            <button :disabled="busy" @click="changeDirectory">Configure local storage directory</button></template
          >
          <template v-if="active === 'drive' && !enabled('drive')">
            <div><strong>Google Drive</strong><p>Off</p></div>
            <div>
              While Drive is off, Diagnostics doesn't read your saved Google sign-in or contact Google.
            </div>
            <button :disabled="busy" @click="toggleStore('drive')">Turn on Google Drive</button>
          </template>
          <template v-if="active === 'drive' && enabled('drive')">
            <div>
              <strong>{{ state.account || 'Google Drive' }}</strong>
              <p>{{ state.folder || 'No archive root selected' }}</p>
              <small v-if="state.account && !state.persistent">Signed in until you close Diagnostics</small>
              <label class="gl-workers"
                >Upload workers
                <select
                  :value="store.settings.driveUploadWorkers"
                  :disabled="savingWorkers"
                  @change="setWorkers"
                >
                  <option v-for="n in maxDriveWorkers" :key="n" :value="n">{{ n }}</option>
                </select>
              </label>
              <small v-if="driveTransfer === 'push'"
                >Lowering this lets active files finish before starting fewer uploads.</small
              >
              <small v-else>One log per worker. Use 1 on limited Wi-Fi.</small>
            </div>
            <div v-if="state.account">
              Choose the archive root. Push preserves paths such as logs/frc973/2026-11-07/roborio/. Pull also
              reads older flat archives. <strong v-if="state.folder && !state.writable">Read only</strong>
            </div>
            <div v-else>
              Sign in through your browser with a Google account that can open the team's logs. On a shared laptop, use
              the team's logs-only account. Google grants read access across that account's Drive and write access to
              app files. Only the chosen folder is scanned.
              <label class="gl-stay"><input v-model="stay" type="checkbox" :disabled="busy" /> Stay signed in on this computer</label>
              <small>{{
                stay
                  ? "Anyone who can use this computer account could open that Google account's Drive. Don't use your own on a shared laptop."
                  : "You'll sign in again each time you open Diagnostics."
              }}</small>
            </div>
            <div class="gl-actions">
              <button v-if="!state.account" :disabled="busy" @click="act({ kind: 'signIn', stay })">
                Sign in with Google
              </button>
              <template v-else
                ><button :disabled="busy" @click="editing = !editing">Configure Google Drive destination</button
                ><button
                  :disabled="busy"
                  @click="
                    act({ kind: 'signOut' });
                    stay = false;
                    editing = false;
                    folder = '';
                  "
                >
                  Sign out
                </button></template
              >
            </div>
          </template>
          <template v-if="active === 'robot'"
            ><div>
              <strong>Robot · Pull only</strong>
              <p>{{ state.robotHost || 'Disconnected' }}</p>
            </div>
            <div>
              Pull runs the existing robot download on connection. Configure addresses and the download window in
              Log Import.
            </div>
            <button @click="router.push('/import')">Configure robot source</button></template
          >
          <template v-if="active === 'usb'"
            ><div>
              <strong>USB</strong>
              <p>{{ state.usbFolder || 'Detected USB drives' }}</p>
            </div>
            <div>
              Pull imports new logs from any USB drive that's plugged in, from its logs and
              GreybotsDiagnostics-logs folders. Push copies logs here to GreybotsDiagnostics-logs in the folder
              you choose, and carries on when the same drive is plugged back in.
            </div>
            <button :disabled="usbChanging" @click="changeUsb({ kind: 'usbFolder' })">Configure USB folder</button></template
          >
          <button data-close aria-label="Close settings" @click="active = undefined">×</button>
        </div>
        <form
          v-if="active === 'drive' && enabled('drive') && editing && state.account"
          @submit.prevent="act({ kind: 'folder', value: folder })"
        >
          <label
            >Archive root folder link or ID
            <input v-model.trim="folder" required placeholder="https://drive.google.com/drive/folders/…" /></label
          ><button :disabled="busy">Check and use folder</button
          ><small>Changing folders turns off automatic transfers.</small>
        </form>
        <p v-if="state.errors[active]" class="warning">{{ state.errors[active] }}</p>
      </section>
    </div>
    <div class="gl-shell">
      <div class="gl-title">
        <div>
          <h2>Log Library</h2>
          <small>{{ countFiles(visible.length) }} · {{ sum(visible.map((r) => r.file)) }}</small>
        </div>
        <button v-if="asking" @click="cancel()">Cancel</button>
        <button v-else :disabled="busy" @click="act({ kind: 'refresh' })">↻ Rescan all</button>
        <div class="gl-tabs">
          <button
            v-for="tab in ['Matches', 'Files'] as const"
            :key="tab"
            :aria-pressed="mode === tab"
            @click="mode = tab"
          >
            {{ tab }}
          </button>
        </div>
      </div>
      <div v-if="state.busy || transfers.length || robotPull || robotSync?.waiting" class="gl-progress">
        <div class="gl-progress-heading">
          <strong role="status">{{ state.busy || (robotSync?.running ? 'Fetching from the robot' : 'Recent transfers') }}</strong>
          <button @click="router.push('/debug?area=library')">View transfer log</button>
        </div>
        <div v-if="robotSync?.waiting && enabled('robot')" id="gl-robot-waiting">
          Finished logs are waiting on the robot: {{ robotSync.waiting }}. They're fetched once that changes.
        </div>
        <article v-if="robotPull" id="gl-robot-pull">
          <strong>{{ robotPull.icon }} Robot pull · {{ robotPull.title }}</strong>
          <span v-if="robotPull.detail"> · {{ robotPull.detail }}</span>
          <div v-if="robotPull.job?.filesTotal" class="gl-current-file">
            {{ robotPull.job.active.join(', ') }}
            {{ formatBytes(robotPull.job.bytesDone) }} / {{ formatBytes(robotPull.job.bytesTotal) }}
            <progress
              :value="robotPull.job.bytesDone"
              :max="robotPull.job.bytesTotal || 1"
              aria-label="Fetching from the robot"
            ></progress>
          </div>
          <div>{{ robotPull.counts }}</div>
          <details v-if="robotPull.errors.length">
            <summary>{{ robotPull.errors.length }} {{ robotPull.errors.length === 1 ? 'problem' : 'problems' }}</summary>
            <div v-for="(message, index) in robotPull.errors" :key="index">{{ message }}</div>
          </details>
        </article>
        <article v-for="p in transfers" :key="p.store + p.direction">
          <strong
            >{{ transferIcons[batchIndicator(p)] }} {{ p.store === 'drive' ? 'Drive' : 'USB' }} {{ p.direction }} ·
            {{ p.automatic ? 'Automatic' : 'Manual' }} ·
            {{
              p.status === 'running'
                ? p.active.length + ' active'
                : p.status === 'completed' && p.failed
                  ? 'Finished with errors'
                  : p.status === 'completed' && !p.total
                    ? p.automatic
                      ? 'Up to date'
                      : 'Nothing to transfer'
                    : p.status === 'cancelled'
                      ? 'Previous transfer stopped'
                      : p.status
            }}
          </strong>
          <button
            v-if="p.status === 'running'"
            class="gl-stop"
            :disabled="stopping"
            :title="p.automatic ? `Also turns off automatic ${p.direction === 'push' ? 'Push' : 'Pull'} until you turn it back on.` : ''"
            @click="stop(p)"
          >
            {{ stopping ? 'Stopping…' : p.direction === 'push' ? 'Stop upload' : 'Stop download' }}
          </button>
          <span v-else>{{ transferTimes(p) }}</span>
          <span v-if="transferRate(p)"> · {{ transferRate(p) }}</span>
          <div v-for="file in p.active" :key="file.index" class="gl-current-file">
            File {{ file.index }} of {{ p.total }} · {{ file.name }} · {{ file.stage }} ·
            {{ formatBytes(file.bytes) }} / {{ formatBytes(file.size) }}
            {{ file.bytes === file.size ? ' · Finalizing…' : '' }}
            <progress
              :value="file.bytes"
              :max="file.size || 1"
              :aria-label="'Transferring ' + file.name"
            ></progress>
          </div>
          <div>
            {{ p.completed }} of {{ p.total }} transferred · {{ p.skipped }} already present ·
            {{ p.failed }} failed
            <span v-if="p.unavailable"> · {{ p.unavailable }} unavailable at source</span>
            <span v-if="p.status === 'stopped' || p.status === 'cancelled'">
              · {{ p.total - p.completed - p.failed }} remaining</span
            >
          </div>
          <div v-if="p.failed" role="alert" class="warning">
            <div v-for="(message, index) in p.errors" :key="index">{{ message }}</div>
            <div v-if="p.failed > p.errors.length">See the transfer log for additional failures.</div>
          </div>
        </article>
      </div>
      <p v-if="error || state.errors.local" class="warning" role="alert">{{ error || state.errors.local }}</p>
      <template v-for="id in destinations" :key="id">
        <p
          v-if="
            !error &&
            active !== id &&
            enabled(id) &&
            state.errors[id] &&
            (state.checked[id] || (id === 'drive' && state.folder))
          "
          role="alert"
          class="warning"
        >
          {{ id === 'drive' ? 'Google Drive' : 'USB' }} · {{ state.errors[id] }}
        </p>
      </template>
      <div class="gl-tools">
        <input type="search" aria-label="Search logs" placeholder="Search match or filename" v-model="search" />
        <select v-model="year" aria-label="Season">
          <option value="">All seasons</option>
          <option v-for="v in values('year')" :key="v">{{ v }}</option>
        </select>
        <select v-model="event" aria-label="Event">
          <option value="">All events</option>
          <option v-for="v in values('event')" :key="v">{{ v }}</option>
        </select>
        <select v-model="robot" aria-label="Robot">
          <option value="">All robots</option>
          <option v-for="v in values('robot')" :key="v">{{ v }}</option>
        </select>
        <select v-model="location" aria-label="Location">
          <option value="">All locations</option>
          <option v-for="s in sources" :key="s.id" :value="s.id">{{ s.name }}</option>
        </select>
      </div>
      <div id="gl-legend">
        <span>✓ Present</span><span>— Absent</span><span>◐ Shorter version only</span><span>⋯ Waiting: point at it for why</span><span>≈ Robot listing by name and size</span
        ><span>? Unavailable</span> <button @click="reset">Clear filters</button>
      </div>
      <div class="gl-foot" v-if="picked.length">
        {{ picked.length }} selected · {{ sum(picked) }}
        <template v-for="id in destinations" :key="id"
          ><template v-if="enabled(id) && state.checked[id]">
            <button :disabled="busy" @click="transfer(id, 'pull')">
              Pull from {{ id === 'usb' ? 'USB' : 'Drive' }}
            </button>
            <button
              :disabled="busy"
              v-if="id === 'usb' ? state.usbFolder : state.writable"
              @click="transfer(id, 'push')"
            >
              Push to {{ id === 'usb' ? 'USB' : 'Drive' }}
            </button></template
          ></template
        >
        <button @click="selected.clear()">Clear selection</button>
      </div>
      <div v-if="!visible.length" class="warning">
        {{ busy || state.busy ? 'Reading inventory…' : 'No logs match. Check your stores and filters or import logs.' }}
      </div>
      <template v-for="[title, matches] in groups" :key="title">
        <button class="gl-event" :aria-expanded="!folded.has(title)" @click="toggle(folded, title)">
          <i class="gl-caret"></i>{{ title }}<small>{{ matches.size }} sessions</small>
        </button>
        <template v-if="!folded.has(title)">
          <div class="gl-head">
            <span>Match / file</span><span>Size</span><span v-for="s in sources" :key="s.id">{{ s.name }}</span>
          </div>
          <template v-for="[key, m] in matches" :key="key">
            <div class="gl-row" v-if="mode === 'Matches'">
              <div class="gl-name">
                <input
                  type="checkbox"
                  :aria-label="'Select ' + m.label"
                  :checked="m.files.every((f) => selected.has(f.key))"
                  :indeterminate="
                    m.files.some((f) => selected.has(f.key)) && !m.files.every((f) => selected.has(f.key))
                  "
                  @change="select(m.files)"
                />
                <button class="gl-match" :aria-expanded="expanded.has(key)" @click="toggle(expanded, key)">
                  <i class="gl-caret"></i>
                  <div>
                    {{ m.label }}<small>{{ m.date }} · {{ m.robot }} · {{ countFiles(m.files.length) }}</small>
                    <small v-if="liveSince(m.files)" class="partial" :title="liveHelp"
                      >Still being written · last fetched {{ formatWhen(liveSince(m.files)!) }}</small
                    >
                  </div>
                </button>
              </div>
              <span class="gl-size">{{ sum(m.files) }}</span>
              <div class="gl-copies">
                <div v-for="s in sources" :key="s.id" class="gl-copy" :title="waitingFor(m.files, s.id)">
                  <small>{{ s.name }}</small
                  ><strong
                    :class="{ verified: state.checked[s.id] && m.files.every((f) => f.copies.includes(s.id)) }"
                    >{{ presence(m.files, s.id) }}</strong
                  >
                </div>
              </div>
              <button v-if="m.files.some((f) => f.session)" class="gl-open" @click="open(m.files)">
                Open in Signals
              </button>
            </div>
            <template v-if="mode === 'Files' || expanded.has(key)">
              <div v-for="f in m.files" :key="f.key" class="gl-file">
                <div class="gl-name">
                  <input
                    type="checkbox"
                    :aria-label="'Select ' + f.name"
                    :checked="selected.has(f.key)"
                    @change="toggle(selected, f.key)"
                  />
                  <b
                    :style="{
                      '--ink': f.name.toLowerCase().endsWith('.wpilog') ? 'var(--link-color)' : 'var(--mut)'
                    }"
                    >{{ f.name.split('.').pop()?.toUpperCase() }}</b
                  ><code>{{ f.name }}</code>
                  <small v-if="f.live" class="partial gl-live" :title="liveHelp"
                    >Still being written · last fetched {{ formatWhen(f.live) }}
                    <button :disabled="busy || !state.robotHost" @click="fetchAgain">Fetch again</button></small
                  >
                  <small v-if="waitingNote(f)" class="partial gl-live">{{ waitingNote(f) }}</small>
                </div>
                <span class="gl-size">{{ formatBytes(f.bytes) }}</span>
                <div class="gl-copies">
                  <div v-for="s in sources" :key="s.id" class="gl-copy" :title="waitingFor([f], s.id)">
                    <small>{{ s.name }}</small
                    ><strong :class="{ verified: state.checked[s.id] && f.copies.includes(s.id) }">{{
                      presence([f], s.id)
                    }}</strong>
                  </div>
                </div>
                <button
                  v-if="downloadable(f)"
                  class="gl-open"
                  :disabled="busy"
                  @click="
                    act({
                      kind: 'transfer',
                      keys: [f.key],
                      direction: 'pull',
                      store: f.copies.includes('drive') ? 'drive' : 'usb'
                    })
                  "
                >
                  {{ f.older?.includes('local') ? 'Download longer version' : 'Download' }}
                </button>
                <button v-else-if="f.session" class="gl-open" @click="open([f])">Open in Signals</button>
              </div></template
            >
          </template>
        </template>
      </template>
    </div>
  </div>
</template>
<style scoped src="./log-library.css"></style>
