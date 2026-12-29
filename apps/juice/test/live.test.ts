import { beforeEach, expect, it, vi } from 'vitest'

class FakeSocket {
  static opened: FakeSocket[] = []
  onopen?: () => void
  onclose?: () => void
  onerror?: () => void
  onmessage?: (ev: { data: string }) => void
  constructor(public url: string) {
    FakeSocket.opened.push(this)
  }
  close() {
    this.onclose?.()
  }
}

// The connection is module state, so each test gets its own copy.
beforeEach(() => {
  vi.resetModules()
  FakeSocket.opened = []
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.useFakeTimers({ now: 1_000_000 })
})

it('shares one connection, and reads channels and the service clock from it', async () => {
  const { live, serviceNow, startLive, useChannel } = await import('@/lib/live')
  startLive()
  startLive()
  expect(FakeSocket.opened).toHaveLength(1)
  const [socket] = FakeSocket.opened
  expect(socket.url).toBe(`ws://${location.host}/api/live`)

  socket.onopen!()
  expect(live.connected).toBe(true)
  socket.onmessage!({ data: JSON.stringify({ now_ms: 1_005_000, channels: [{ node_id: 2, label: 'Bay 2' }] }) })
  expect(useChannel(() => 2).value?.label).toBe('Bay 2')
  expect(useChannel(() => 9).value).toBeUndefined()
  vi.advanceTimersByTime(1000)
  expect(serviceNow()).toBe(1_006_000)
})

it('reconnects, waiting longer each time until it gets through', async () => {
  const { live, startLive } = await import('@/lib/live')
  startLive()
  const drop = () => FakeSocket.opened.at(-1)!.onerror!()

  FakeSocket.opened[0].onopen!()
  drop()
  expect(live.connected).toBe(false)
  vi.advanceTimersByTime(999)
  expect(FakeSocket.opened).toHaveLength(1)
  vi.advanceTimersByTime(1)
  expect(FakeSocket.opened).toHaveLength(2)

  drop()
  vi.advanceTimersByTime(1999)
  expect(FakeSocket.opened).toHaveLength(2)
  vi.advanceTimersByTime(1)
  expect(FakeSocket.opened).toHaveLength(3)

  FakeSocket.opened[2].onopen!()
  drop()
  vi.advanceTimersByTime(1000)
  expect(FakeSocket.opened).toHaveLength(4)
})
