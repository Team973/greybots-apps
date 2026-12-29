import { describe, expect, it, vi } from 'vitest'
import { api, ApiError } from '@/lib/api'

function respondWith(body: unknown, status = 200, statusText = '') {
  const fetch = vi.fn(async (_path: string, _init: RequestInit) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, statusText }))
  vi.stubGlobal('fetch', fetch)
  return fetch
}

describe('requests', () => {
  it('asks for a series, leaving out what was not given', async () => {
    const fetch = respondWith({ series: {} })
    await api.series(3, ['voltage_mv', 'current_ma'], 1000)
    const url = new URL(fetch.mock.calls[0][0], 'http://juice')
    expect(url.pathname).toBe('/api/nodes/3/series')
    expect(Object.fromEntries(url.searchParams)).toEqual({ fields: 'voltage_mv,current_ma', from_ms: '1000', max_points: '600' })
  })

  it('keeps zeros in the query', async () => {
    const fetch = respondWith([])
    await api.events({ node_id: 0 })
    expect(fetch.mock.calls[0][0]).toBe('/api/events?node_id=0')
  })

  it('posts commands as JSON', async () => {
    const fetch = respondWith({ id: 1 })
    await api.resetAccumulators(2, 'RESET', 'Ada', null)
    const [path, init] = fetch.mock.calls[0]
    expect(path).toBe('/api/nodes/2/reset-accumulators')
    expect(init).toMatchObject({ method: 'POST', headers: { 'Content-Type': 'application/json' } })
    expect(JSON.parse(init.body as string)).toEqual({ confirm: 'RESET', operator: 'Ada', reason: null })
  })

  it('exports every node unless some are picked', () => {
    expect(api.exportUrl(null, 5)).toBe('/api/export.csv?from_ms=5')
    expect(api.exportUrl([], 5)).toBe('/api/export.csv?from_ms=5')
    expect(api.exportUrl([1, 2], 5, 9)).toBe('/api/export.csv?nodes=1%2C2&from_ms=5&to_ms=9')
  })
})

describe('errors', () => {
  it("shows the service's reason", async () => {
    respondWith({ detail: 'Node 3 is offline' }, 409)
    await expect(api.state()).rejects.toMatchObject({ message: 'Node 3 is offline', status: 409 })
    respondWith({ detail: [{ msg: 'too low' }, { msg: 'too odd' }] }, 422)
    await expect(api.state()).rejects.toThrow('too low; too odd')
  })

  it('falls back to the status when the answer is not JSON', async () => {
    respondWith('<html>', 502, 'Bad Gateway')
    await expect(api.state()).rejects.toThrow('502 Bad Gateway')
  })

  it('says when the service is unreachable', async () => {
    const error = await api.state().catch((e) => e)
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ message: "Can't reach the Juice service", status: 0 })
  })
})
