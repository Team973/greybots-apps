import { beforeEach, describe, expect, it } from 'vitest'
import { fake } from '@testing/fake-supabase'
import { db } from '@/lib/db'
import { addDays, isValidDateRange } from '@/lib/schedule/dates'
import { addDefaultMilestones, currentPhase, defaultMilestoneIds, groupByPhase, milestoneTemplate, sortMilestones, swapMilestones } from '@/lib/schedule/milestones'
import { deleteScheduleItem, getActiveEvent, listScheduleItems, saveCustomEvent, saveManualMatch, saveMatchNotes } from '@/lib/schedule/schedule-repo'
import { importTbaSchedule, matchTitle } from '@/lib/schedule/tba-import'
import { applyTiming, defaultMatchPrep, emptyTiming, getMatchTiming, matchCountdown, matchDeadlines, matchTimes, setFieldDelay, setMatchOverride } from '@/lib/schedule/timing'
import { isManualMatch, isValidTeam, type ActiveEvent } from '@/lib/schedule/types'
import { at, eventKey, freshDevice, match } from './support'

beforeEach(freshDevice)

const event: ActiveEvent = { event_key: eventKey, team_number: '973', name: 'Capital City', start_date: '2026-10-09', end_date: '2026-10-11', timezone: null }

describe('match times', () => {
  const info = { scheduled_time: at('13:00'), predicted_time: at('13:10') }
  const item = match(1, '13:00', info)

  it('uses the best estimate there is', () => {
    const delay = { ...emptyTiming(eventKey), delay_minutes: 15 }
    const override = { ...delay, overrides: { [item.match_key!]: at('13:30') } }
    const estimate = (i: typeof item, timing: any) => {
      const { estimated, source } = matchTimes(i, timing)
      return [estimated, source]
    }
    expect(estimate(match(1, '13:00'), null)).toEqual([at('13:00'), 'published'])
    expect(estimate(item, null)).toEqual([at('13:10'), 'predicted'])
    expect(estimate(item, delay)).toEqual([at('13:15'), 'delay'])
    expect(estimate(item, override)).toEqual([at('13:30'), 'override'])
    expect(estimate(match(1, '13:00', { ...info, actual_time: at('13:12') }), override)).toEqual([at('13:12'), 'actual'])
  })

  it('takes the finish from TBA, then scouting (quals only)', () => {
    const scouted = { '1': at('13:09') }
    expect(matchTimes(item, null, scouted)).toMatchObject({ completed: at('13:09'), completedSource: 'scouting' })
    expect(matchTimes(match(1, '13:00', { result_time: at('13:07') }), null, scouted)).toMatchObject({ completed: at('13:07'), completedSource: 'tba' })
    expect(matchTimes(match(1, '13:00', { comp_level: 'sf' }), null, scouted).completed).toBeNull()
  })

  it('moves the whole block, and only matches', () => {
    const custom = { ...item, kind: 'custom' as const }
    const [moved, same] = applyTiming([item, custom], null)
    expect([moved.start_at, moved.end_at]).toEqual([at('13:10'), at('13:18')])
    expect(same).toBe(custom)
  })

  it('counts down to the queue, then to the match', () => {
    const deadlines = matchDeadlines(match(1, '13:00'), defaultMatchPrep)
    expect(deadlines.queueAt).toBe(Date.parse(at('12:40')))
    expect(deadlines.prepAt).toBe(Date.parse(at('12:15')))
    const left = (time: string) => {
      const { target, ms } = matchCountdown(deadlines, Date.parse(at(time)))
      return [target, ms / 60_000]
    }
    expect(left('12:30')).toEqual(['queue', 10])
    expect(left('12:40')).toEqual(['match', 20])
    expect(left('13:05')).toEqual(['match', 0])
  })

  it('saves overrides and delays for this event only', async () => {
    await setFieldDelay(eventKey, 9.6, null)
    await setMatchOverride(eventKey, 'k', at('13:00'), null)
    expect(await getMatchTiming(eventKey)).toMatchObject({ delay_minutes: 10, overrides: { k: at('13:00') } })
    await setMatchOverride(eventKey, 'k', null, null)
    expect((await getMatchTiming(eventKey)).overrides).toEqual({})
    expect(await getMatchTiming('other')).toEqual(emptyTiming('other'))
  })
})

describe('importing from TBA', () => {
  const unix = (time: string) => Date.parse(at(time)) / 1000
  const tba = (number: number, time: string | null, over = {}) => ({
    key: `${eventKey}_qm${number}`,
    comp_level: 'qm',
    set_number: 1,
    match_number: number,
    alliances: { red: { team_keys: ['frc254'] }, blue: { team_keys: ['frc973', 'frc973B'] } },
    time: time && unix(time),
    predicted_time: null,
    actual_time: null,
    ...over
  })
  const run = (...matches: unknown[]) => {
    fake.respond = () => ({ data: { event: { ...event, key: eventKey, name: 'Renamed' }, matches } })
    return importTbaSchedule(event, 'Ada')
  }

  it('adds our matches, and refreshes the event', async () => {
    expect(await run(tba(1, '13:00'), tba(2, null))).toEqual({ added: 1, updated: 0, removed: 0, unscheduled: 1 })
    expect(await listScheduleItems(eventKey)).toMatchObject([
      { title: 'Qual 1', start_at: at('13:00'), end_at: at('13:08'), match_info: { alliance: 'blue', red: ['254'], blue: ['973', '973B'] } }
    ])
    expect((await getActiveEvent())?.name).toBe('Renamed')
  })

  it('writes nothing when nothing changed', async () => {
    await run(tba(1, '13:00'))
    await db.syncedTable('scheduleItems').toCollection().modify({ _dirty: 0 })
    expect(await run(tba(1, '13:00'))).toEqual({ added: 0, updated: 0, removed: 0, unscheduled: 0 })
    expect(await db.syncedTable('scheduleItems').where('_dirty').equals(1).count()).toBe(0)
  })

  it('updates moved matches, keeping our notes, and removes dropped ones', async () => {
    await run(tba(1, '13:00'), tba(2, '14:00'))
    const [first] = await listScheduleItems(eventKey)
    const kept = first.title === 'Qual 1' ? first : (await listScheduleItems(eventKey))[1]
    await saveMatchNotes(kept, 'defend 254', null)
    expect(await run(tba(1, '13:05'))).toEqual({ added: 0, updated: 1, removed: 1, unscheduled: 0 })
    expect(await listScheduleItems(eventKey)).toMatchObject([{ title: 'Qual 1', start_at: at('13:05'), notes: 'defend 254' }])
  })

  it('leaves matches added by hand alone', async () => {
    const manual = await saveManualMatch(eventKey, { title: 'Scrimmage', notes: null, start_at: at('15:00'), end_at: at('15:10'), alliance: 'red', red: [' 973b ', ''], blue: [] }, null)
    expect(isManualMatch(manual)).toBe(true)
    expect(manual.match_info?.red).toEqual(['973B'])
    expect((await run()).removed).toBe(0)
    expect(await listScheduleItems(eventKey)).toHaveLength(1)
  })

  it('changes nothing when TBA fails', async () => {
    await run(tba(1, '13:00'))
    fake.respond = () => ({ data: { error: 'TBA is down' } })
    await expect(importTbaSchedule(event, null)).rejects.toThrow('TBA is down')
    expect(await listScheduleItems(eventKey)).toHaveLength(1)
  })

  it('names matches by level', () => {
    expect([matchTitle('qm', 1, 12), matchTitle('sf', 5, 1), matchTitle('f', 1, 2), matchTitle('qf', 2, 3)]).toEqual(['Qual 12', 'Playoff 5', 'Final 2', 'QF 2-3'])
  })
})

describe('milestones', () => {
  it('adds the defaults once, without touching ones already there', async () => {
    expect(await addDefaultMilestones(event, null)).toBe(milestoneTemplate.length)
    expect(await addDefaultMilestones(event, null)).toBe(0)
    const items = await listScheduleItems(eventKey)
    expect(items.map((i) => i.id).sort()).toEqual((await defaultMilestoneIds(eventKey)).sort())
    const starts = Object.fromEntries(items.map((i) => [i.title, i.start_at]))
    expect(starts['Team arrival / pit load-in']).toBe('2026-10-09T23:00:00.000Z')
    expect(starts['Alliance selection']).toBe('2026-10-11T18:15:00.000Z')

    await deleteScheduleItem(items[0].id)
    expect(await addDefaultMilestones(event, null)).toBe(1)
  })

  it('fits a one-day event', async () => {
    await addDefaultMilestones({ ...event, end_date: event.start_date }, null)
    const days = (await listScheduleItems(eventKey)).map((i) => new Date(i.start_at).getDate())
    expect(new Set(days)).toEqual(new Set([9]))
  })

  const milestone = (title: string, start: string, end: string, phase: any = 'prep') =>
    saveCustomEvent(eventKey, { title, category: 'pit', notes: null, start_at: at(start), end_at: at(end), kind: 'milestone', phase }, null)

  it('swaps two neighbors, each keeping its length', async () => {
    const [a, b] = [await milestone('A', '10:00', '11:00'), await milestone('B', '10:30', '10:45')]
    await swapMilestones(a, b, null)
    const sorted = sortMilestones(await listScheduleItems(eventKey))
    expect(sorted.map((m) => [m.title, m.start_at, m.end_at])).toEqual([
      ['B', at('10:00'), at('10:15')],
      ['A', at('10:30'), at('11:30')]
    ])
  })

  it('knows the phase', async () => {
    const items = [await milestone('A', '10:00', '11:00'), await milestone('B', '12:00', '13:00', 'competition'), await milestone('C', '14:00', '15:00', null)]
    expect(['09:00', '10:30', '11:30', '12:30', '16:00'].map((t) => currentPhase(items, Date.parse(at(t))))).toEqual([null, 'prep', 'prep', 'competition', 'competition'])
    expect(groupByPhase(items).map((g) => g.phase)).toEqual(['prep', 'competition', null])
  })
})

it('refuses events without a title or with a backwards time', async () => {
  const input = { title: 'Lunch', category: 'event' as const, notes: null, start_at: at('12:00'), end_at: at('12:30') }
  await expect(saveCustomEvent(eventKey, { ...input, title: ' ' }, null)).rejects.toThrow('Title is required')
  await expect(saveCustomEvent(eventKey, { ...input, end_at: at('12:00') }, null)).rejects.toThrow('after the start')
  await expect(saveCustomEvent(eventKey, { ...input, start_at: '' }, null)).rejects.toThrow('required')
})

it('checks teams and dates', () => {
  expect(['973', '973b', '0', '97BB', ''].map(isValidTeam)).toEqual([true, true, false, false, false])
  expect(addDays('2026-10-31', 2)).toBe('2026-11-02')
  expect(isValidDateRange('2026-10-09', '2026-10-09')).toBe(true)
  expect(isValidDateRange('2026-10-10', '2026-10-09')).toBe(false)
})
