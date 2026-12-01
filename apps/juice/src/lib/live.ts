// The live snapshot, pushed by the service over a WebSocket. One shared
// connection for the whole app; it reconnects on its own.

import { computed, reactive } from 'vue'
import type { Channel, Snapshot } from './api'

const state = reactive({
  snapshot: null as Snapshot | null,
  connected: false,
  // The service's clock minus ours, so ages computed here match its own.
  skewMs: 0,
  lastMessageAt: 0
})

let socket: WebSocket | null = null
let retry = 0
let timer: number | undefined

function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws'
  socket = new WebSocket(`${proto}://${location.host}/api/live`)
  socket.onopen = () => {
    state.connected = true
    retry = 0
  }
  socket.onmessage = (ev) => {
    const snap = JSON.parse(ev.data) as Snapshot
    state.snapshot = snap
    state.skewMs = snap.now_ms - Date.now()
    state.lastMessageAt = Date.now()
  }
  socket.onclose = () => {
    state.connected = false
    socket = null
    retry = Math.min(retry + 1, 6)
    window.clearTimeout(timer)
    timer = window.setTimeout(connect, 500 * 2 ** retry)
  }
  socket.onerror = () => socket?.close()
}

export function startLive() {
  if (!socket) connect()
}

// Read-only by convention: only this module writes to it.
export const live = state

export function useChannel(node: () => number) {
  return computed<Channel | undefined>(() => state.snapshot?.channels.find((c) => c.node_id === node()))
}

// The service's "now", for ages between snapshots.
export function serviceNow() {
  return Date.now() + state.skewMs
}
