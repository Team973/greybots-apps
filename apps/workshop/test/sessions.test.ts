import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fake } from '@testing/fake-supabase'
import { addDays, combine, toDateString, toTimeString } from '@/lib/dates'
import { fetchCountdown } from '@/lib/events'
import { createKeyDate } from '@/lib/keyDates'
import { addToPlan, createSeries, createSession, deleteFollowing, seriesDates, updateFollowing } from '@/lib/sessions'
import { session } from './factories'

beforeEach(() => vi.useFakeTimers({ now: new Date('2026-10-14T12:00:00-07:00'), toFake: ['Date'] }))

describe('dates', () => {
  it('counts days across a clock change', () => {
    expect(addDays('2026-10-31', 2)).toBe('2026-11-02')
    expect(addDays('2027-03-14', -1)).toBe('2027-03-13')
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
  })

  it('keeps the wall-clock time on both sides of one', () => {
    expect(combine('2026-10-31', '18:00')).toBe('2026-11-01T01:00:00.000Z')
    expect(combine('2026-11-02', '18:00')).toBe('2026-11-03T02:00:00.000Z')
    expect(toTimeString('2026-11-03T02:00:00.000Z')).toBe('18:00')
    expect(toDateString(new Date('2026-11-03T02:00:00.000Z'))).toBe('2026-11-02')
  })
})

describe('a series', () => {
  const series = { title: 'Shop', weekdays: [2, 4], start_time: '18:00', end_time: '21:00', starts_on: '2026-10-29', ends_on: '2026-11-05' }

  it('falls on its weekdays, first and last day included', () => {
    expect(seriesDates([2, 4], '2026-10-29', '2026-11-05')).toEqual(['2026-10-29', '2026-11-03', '2026-11-05'])
    expect(seriesDates([0, 1, 2, 3, 4, 5, 6], '2026-01-01', '2030-01-01')).toHaveLength(160)
  })

  it('makes a session a day at the same local time', async () => {
    fake.respond = (r) => ({ data: r.name === 'WorkshopSessionSeries' ? { id: 'series' } : null })
    expect(await createSeries(series, 'bring lunch', 'ada', 'driver_practice')).toBe(3)
    const [rows] = fake.to('WorkshopSession')[0].op('insert') as any[]
    expect(rows.map((r: any) => r.starts_at)).toEqual(['2026-10-30T01:00:00.000Z', '2026-11-04T02:00:00.000Z', '2026-11-06T02:00:00.000Z'])
    expect(rows[0]).toMatchObject({ series_id: 'series', notes: 'bring lunch', shop_boss: 'ada', kind: 'driver_practice' })
  })

  it('refuses impossible ones before saving anything', async () => {
    await expect(createSeries({ ...series, weekdays: [] })).rejects.toThrow('at least one day')
    await expect(createSeries({ ...series, ends_on: '2026-10-01' })).rejects.toThrow('last day is before')
    await expect(createSeries({ ...series, end_time: '18:00' })).rejects.toThrow('end after they start')
    await expect(createSeries({ ...series, weekdays: [6], ends_on: '2026-10-30' })).rejects.toThrow('None of those days')
    expect(fake.requests).toHaveLength(0)
  })

  const third = session('2026-11-04T02:00:00.000Z', { id: 's3', series_id: 'series' })

  it('changes this session and later ones, each on its own day', async () => {
    fake.respond = (r) => ({ data: r.has('select') ? [{ id: 's3', starts_at: '2026-11-04T02:00:00Z' }, { id: 's4', starts_at: '2026-11-06T02:00:00Z' }] : null })
    expect(await updateFollowing(third, { title: 'Late', start_time: '19:00', end_time: '21:00' })).toBe(2)
    const [select, ...updates] = fake.to('WorkshopSession')
    expect(select.op('gte')).toEqual(['starts_at', third.starts_at])
    expect(updates.map((u) => [u.op('eq')![1], u.op('update')![0]])).toEqual([
      ['s3', { title: 'Late', starts_at: '2026-11-04T03:00:00.000Z', ends_at: '2026-11-04T05:00:00.000Z' }],
      ['s4', { title: 'Late', starts_at: '2026-11-06T03:00:00.000Z', ends_at: '2026-11-06T05:00:00.000Z' }]
    ])
  })

  it('cancels only this session and later ones, ending the series the day before', async () => {
    fake.respond = (r) => ({ data: r.has('maybeSingle') ? { id: 'series', starts_on: '2026-10-29' } : null })
    await deleteFollowing(third)
    const [remove] = fake.to('WorkshopSession')
    expect(remove.has('delete')).toBe(true)
    expect(remove.op('eq')).toEqual(['series_id', 'series'])
    expect(remove.op('gte')).toEqual(['starts_at', third.starts_at])
    expect(fake.to('WorkshopSessionSeries')[1].op('update')).toEqual([{ ends_on: '2026-11-02' }])
  })

  it('cancels just the one when it is not in a series', async () => {
    await deleteFollowing(session('2026-11-04T02:00:00.000Z', { id: 'alone' }))
    expect(fake.requests).toHaveLength(1)
    expect(fake.requests[0].op('eq')).toEqual(['id', 'alone'])
  })
})

it('refuses a session that ends before it starts', async () => {
  await expect(createSession({ ...session('2026-11-04T02:00:00Z'), ends_at: '2026-11-04T01:00:00Z' })).rejects.toThrow('end after they start')
})

it('adds tickets to the end of a plan', async () => {
  await addToPlan('s', ['a', 'b'], 4)
  expect((fake.requests[0].op('upsert')![0] as any[]).map((r) => r.sort_order)).toEqual([5, 6])
  await addToPlan('s', [], 4)
  expect(fake.requests).toHaveLength(1)
})

it('refuses a key date with no name or a backwards range', async () => {
  const day = { title: 'Reveal', start_date: '2026-11-02', end_date: '2026-11-02', notes: '' }
  await expect(createKeyDate({ ...day, title: ' ' })).rejects.toThrow('name')
  await expect(createKeyDate({ ...day, end_date: '2026-11-01' })).rejects.toThrow('before the first')
  await createKeyDate(day)
  expect(fake.requests).toHaveLength(1)
})

describe('countdown', () => {
  const event = { event_id: 'e', name: 'Regional', start_date: '2026-10-24', end_date: '2026-10-26' }
  const respond = (sessions: unknown[], over = {}) => (fake.respond = (r) => ({ data: r.name === 'Event' ? { ...event, ...over } : sessions }))

  it('counts the sessions, hours, and days left', async () => {
    // One under way (started at 11 AM, 2 of its 3 hours left) and one to come.
    respond([session('2026-10-14T18:00:00Z'), session('2026-10-20T01:00:00Z')])
    expect(await fetchCountdown()).toMatchObject({ sessionsLeft: 2, hoursLeft: 5, daysLeft: 10, underway: false, scheduleShort: false })
    expect(fake.to('WorkshopSession')[0].op('eq')).toEqual(['kind', 'shop'])
  })

  it('warns when the schedule stops well before the event', async () => {
    respond([session('2026-10-16T01:00:00Z')])
    expect((await fetchCountdown())?.scheduleShort).toBe(true)
  })

  it('knows when the event is on', async () => {
    respond([], { start_date: '2026-10-13' })
    expect(await fetchCountdown()).toMatchObject({ underway: true, daysLeft: 0, sessionsLeft: 0, scheduleShort: false })
  })
})
