import { beforeEach, describe, expect, it } from 'vitest'
import { fake, type FakeRequest } from '@testing/fake-supabase'
import { db } from '@/lib/db'
import { getSetting, saveSetting } from '@/lib/settings'
import { countPendingChanges, syncAll } from '@/lib/sync/engine'
import { deleteRecord, patchRecord } from '@/lib/sync/local-repo'
import { syncedTables } from '@/lib/sync/registry'
import { eventTables, eventWipesKey } from '@/lib/sync/wipes'
import { createTask, listTasks } from '@/lib/tasks/tasks'
import { uuidFromName } from '@/lib/uuid'
import { eventKey, freshDevice, setTime } from './support'

// A server with the database's rules: the newest edit of a row wins, and
// each accepted one is stamped with when it arrived.
let server: Map<string, Map<string, any>>
let stamp: number

function put(table: string, row: any) {
  const rows = server.get(table) ?? server.set(table, new Map()).get(table)!
  const current = rows.get(row.id)
  if (current && Date.parse(current.updated_at) >= Date.parse(row.updated_at)) return
  stamp += 1000
  rows.set(row.id, { ...row, synced_at: new Date(stamp).toISOString() })
}

function respond(r: FakeRequest) {
  const upsert = r.op('upsert')
  if (upsert) {
    for (const row of upsert[0] as any[]) put(r.name, row)
    return { data: null }
  }
  const [from, after, limit] = [r.op('gte')?.[1], r.op('gt')?.[1], r.op('limit')![0]] as [string, string, number]
  const rows = [...(server.get(r.name)?.values() ?? [])]
    .filter((row) => (!from || row.synced_at >= from) && (!after || row.synced_at > after))
    .sort((a, b) => a.synced_at.localeCompare(b.synced_at))
  return { data: rows.slice(0, limit) }
}

beforeEach(async () => {
  await freshDevice()
  server = new Map()
  stamp = Date.parse('2026-10-10T00:00:00Z')
  fake.respond = respond
})

const input = { title: 'Swap battery', notes: null, match_key: null }
const remoteTask = (id: string, over = {}) => ({ id, event_key: eventKey, title: id, sort_order: 0, deleted: false, updated_at: '2026-10-10T18:00:00Z', ...over })

it('sends local edits up without the local bookkeeping', async () => {
  const task = await createTask(eventKey, input, 'Ada')
  expect(await countPendingChanges()).toBe(1)
  expect((await syncAll()).pushed).toBe(1)
  expect(await countPendingChanges()).toBe(0)
  const [upsert] = fake.to('PreflightTask').filter((r) => r.has('upsert'))
  const [sent] = upsert.op('upsert')![0] as any[]
  expect(sent).toMatchObject({ id: task.id, title: 'Swap battery', updated_by_name: 'Ada' })
  expect(sent).not.toHaveProperty('_dirty')
  expect(sent).not.toHaveProperty('synced_at')
})

it("brings down other devices' edits, deletions included", async () => {
  put('PreflightTask', remoteTask('a'))
  await syncAll()
  expect((await listTasks(eventKey)).map((t) => t.id)).toEqual(['a'])
  put('PreflightTask', remoteTask('a', { deleted: true, updated_at: '2026-10-10T18:05:00Z' }))
  await syncAll()
  expect(await listTasks(eventKey)).toEqual([])
})

it('sends a deletion up rather than dropping the row', async () => {
  const task = await createTask(eventKey, input, null)
  await syncAll()
  setTime('12:01')
  await deleteRecord('tasks', task.id)
  await syncAll()
  expect(server.get('PreflightTask')!.get(task.id)).toMatchObject({ deleted: true })
  await expect(patchRecord('tasks', task.id, {})).rejects.toThrow('no longer exists')
})

it('settles a conflict on the newest edit, either way', async () => {
  const task = await createTask(eventKey, input, null)
  await syncAll()

  setTime('12:05')
  await patchRecord('tasks', task.id, { title: 'mine, older' } as never)
  put('PreflightTask', { ...task, title: 'theirs, newer', updated_at: '2026-10-10T19:10:00Z' })
  await syncAll()
  expect((await listTasks(eventKey))[0].title).toBe('theirs, newer')

  setTime('12:20')
  await patchRecord('tasks', task.id, { title: 'mine, newest' } as never)
  await syncAll()
  expect((await listTasks(eventKey))[0].title).toBe('mine, newest')
  expect(server.get('PreflightTask')!.get(task.id).title).toBe('mine, newest')
})

it('keeps an edit made while syncing, and sends it next time', async () => {
  const task = await createTask(eventKey, input, null)
  let edited = false
  // Edit the row after it was read for the push, but before the push is done.
  fake.respond = async (r) => {
    if (r.name === 'PreflightTask' && r.has('upsert') && !edited) {
      edited = true
      setTime('12:01')
      await patchRecord('tasks', task.id, { title: 'edited meanwhile' } as never)
    }
    return respond(r)
  }
  await syncAll()
  expect(await db.syncedTable('tasks').get(task.id)).toMatchObject({ title: 'edited meanwhile', _dirty: 1 })
  await syncAll()
  expect(server.get('PreflightTask')!.get(task.id).title).toBe('edited meanwhile')
  expect(await countPendingChanges()).toBe(0)
})

it('reads every page, then only what is new (with an overlap)', async () => {
  for (let i = 0; i < 501; i++) put('PreflightTask', remoteTask(`t${i}`))
  await syncAll()
  expect(await db.syncedTable('tasks').count()).toBe(501)

  fake.requests = []
  await syncAll()
  const [since] = fake.to('PreflightTask').map((r) => r.op('gte'))
  expect(since).toEqual(['synced_at', new Date(stamp - 60_000).toISOString()])
})

it('keeps edits queued when a push fails', async () => {
  await createTask(eventKey, input, null)
  fake.respond = (r) => (r.has('upsert') ? { error: { message: 'denied' } } : respond(r))
  await expect(syncAll()).rejects.toThrow('Push to PreflightTask failed: denied')
  expect(await countPendingChanges()).toBe(1)
})

it('writes the same setting row on every device', async () => {
  await saveSetting('k', { a: 1 }, 'Ada')
  await saveSetting('k', { a: 2 }, 'Ada')
  expect(await getSetting('k')).toEqual({ a: 2 })
  const rows = await db.syncedTable('settings').toArray()
  expect(rows.map((r) => r.id)).toEqual([await uuidFromName('setting:k')])
  // Changing how ids are made would duplicate every row already out there.
  expect(await uuidFromName('setting:k')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
})

describe('an event wiped on another device', () => {
  it('is dropped here, unsent edits included, and never pushed back', async () => {
    await createTask(eventKey, input, null)
    await createTask('2026other', input, null)
    put('PreflightSetting', { id: await uuidFromName(`setting:${eventWipesKey}`), key: eventWipesKey, value: { [eventKey]: '2026-10-10T19:30:00Z' }, deleted: false, updated_at: '2026-10-10T19:30:00Z' })
    await syncAll()
    expect(await listTasks(eventKey)).toEqual([])
    expect([...server.get('PreflightTask')!.values()].map((t) => t.event_key)).toEqual(['2026other'])

    // The same event used again afterwards.
    setTime('13:00')
    await createTask(eventKey, input, null)
    await syncAll()
    expect(await listTasks(eventKey)).toHaveLength(1)
  })

  it('covers every table that belongs to an event', () => {
    expect([...eventTables].sort()).toEqual(syncedTables.filter((t) => t.indexes?.includes('event_key')).map((t) => t.table).sort())
  })
})
