import { beforeEach, describe, expect, it } from 'vitest'
import { checkStep, listAllChecks, listChecks, uncheckStep } from '@/lib/checklists/checks'
import { defaultFlowChecklist, defaultPitSetup, prematchIndex, sequenceMatchLink, stepInput } from '@/lib/checklists/config'
import { buildInstances, matchContext, resolveMatchLink } from '@/lib/checklists/instances'
import { activeStepIndex, bumperSwap } from '@/lib/checklists/smart'
import * as robot from '@/lib/robot-status/robot-status'
import { buildPitStats, formatDuration, histogram, median } from '@/lib/stats/pit-stats'
import { at, eventKey, freshDevice, match, sequence, setTime } from './support'

beforeEach(freshDevice)

const minutes = (n: number) => n * 60_000
const history = () => robot.listStatusHistory(eventKey)
const current = async () => (await history())[0]
const now = async () => robot.statusText(await current())

// A full pit visit: post-match 12:00-12:10, repairs 12:10-12:25, post-match
// again to 12:30, pre-match to 12:45, then off to Qual 2.
async function pitVisit() {
  await robot.robotArrived(eventKey, sequence, 'Ada')
  setTime('12:10')
  await robot.startRepair(eventKey, await current(), 'Ada')
  setTime('12:25')
  await robot.resumeChecklist(eventKey, await current(), 0, sequence, 'Ada')
  setTime('12:30')
  await robot.advanceChecklist(eventKey, await current(), sequence, 'Ada')
  setTime('12:45')
  await robot.advanceChecklist(eventKey, await current(), sequence, 'Ada')
  setTime('12:50')
  await robot.markDeparted(eventKey, `${eventKey}_qm2`, 'Ada')
}

describe('the pit flow', () => {
  it('runs arrival, checklists, repairs, ready, and away in one visit', async () => {
    await pitVisit()
    const log = (await history()).reverse()
    expect(log.map(robot.statusText)).toEqual([
      'Pending Post-match',
      'Repair in progress (from Post-match)',
      'Pending Post-match',
      'Pending Pre-match',
      'Robot Ready',
      'Away'
    ])
    expect(new Set(log.slice(0, 5).map((e) => e.run_id)).size).toBe(1)
  })

  it("doesn't skip a checklist when two devices finish it at once", async () => {
    const entry = await robot.robotArrived(eventKey, sequence, 'Ada')
    setTime('12:01')
    expect(await robot.advanceChecklist(eventKey, entry, sequence, 'Ada')).not.toBeNull()
    expect(await robot.advanceChecklist(eventKey, entry, sequence, 'Grace')).toBeNull()
    expect(await now()).toBe('Pending Pre-match')
  })

  it('goes straight to ready without checklists', async () => {
    await robot.robotArrived(eventKey, { checklists: [] }, null)
    expect(await now()).toBe('Robot Ready')
  })

  it('returns from a break to exactly where it was', async () => {
    const before = await robot.robotArrived(eventKey, sequence, null)
    setTime('12:01')
    await robot.startBreak(eventKey, before, null)
    setTime('12:30')
    await robot.resumePrevious(eventKey, await current(), null)
    expect(await current()).toMatchObject({ status: 'pending', run_id: before.run_id, checklist_index: 0, pending_label: 'Post-match' })
  })

  it('ends the day after its checklist, and starts the next at pre-match', async () => {
    const list = (id: 'start_of_day' | 'end_of_day') => defaultFlowChecklist(id, [])
    const closing = await robot.startEndOfDay(eventKey, list('end_of_day'), null)
    expect(robot.canEndDay(closing, 'pending')).toBe(false)
    setTime('18:00')
    await robot.endDay(eventKey, closing, null)
    expect(await now()).toBe('Day ended')
    setTime('19:00')
    const opening = await robot.startDay(eventKey, list('start_of_day'), sequence, null)
    expect(robot.flowChecklistOf(opening)).toBe('start_of_day')
    setTime('19:30')
    await robot.returnFromPractice(eventKey, sequence, null)
    expect(await now()).toBe('Pending Pre-match')
  })

  it('offers practice only once post-match is clear', async () => {
    const post = await robot.robotArrived(eventKey, sequence, null)
    expect(robot.canGoToPractice(post, 'pending', sequence)).toBe(false)
    expect(robot.canGoToPractice({ ...post, checklist_index: 1 }, 'pending', sequence)).toBe(true)
    expect(robot.canGoToPractice({ ...post, checklist_id: 'end_of_day', checklist_index: 1 }, 'pending', sequence)).toBe(false)
    expect(robot.canGoToPractice(null, 'ready', sequence)).toBe(true)
    expect(robot.canGoToPractice(post, 'repair', sequence)).toBe(false)
  })
})

describe('the robot coming back', () => {
  const played = match(2, '13:00')

  it('is inbound once its match is over, with nobody pressing anything', async () => {
    const away = await robot.markDeparted(eventKey, played.match_key, null)
    const status = (time: string, matches = [played]) => robot.effectiveStatus(away, matches, Date.parse(at(time)))
    expect(status('13:07').status).toBe('away')
    expect(status('13:08')).toMatchObject({ status: 'inbound', autoInbound: true, since: at('13:08') })
    expect(status('14:00', []).status).toBe('away')

    const times = { published: null, estimated: at('13:00'), source: 'published' as const, actualStart: null, completed: at('13:05'), completedSource: 'tba' as const }
    expect(status('13:04', [{ ...played, times }]).status).toBe('away')
    expect(status('13:06', [{ ...played, times }])).toMatchObject({ status: 'inbound', since: at('13:05') })
  })

  it('is expected in when nothing has been recorded', () => {
    expect(robot.effectiveStatus(null, [], 0).status).toBe('inbound')
  })
})

describe('checklist steps', () => {
  const [, pre] = sequence.checklists
  const matches = (next: 'red' | 'blue') => [match(1, '11:00', { alliance: 'red' }), match(2, '13:00', { alliance: next })]
  const context = (next: 'red' | 'blue') => ({ matches: matches(next), now: Date.parse(at('12:00')) })

  it('checks and unchecks, once per step per run', async () => {
    await checkStep(eventKey, 'run', pre, pre.steps[0], 'Ada', { value: ' 7 ' })
    await checkStep(eventKey, 'run', pre, pre.steps[0], 'Grace', { value: '8' })
    await checkStep(eventKey, 'other', pre, pre.steps[0], 'Ada')
    expect(await listChecks(eventKey, 'run')).toMatchObject([{ value: '8', completed_by_name: 'Grace' }])
    await uncheckStep('run', pre, pre.steps[0], 'Ada')
    expect(await listChecks(eventKey, 'run')).toMatchObject([{ value: null, completed_at: null }])
    expect(await listAllChecks(eventKey)).toHaveLength(2)
  })

  it('swaps bumpers only when the color changes', async () => {
    expect(bumperSwap(matches('blue'), Date.parse(at('12:00')))).toMatchObject({ needed: true, reason: 'red → blue for Qual 2' })
    expect(bumperSwap(matches('red'), Date.parse(at('12:00'))).needed).toBe(false)
    expect(bumperSwap(matches('red'), Date.parse(at('10:00'))).needed).toBeNull()
    expect(bumperSwap(matches('red'), Date.parse(at('14:00'))).needed).toBeNull()

    await checkStep(eventKey, 'run', pre, pre.steps[0], null)
    const checks = await listChecks(eventKey, 'run')
    expect(activeStepIndex(checks, pre, context('blue'))).toBe(1)
    expect(activeStepIndex(checks, pre, context('red'))).toBe(2)
  })

  it('files each checklist under its match', () => {
    const ctx = matchContext(matches('red'), Date.parse(at('12:00')))
    expect(resolveMatchLink('last', ctx).label).toBe('Qual 1')
    expect(resolveMatchLink('next', ctx).label).toBe('Qual 2')
    expect(resolveMatchLink('between', ctx)).toEqual({ label: 'Qual 1 → Qual 2', matchKey: `${eventKey}_qm2` })
    expect(resolveMatchLink('none', ctx)).toEqual({ label: null, matchKey: null })
    expect([0, 1].map((i) => sequenceMatchLink(sequence, i))).toEqual(['last', 'next'])
  })

  it('treats the last checklist as pre-match when none is marked', () => {
    expect(prematchIndex({ checklists: sequence.checklists.map((c) => ({ ...c, prematch: false })) })).toBe(1)
    expect(defaultPitSetup().sequence.checklists.map((c) => c.name)).toEqual(['Post-match', 'Pre-match'])
    expect(stepInput({ ...pre.steps[0], title: 'Record battery number' })).toBe('battery')
  })
})

describe('pit stats', () => {
  it('times a turnaround by stage', async () => {
    await pitVisit()
    const stats = buildPitStats(await history(), [], sequence, [match(2, '13:00')])
    expect(stats.turnarounds).toHaveLength(1)
    expect(stats.turnarounds[0]).toMatchObject({
      post: minutes(15),
      repair: minutes(15),
      pre: minutes(15),
      total: minutes(45),
      withoutRepairs: minutes(30),
      startedAt: at('12:00'),
      readyAt: at('12:45'),
      matchTitle: 'Qual 2'
    })
    expect(stats.checklists.map((c) => [c.name, c.samples.map((s) => s.ms)])).toEqual([
      ['Post-match', [minutes(15)]],
      ['Pre-match', [minutes(15)]]
    ])
  })

  it("doesn't blame a repair on the step after it", async () => {
    await pitVisit()
    const [post] = sequence.checklists
    const run = (await history())[1].run_id!
    setTime('12:05')
    await checkStep(eventKey, run, post, post.steps[0], null)
    setTime('12:30')
    await checkStep(eventKey, run, post, post.steps[1], null)
    const { steps } = buildPitStats(await history(), await listAllChecks(eventKey), sequence, [])
    expect(Object.fromEntries(steps.map((s) => [s.step, s.samples]))).toEqual({ inspect: [minutes(5)], logs: [minutes(10)] })
  })

  it('leaves out breaks and visits that are not finished', async () => {
    await robot.robotArrived(eventKey, sequence, null)
    setTime('12:10')
    await robot.startBreak(eventKey, await current(), null)
    setTime('13:10')
    await robot.resumePrevious(eventKey, await current(), null)
    expect(buildPitStats(await history(), [], sequence, []).turnarounds).toEqual([])
    setTime('13:15')
    await robot.setStatusManually(eventKey, 'ready', { sequence, matchKey: null }, null)
    expect(buildPitStats(await history(), [], sequence, []).turnarounds).toMatchObject([{ total: minutes(15) }])
  })

  it('rebuilds the checklist history from the log', async () => {
    const entry = await robot.robotArrived(eventKey, sequence, 'Ada')
    const [post] = sequence.checklists
    setTime('12:04')
    await checkStep(eventKey, entry.run_id!, post, post.steps[0], 'Ada', { matchKey: `${eventKey}_qm1` })
    expect(buildInstances(await listAllChecks(eventKey), [], await history(), [match(1, '11:00')])).toMatchObject([
      { name: 'Post-match', label: 'Qual 1', kind: 'flow', startedAt: at('12:00'), startedBy: 'Ada', completedAt: at('12:04') }
    ])
  })

  it('summarizes numbers', () => {
    expect(median([3, 1, 2])).toBe(2)
    expect(median([4, 1, 2, 3])).toBe(2.5)
    expect([45_000, minutes(12) + 5000, minutes(12), minutes(65)].map(formatDuration)).toEqual(['45s', '12m 05s', '12m', '1h 05m'])
    const bins = histogram([1, 4, 6, 12].map(minutes))
    expect(bins.map((b) => [b.label, b.count])).toEqual([
      ['0m–2m', 1], ['2m–4m', 0], ['4m–6m', 1], ['6m–8m', 1], ['8m–10m', 0], ['10m–12m', 0], ['12m–14m', 1]
    ])
    expect(histogram([])).toEqual([])
  })
})
