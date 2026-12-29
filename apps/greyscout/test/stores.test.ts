import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fake } from '@testing/fake-supabase'
import { useOfflineQueueStore } from '@/stores/offline-queue-store'
import { useWatchlistStore } from '@/stores/watchlist-store'

beforeEach(() => setActivePinia(createPinia()))

describe('offline queue', () => {
  it('survives a reload', () => {
    useOfflineQueueStore().enqueue('scout_data', { a: 1 }, 'offline')
    setActivePinia(createPinia())
    expect(useOfflineQueueStore().queue).toMatchObject([{ type: 'scout_data', payload: { a: 1 }, retries: 0, lastError: 'offline' }])
  })

  it('never merges scouting submissions', () => {
    const queue = useOfflineQueueStore()
    queue.enqueue('scout_data', { a: 1 })
    queue.enqueue('scout_data', { a: 1 })
    expect(queue.pendingCount).toBe(2)
  })

  it('keeps only the latest save of the same list or board', () => {
    const queue = useOfflineQueueStore()
    const list = { userId: 'u', eventId: 'e', archetype: 'scorer' }
    queue.enqueue('picklist_personal', { ...list, v: 1 })
    queue.enqueue('picklist_personal', { ...list, v: 2 })
    queue.enqueue('picklist_personal', { ...list, archetype: 'defender' })
    queue.enqueue('picklist_personal', { ...list, userId: 'other' })
    queue.enqueue('picklist_team', { eventId: 'e', archetype: 'scorer' })
    queue.enqueue('strategy_board', { data: { event: 'e', match_number: 1, v: 1 } })
    queue.enqueue('strategy_board', { data: { event: 'e', match_number: 1, v: 2 } })
    queue.enqueue('strategy_board', { data: { event: 'e', match_number: 2 } })
    queue.enqueue('strategy_auto_selections', { eventId: 'e', matchNumber: 1 })
    queue.enqueue('strategy_auto_selections', { eventId: 'e', matchNumber: 1 })
    expect(queue.queue).toHaveLength(7)
    expect(queue.queue[0].payload.v).toBe(2)
  })

  it('removes what was sent and keeps what failed, with why', async () => {
    const queue = useOfflineQueueStore()
    queue.enqueue('scout_data', { n: 1 })
    queue.enqueue('scout_data', { n: 2 })
    queue.enqueue('scout_data', { n: 3 })
    queue.enqueue('strategy_board', { data: {} })
    await queue.retryAll({
      scout_data: async ({ n }) => {
        if (n === 2) return { message: 'still offline' }
        if (n === 3) throw new Error('crashed')
        return null
      }
    })
    expect(queue.queue.map((q) => [q.type, q.retries, q.lastError])).toEqual([
      ['scout_data', 1, 'still offline'],
      ['scout_data', 1, 'crashed'],
      ['strategy_board', 0, undefined]
    ])
    expect(queue.isRetrying).toBe(false)
  })
})

describe('watchlist', () => {
  it('adds and removes a team', async () => {
    const store = useWatchlistStore()
    fake.respond = (r) => ({ data: r.has('delete') ? [{ team_number: '973' }] : null })
    expect(await store.toggleWatch('e', 'frc973')).toBeNull()
    expect(store.isWatched(973)).toBe(true)
    expect(await store.toggleWatch('e', 973)).toBeNull()
    expect(store.isWatched(973)).toBe(false)
  })

  it('goes back when the change is refused', async () => {
    const store = useWatchlistStore()
    fake.respond = () => ({ data: [], error: { message: 'denied' } })
    expect(await store.toggleWatch('e', '973')).toEqual({ message: 'denied' })
    expect(store.watchedTeamNumbers).toEqual([])

    store.watchedTeamNumbers = ['973']
    fake.respond = () => ({ data: [] }) // Blocked: no error, nothing deleted.
    expect(await store.toggleWatch('e', '973')).toMatchObject({ message: expect.stringContaining('not removed') })
    expect(store.isWatched('973')).toBe(true)
  })

  it('refuses what is not a team', async () => {
    expect(await useWatchlistStore().toggleWatch('e', 'abc')).toEqual({ message: "abc isn't a team number" })
    expect(fake.requests).toHaveLength(0)
  })
})
