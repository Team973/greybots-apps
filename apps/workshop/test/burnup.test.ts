import { beforeEach, describe, expect, it, vi } from 'vitest'
import { burnup, draftColumns, forecastDraft, forecastDraftProblem, forecastSettings, milestoneProgress } from '@/lib/milestones'
import { session, ticket } from './factories'

// Noon at the shop on Wednesday, October 14.
beforeEach(() => vi.useFakeTimers({ now: new Date('2026-10-14T12:00:00-07:00'), toFake: ['Date'] }))

const at = (day: string, time = '12:00') => new Date(`2026-10-${day}T${time}:00-07:00`).toISOString()
const closed = (day: string, close_reason: 'complete' | 'duplicate' | 'wont_do' = 'complete') => ({ status: 'closed' as const, close_reason, closed_at: at(day) })
const source = { created_at: at('10'), target_date: null }

describe('progress', () => {
  it('leaves out duplicates and work that will not happen', () => {
    const tickets = [ticket(), ticket(closed('12')), ticket(closed('12', 'duplicate')), ticket(closed('12', 'wont_do'))]
    expect(milestoneProgress(tickets)).toEqual({ scope: 2, done: 1, open: 1, fraction: 0.5 })
    expect(milestoneProgress([]).fraction).toBe(0)
  })
})

describe('history', () => {
  it('rebuilds scope and done day by day', () => {
    const tickets = [
      ticket({ created_at: at('10') }),
      ticket({ created_at: at('11'), ...closed('13') }),
      ticket({ created_at: at('11'), ...closed('12', 'duplicate') })
    ]
    expect(burnup(tickets, source, []).points).toEqual([
      { date: '2026-10-10', scope: 1, done: 0 },
      { date: '2026-10-11', scope: 3, done: 0 },
      { date: '2026-10-12', scope: 2, done: 0 },
      { date: '2026-10-13', scope: 2, done: 1 },
      { date: '2026-10-14', scope: 2, done: 1 }
    ])
  })

  it('starts at the first ticket when that came first, in shop time', () => {
    // 11 PM on the 8th at the shop is already the 9th in UTC.
    expect(burnup([ticket({ created_at: at('08', '23:00') })], source, []).points[0].date).toBe('2026-10-08')
  })

  it('forecasts nothing once closed, finished, or empty', () => {
    const plan = { forecast_plan_visible: true, forecast_plan_closed_per_week: 7 }
    expect(burnup([], { ...source, ...plan }, []).forecasts).toEqual([])
    expect(burnup([ticket(closed('12'))], { ...source, ...plan }, []).forecasts).toEqual([])
    expect(burnup([ticket()], { ...source, ...plan, closed_at: at('13') }, []).forecasts).toEqual([])
  })
})

describe('plan forecast', () => {
  const tickets = Array.from({ length: 6 }, () => ticket({ created_at: at('10') }))
  const plan = (closedPerWeek: number | null, opened = 0) =>
    burnup(tickets, { ...source, forecast_plan_visible: true, forecast_plan_closed_per_week: closedPerWeek, forecast_plan_opened_per_week: opened, forecast_sessions_visible: false }, [])

  it('finishes when the closed line catches the scope', () => {
    // 6 left at 3 a week: two weeks. Opening 1 a week as well: three weeks.
    expect(plan(3).forecasts[0].completion).toBe('2026-10-28')
    const growing = plan(3, 1).forecasts[0]
    expect(growing.completion).toBe('2026-11-04')
    expect(growing.points.at(-1)).toEqual({ date: '2026-11-04', scope: 9, done: 9 })
  })

  it('never finishes when tickets open as fast as they close', () => {
    expect(plan(2, 2).forecasts[0]).toMatchObject({ completion: null })
  })

  it('says a rate is needed', () => {
    expect(plan(null)).toMatchObject({ forecasts: [], missing: [{ kind: 'plan' }] })
  })
})

describe('session forecast', () => {
  const evening = (day: string) => session(at(day, '18:00'))
  // Four tickets, one closed in each of the last two sessions.
  const tickets = [
    ticket({ created_at: at('10') }),
    ticket({ created_at: at('10') }),
    ticket({ created_at: at('10'), ...closed('11') }),
    ticket({ created_at: at('10'), ...closed('13') })
  ]

  it('carries the recent pace over the scheduled sessions', () => {
    const { forecasts } = burnup(tickets, source, [evening('11'), evening('13'), evening('15'), evening('20'), evening('22')])
    expect(forecasts).toHaveLength(1)
    expect(forecasts[0]).toMatchObject({ kind: 'sessions', closedRate: 1, openedRate: 0, sessionsUsed: 2, completion: '2026-10-20' })
  })

  it('assumes the same spacing past the end of the schedule', () => {
    const { forecasts } = burnup(tickets, source, [evening('11'), evening('13'), evening('15')])
    expect(forecasts[0].completion).toBe('2026-10-17')
  })

  it('needs a session to go on', () => {
    expect(burnup(tickets, source, [evening('20')])).toMatchObject({ forecasts: [], missing: [{ kind: 'sessions' }] })
  })
})

describe('forecast settings', () => {
  it('has defaults for rows from before they existed', () => {
    expect(forecastSettings({})).toEqual({
      planVisible: false,
      planClosedPerWeek: null,
      planOpenedPerWeek: 0,
      sessionsVisible: true,
      sessions: 4,
      sessionsOpenedAuto: false,
      sessionsOpenedPerSession: 0
    })
  })

  it('saves what the form holds, within limits', () => {
    const draft = forecastDraft({})
    expect(draft.planClosed).toBe('')
    expect(draftColumns({ ...draft, planClosed: '2.5', planOpened: '', sessions: '500' })).toMatchObject({
      forecast_plan_closed_per_week: 2.5,
      forecast_plan_opened_per_week: 0,
      forecast_sessions: 52
    })
    expect(draftColumns(draft).forecast_plan_closed_per_week).toBeNull()
  })

  it('needs a closed rate to show the plan', () => {
    const draft = { ...forecastDraft({}), planVisible: true }
    expect(forecastDraftProblem(draft)).toMatch(/closed a week/)
    expect(forecastDraftProblem({ ...draft, planClosed: 0 })).toBeNull()
  })
})
