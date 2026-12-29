import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as batteries from '@/lib/batteries/batteries'
import { createKioskUser, removeKioskUser, setKioskPin, setKioskRole, verifyKioskPin } from '@/lib/kiosk-users'
import { createRepair, finishRepair, listRepairs, reopenRepair, startRepairWork } from '@/lib/repairs/repairs'
import { csvColumns, toCsv } from '@/lib/report/csv'
import { wipeEvent } from '@/lib/report/wipe'
import { buildZip, crc32 } from '@/lib/report/zip'
import { completeTask, createTask, listTasks, reopenTask, reorderTask, startTask } from '@/lib/tasks/tasks'
import { adjustTimerDigit, defaultTimerState, getPitTimer, pauseTimer, resetTimer, startTimer, timerPhase, timerRemainingMs } from '@/lib/timer/timer'
import { fake } from '@testing/fake-supabase'
import { useSyncStore } from '@/stores/sync-store'
import { at, eventKey, freshDevice, setTime } from './support'

beforeEach(freshDevice)

describe('batteries', () => {
  const empty = { resting_voltage: null, internal_resistance_mohm: null, state_of_charge: null, capacity_wh: null, observations: null }

  it('registers a number once', async () => {
    const seven = await batteries.registerBattery(7, { label: ' Blue ' }, 'Ada')
    expect(seven).toMatchObject({ id: await batteries.batteryId(7), label: 'Blue', status: 'active' })
    await expect(batteries.registerBattery(7, {}, null)).rejects.toThrow('already registered')
    await expect(batteries.registerBattery(1.5, {}, null)).rejects.toThrow('Enter the battery number')
    await batteries.deleteBattery(seven.id)
    await batteries.registerBattery(7, {}, null)
    expect(batteries.nextBatteryNumber(await batteries.listBatteries())).toBe(1)
  })

  it('has one battery in the robot at a time', async () => {
    const [one, two] = [await batteries.registerBattery(1, {}, null), await batteries.registerBattery(2, {}, null)]
    await batteries.installBattery(one.id, { event_key: eventKey, kind: 'match', label: 'Qual 1' }, 'Ada')
    setTime('12:30')
    await batteries.installBattery(two.id, { event_key: eventKey, kind: 'test' }, 'Grace')
    const uses = await batteries.listBatteryUses()
    expect(batteries.installedUse(uses)?.battery_id).toBe(two.id)
    expect(uses[1]).toMatchObject({ battery_id: one.id, removed_at: at('12:30'), removed_by_name: 'Grace' })
    expect(batteries.useCounts(uses)).toEqual({ matches: 1, tests: 1 })
  })

  it('recommends the next one up, wrapping, from active ones in the set', async () => {
    const add = (n: number, over = {}) => batteries.registerBattery(n, { set_name: 'Season', ...over }, null)
    const [one, , , four] = [await add(1), await add(2, { status: 'suspect' }), await add(3, { set_name: 'Champs' }), await add(4)]
    const all = await batteries.listBatteries()
    const next = (last: { id: string } | null, set: string | null = null) => batteries.recommendBattery(all, last ? [{ battery_id: last.id } as never] : [], set)?.number
    expect(next(null)).toBe(1)
    expect(next(one)).toBe(3)
    expect(next(one, 'Season')).toBe(4)
    expect(next(four)).toBe(1)
    expect(next(null, 'Nope')).toBeUndefined()
    expect(batteries.batterySets(all)).toEqual(['Champs', 'Season'])
  })

  it('reads its own QR codes and plain numbers', () => {
    expect(batteries.parseBatteryCode(batteries.batteryQrText(12))).toBe(12)
    expect(batteries.parseBatteryCode(' 7 ')).toBe(7)
    expect(['https://x.y/7', '-7', '12345', ''].map(batteries.parseBatteryCode)).toEqual([null, null, null, null])
  })

  it('checks measurements, and shows the latest of each value', async () => {
    expect(batteries.validateMeasurement(empty)).toMatch(/at least one/)
    expect(batteries.validateMeasurement({ ...empty, resting_voltage: 128 })).toMatch(/looks wrong/)
    expect(batteries.validateMeasurement({ ...empty, capacity_wh: -1 })).toMatch(/positive/)
    await batteries.addMeasurement('b', { ...empty, resting_voltage: 12.9, internal_resistance_mohm: 14 }, null)
    setTime('13:00')
    await batteries.addMeasurement('b', { ...empty, resting_voltage: 12.5 }, null)
    expect(batteries.latestReadings(await batteries.listMeasurements('b'))).toMatchObject({ resting_voltage: 12.5, internal_resistance_mohm: 14, capacity_wh: null, measured_at: at('13:00') })
  })

  it('totals energy, and says when none was recorded', () => {
    expect(batteries.totalWhDischarged([{ wh_discharged: null }] as never)).toBeNull()
    expect(batteries.totalWhDischarged([{ wh_discharged: 50 }, { wh_discharged: null }, { wh_discharged: 25 }] as never)).toBe(75)
  })
})

describe('tasks and repairs', () => {
  it('orders tasks, rewriting only the one that moved', async () => {
    for (const title of ['a', 'b', 'c']) await createTask(eventKey, { title, notes: null, match_key: null }, null)
    const [a, b, c] = await listTasks(eventKey)
    await reorderTask([a, c, b], 1, null)
    const moved = await listTasks(eventKey)
    expect(moved.map((t) => [t.title, t.sort_order])).toEqual([['a', 0], ['c', 0.5], ['b', 1]])
    await expect(createTask(eventKey, { title: ' ', notes: null, match_key: null }, null)).rejects.toThrow('Title is required')
  })

  it("keeps a task's start when it is reopened", async () => {
    const task = await createTask(eventKey, { title: 'a', notes: null, match_key: null }, null)
    await startTask(task, 'Ada')
    setTime('12:30')
    expect(await completeTask(task, 'Grace')).toMatchObject({ started_at: at('12:00'), completed_at: at('12:30'), completed_by_name: 'Grace' })
    expect(await reopenTask(task, null)).toMatchObject({ started_at: at('12:00'), completed_at: null })
  })

  it('takes a repair from open to done and back', async () => {
    const repair = await createRepair(eventKey, { title: ' Belt ' }, 'Ada')
    expect(repair).toMatchObject({ title: 'Belt', status: 'open', started_at: null })
    expect(await startRepairWork(repair, 'Grace')).toMatchObject({ status: 'in_progress', assignee: 'Grace' })
    const straightToDone = await finishRepair(repair, 'Ada')
    expect(straightToDone).toMatchObject({ status: 'done', started_at: at('12:00'), finished_by_name: 'Ada' })
    expect(await reopenRepair(straightToDone, null)).toMatchObject({ status: 'in_progress', finished_at: null })
  })

  it('lists work in progress first, then the oldest open', async () => {
    await createRepair(eventKey, { title: 'old' }, null)
    setTime('12:10')
    await createRepair(eventKey, { title: 'new' }, null)
    await createRepair(eventKey, { title: 'now' }, null, { source: 'checklist', start: true })
    await finishRepair(await createRepair(eventKey, { title: 'done' }, null), null)
    expect((await listRepairs(eventKey)).map((r) => r.title)).toEqual(['now', 'old', 'new', 'done'])
  })
})

it('runs the pit timer', async () => {
  await adjustTimerDigit(defaultTimerState, 0, -1, null)
  expect((await getPitTimer()).set_digits).toBe('9500')
  await resetTimer(defaultTimerState, null)
  await startTimer(await getPitTimer(), null)
  setTime('12:02')
  expect(timerRemainingMs(await getPitTimer(), Date.now())).toBe(180_000)
  await pauseTimer(await getPitTimer(), null)
  setTime('12:30')
  expect(timerPhase(await getPitTimer())).toBe('paused')
  await startTimer(await getPitTimer(), null)
  setTime('12:40')
  expect(timerRemainingMs(await getPitTimer(), Date.now())).toBe(0)
})

describe('kiosk users', () => {
  it('checks PINs, and never stores one', async () => {
    const ada = await createKioskUser('Ada', 'admin', '1234')
    expect(JSON.stringify(ada)).not.toContain('1234')
    expect((await verifyKioskPin(ada.id, '1234'))?.name).toBe('Ada')
    expect(await verifyKioskPin(ada.id, '1235')).toBeNull()
    await setKioskPin(ada.id, '98765')
    expect(await verifyKioskPin(ada.id, '1234')).toBeNull()
    expect(await verifyKioskPin(ada.id, '98765')).not.toBeNull()
    for (const pin of ['123', '123456789', '12a4']) await expect(createKioskUser('Bob', 'member', pin)).rejects.toThrow('PIN')
    await expect(createKioskUser('ada', 'member', '1234')).rejects.toThrow('already exists')
  })

  it('always keeps an admin', async () => {
    const ada = await createKioskUser('Ada', 'admin', '1234')
    await expect(removeKioskUser(ada.id)).rejects.toThrow('at least one admin')
    await expect(setKioskRole(ada.id, 'member')).rejects.toThrow('at least one admin')
    await createKioskUser('Grace', 'admin', '1234')
    await removeKioskUser(ada.id)
  })
})

describe('the event export', () => {
  it('writes CSV that spreadsheets read back', () => {
    const rows = [{ title: 'Say "hi", ok', deleted: false, id: 1, _dirty: 1 }, { id: 2, title: null, info: { red: ['973'] } }]
    expect(csvColumns(rows)).toEqual(['id', 'title', 'info', 'deleted'])
    expect(toCsv(rows)).toBe('\uFEFFid,title,info,deleted\r\n1,"Say ""hi"", ok",,false\r\n2,,"{""red"":[""973""]}",\r\n')
  })

  it('writes a valid zip', async () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926)
    const blob = buildZip([{ name: 'a.csv', content: 'é' }, { name: 'b.csv', content: 'xyz' }])
    const buffer = await new Promise<ArrayBuffer>((resolve) => {
      const reader = new FileReader()
      reader.onload = () => resolve(reader.result as ArrayBuffer)
      reader.readAsArrayBuffer(blob)
    })
    const bytes = new Uint8Array(buffer)
    const view = new DataView(bytes.slice().buffer)
    const text = (from: number, length: number) => new TextDecoder().decode(bytes.slice(from, from + length))
    // Read it as an unzipper does: from the end record, to the directory, to
    // each file.
    const end = bytes.length - 22
    expect(view.getUint32(end, true)).toBe(0x06054b50)
    expect(view.getUint16(end + 10, true)).toBe(2)
    let entry = view.getUint32(end + 16, true)
    const files: string[][] = []
    for (let i = 0; i < 2; i++) {
      expect(view.getUint32(entry, true)).toBe(0x02014b50)
      const [size, nameLength, local] = [view.getUint32(entry + 24, true), view.getUint16(entry + 28, true), view.getUint32(entry + 42, true)]
      expect(view.getUint32(local, true)).toBe(0x04034b50)
      files.push([text(entry + 46, nameLength), text(local + 30 + nameLength, size)])
      entry += 46 + nameLength
    }
    expect(files).toEqual([['a.csv', 'é'], ['b.csv', 'xyz']])
  })
})

describe('wiping an event', () => {
  const wiped = () => fake.to('preflight_wipe_event')
  const online = () => vi.stubGlobal('fetch', async () => new Response('{}'))

  it('refuses without a connection, a session, or a clean sync', async () => {
    await expect(wipeEvent(eventKey, null)).rejects.toThrow("isn't signed in")
    useSyncStore().hasServerSession = true
    await expect(wipeEvent(eventKey, null)).rejects.toThrow("Can't reach the server")
    online()
    await createTask(eventKey, { title: 'a', notes: null, match_key: null }, null)
    fake.respond = (r) => (r.has('upsert') ? { error: { message: 'denied' } } : { data: [] })
    await expect(wipeEvent(eventKey, null)).rejects.toThrow('denied')
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await expect(wipeEvent(eventKey, null)).rejects.toThrow('needs a connection')
    expect(wiped()).toHaveLength(0)
    expect(await listTasks(eventKey)).toHaveLength(1)
  })

  it('removes that event, here and on the server, and nothing else', async () => {
    online()
    useSyncStore().hasServerSession = true
    await createTask(eventKey, { title: 'a', notes: null, match_key: null }, null)
    await createTask('other', { title: 'b', notes: null, match_key: null }, null)
    await batteries.registerBattery(1, {}, null)
    await wipeEvent(eventKey, 'Ada')
    expect(wiped().map((r) => r.args)).toEqual([{ p_event_key: eventKey }])
    expect(await listTasks(eventKey)).toEqual([])
    expect(await listTasks('other')).toHaveLength(1)
    expect(await batteries.listBatteries()).toHaveLength(1)
  })
})
