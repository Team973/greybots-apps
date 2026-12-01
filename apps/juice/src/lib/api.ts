// Types and calls for the Juice service API (service/juice/api.py). Field
// names match the service; units are the wire units (mV, mA, mW, 0.1 °C,
// µAh, mWh) and the UI converts for display.

export type MsgType = 'vi' | 'pt' | 'acc' | 'status'
export type Comm = 'online' | 'partial' | 'lost' | 'missing' | 'absent'
export type Direction = 'charging' | 'discharging' | 'idle'
export type Level = 'critical' | 'warning' | 'info'

export interface Flag {
  bit: number
  name: string
  label: string
  description: string
  set: boolean
  fault: boolean
}

export interface ClassInfo {
  last_ms: number | null
  age_ms: number | null
  stale: boolean
  count: number
  stale_after_ms: number
}

export interface LastCommand {
  id: number
  name: CommandName
  param: number
  sent_ms: number
  outcome: string
  detail: string | null
}

export interface Channel {
  node_id: number
  label: string
  custom_label: boolean
  expected: boolean
  first_seen_ms: number | null
  comm: Comm
  classes: Record<MsgType, ClassInfo>
  vi: { voltage_mv: number; current_ma: number } | null
  pt: { power_mw: number; temp_dc: number } | null
  acc: { charge_uah: number; energy_mwh: number } | null
  status: {
    diag: number
    app_status: number
    fw_major: number
    fw_minor: number
    diag_flags: Flag[]
    app_flags: Flag[]
    unknown_app_bits: number
  } | null
  firmware: string | null
  firmware_mismatch: boolean
  direction: Direction | null
  sensor_health: 'ok' | 'fault' | 'unknown'
  sensor_down: boolean // SENSOR_FAULT: no valid measurements
  faults: string[]
  requested_period_ms: number | null
  observed_period_ms: number | null
  observed_status_period_ms: number | null
  duplicate_suspected: boolean
  quality: string[]
  last_command: LastCommand | null
}

export interface Alert {
  code: string
  node_id: number | null
  level: Level
  message: string
  since_ms: number
}

export interface Transport {
  interface: string
  channel: string
  state: 'closed' | 'opening' | 'up' | 'down'
  error: string | null
  rx_frames: number
  rx_rate: number
  tx_frames: number
  tx_errors: number
  dropped: number
  error_frames: number
  error_classes: Record<string, number>
  controller_problems: Record<string, number>
  queue: number
  opened_count: number
}

export interface InterfaceInfo {
  channel: string
  exists: boolean
  driver?: string | null
  device?: string | null
  operstate?: string
  up?: boolean
  can_state?: string
  restart_ms?: number
  bitrate?: number
  sample_point?: string
  clock_hz?: number
  tx_error_counter?: number
  rx_error_counter?: number
  rx_packets?: number
  rx_errors?: number
  rx_dropped?: number
  rx_over_errors?: number
  tx_packets?: number
  tx_errors?: number
  tx_dropped?: number
  bus_errors?: number
  error_warning?: number
  error_passive?: number
  bus_off?: number
  restarts?: number
  problems: string[]
}

export interface Snapshot {
  now_ms: number
  started_ms: number
  version: string
  simulated: boolean
  transport: Transport
  interface: InterfaceInfo | null
  counts: { telemetry: number; malformed: number; unknown: number; foreign_command: number }
  store: {
    path: string
    size_bytes: number | null
    backlog: number
    dropped: number
    record_period_ms: number
    retention_days: number
  }
  alerts: Alert[]
  current_limit_a: number
  channels: Channel[]
}

export type CommandName = 'identify' | 'set_sample_period' | 'reset_accumulators'

export interface Command {
  id: number
  ts_ms: number
  node_id: number
  opcode: number
  name: CommandName
  param: number
  can_id: number
  raw: string
  operator: string | null
  reason: string | null
  send_ok: number | null
  send_error: string | null
  outcome: string
  outcome_ts_ms: number | null
  outcome_detail: string | null
}

export interface EventRow {
  id: number
  ts_ms: number
  level: Level
  code: string
  node_id: number | null
  message: string
  detail: Record<string, unknown> | null
}

export interface BadFrame {
  id: number
  ts_ms: number
  can_id: number
  is_extended: number
  is_remote: number
  dlc: number
  raw: string
  kind: string
  reason: string | null
}

export interface StatusSnapshot {
  id: number
  ts_ms: number
  node_id: number
  diag: number
  app_status: number
  fw_major: number
  fw_minor: number
  diag_faults: string[]
  app_faults: string[]
}

export interface Settings {
  channels: Record<string, { label: string; expected: boolean }>
  current_limit_a: number
  voltage_min_v: number | null
  voltage_max_v: number | null
  alert_debounce_s: number
  idle_deadband_ma: number
  fast_stale_periods: number
  fast_stale_min_ms: number
  slow_stale_ms: number
  discovery_window_s: number
  expected_firmware: string
}

export type SeriesField = 'voltage_mv' | 'current_ma' | 'power_mw' | 'temp_dc' | 'charge_uah' | 'energy_mwh'
export type Series = Partial<Record<SeriesField, [number, number | null][]>>

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number
  ) {
    super(message)
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response
  try {
    res = await fetch(path, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  } catch {
    throw new ApiError("Can't reach the Juice service", 0)
  }
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`
    try {
      const data = await res.json()
      if (typeof data.detail === 'string') message = data.detail
      else if (Array.isArray(data.detail)) message = data.detail.map((d: { msg: string }) => d.msg).join('; ')
    } catch {
      // not JSON
    }
    throw new ApiError(message, res.status)
  }
  return res.json() as Promise<T>
}

const q = (params: Record<string, string | number | null | undefined>) => {
  const s = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined && v !== '') s.set(k, String(v))
  const text = s.toString()
  return text ? `?${text}` : ''
}

export const api = {
  state: () => call<Snapshot>('GET', '/api/state'),
  series: (node: number, fields: SeriesField[], fromMs: number, toMs?: number, maxPoints = 600) =>
    call<{ series: Series; from_ms: number; to_ms: number }>(
      'GET',
      `/api/nodes/${node}/series${q({ fields: fields.join(','), from_ms: fromMs, to_ms: toMs, max_points: maxPoints })}`
    ),
  statusHistory: (node: number, limit = 50) => call<StatusSnapshot[]>('GET', `/api/nodes/${node}/status-history${q({ limit })}`),
  events: (opts: { limit?: number; node_id?: number; level?: string; before_id?: number } = {}) =>
    call<EventRow[]>('GET', `/api/events${q(opts)}`),
  commands: (opts: { limit?: number; node_id?: number } = {}) => call<Command[]>('GET', `/api/commands${q(opts)}`),
  badFrames: (limit = 200) => call<BadFrame[]>('GET', `/api/bad-frames${q({ limit })}`),
  identify: (node: number, durationMs: number, operator: string | null) =>
    call<Command>('POST', `/api/nodes/${node}/identify`, { duration_ms: durationMs, operator }),
  samplePeriod: (node: number, periodMs: number, operator: string | null) =>
    call<Command>('POST', `/api/nodes/${node}/sample-period`, { period_ms: periodMs, operator }),
  resetAccumulators: (node: number, confirm: string, operator: string | null, reason: string | null) =>
    call<Command>('POST', `/api/nodes/${node}/reset-accumulators`, { confirm, operator, reason }),
  confirmIdentify: (id: number, seen: boolean, operator: string | null) =>
    call<Command>('POST', `/api/commands/${id}/confirm`, { seen, operator }),
  settings: () => call<Settings>('GET', '/api/settings'),
  saveSettings: (s: Partial<Settings>) => call<Settings>('PUT', '/api/settings', s),
  exportUrl: (nodes: number[] | null, fromMs: number, toMs?: number) =>
    `/api/export.csv${q({ nodes: nodes?.length ? nodes.join(',') : null, from_ms: fromMs, to_ms: toMs })}`
}
