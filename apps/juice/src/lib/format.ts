// Display formatting. Missing values show as an em dash, never as zero:
// zero is a real measurement.

import type { Comm, Direction } from './api'

const DASH = '—'

export const volts = (mv: number | null | undefined) => (mv == null ? DASH : (mv / 1000).toFixed(2))
export const amps = (ma: number | null | undefined, signed = true) => {
  if (ma == null) return DASH
  const v = (ma / 1000).toFixed(2)
  return signed && ma > 0 ? `+${v}` : v
}
export const watts = (mw: number | null | undefined) => (mw == null ? DASH : (mw / 1000).toFixed(1))
export const celsius = (dc: number | null | undefined) => (dc == null ? DASH : (dc / 10).toFixed(1))
export const ampHours = (uah: number | null | undefined) => {
  if (uah == null) return DASH
  const v = (uah / 1e6).toFixed(3)
  return uah > 0 ? `+${v}` : v
}
export const wattHours = (mwh: number | null | undefined) => (mwh == null ? DASH : (mwh / 1000).toFixed(2))

export const hex = (v: number | null | undefined, digits: number) =>
  v == null ? DASH : '0x' + v.toString(16).toUpperCase().padStart(digits, '0')

export function age(ms: number | null | undefined) {
  if (ms == null) return 'never'
  if (ms < 1000) return 'just now'
  const s = ms / 1000
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)} s ago`
  const m = s / 60
  if (m < 60) return `${Math.floor(m)} min ago`
  const h = m / 60
  if (h < 48) return `${Math.floor(h)} h ago`
  return `${Math.floor(h / 24)} d ago`
}

export function duration(ms: number) {
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h} h ${m % 60} min`
  return `${Math.floor(h / 24)} d ${h % 24} h`
}

export const time = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
export const dateTime = (ms: number) =>
  new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' })

export const bytes = (n: number | null | undefined) => {
  if (n == null) return DASH
  if (n < 1024) return `${n} B`
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`
  return `${(n / 1024 ** 3).toFixed(2)} GB`
}

// The juice words go next to the plain ones, never instead of them.
export const commText: Record<Comm, { label: string; juice: string }> = {
  online: { label: 'Online', juice: 'Fresh' },
  partial: { label: 'Partly stale', juice: 'Going flat' },
  lost: { label: 'No telemetry', juice: 'Gone flat' },
  missing: { label: 'Never seen', juice: 'No juice yet' },
  absent: { label: 'Not configured', juice: '' }
}

export const directionText: Record<Direction, { label: string; juice: string }> = {
  charging: { label: 'Charging', juice: 'Filling up' },
  discharging: { label: 'Discharging', juice: 'Draining' },
  idle: { label: 'Idle', juice: 'Topped off' }
}

export const commandText: Record<string, string> = {
  identify: 'Identify',
  set_sample_period: 'Set sample period',
  reset_accumulators: 'Reset accumulators'
}

export const outcomeText: Record<string, string> = {
  pending: 'Logged, not sent yet',
  awaiting: 'Sent, waiting to see the effect',
  awaiting_visual: 'Sent: check the board’s LED',
  observed: 'Effect observed',
  not_observed: 'Effect not observed',
  unconfirmed: 'Nobody confirmed the LED',
  reset_fault: 'Board reported a reset fault',
  send_failed: 'Failed to send'
}

export function outcomeTone(outcome: string) {
  if (outcome === 'observed') return 'ok'
  if (outcome === 'pending' || outcome.startsWith('awaiting')) return 'pending'
  if (outcome === 'unconfirmed') return 'muted'
  return 'bad'
}
