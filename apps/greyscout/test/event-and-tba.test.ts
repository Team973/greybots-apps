import { describe, expect, it, vi } from 'vitest'
import { fake } from '@testing/fake-supabase'
import { defaultEventId, eventOverrideKey } from '@/lib/constants'
import { getCurrentEventInfo, setEventOverride } from '@/lib/event-management'
import { loadPreferences, savePreferences } from '@/lib/preferences'
import { getCachedTbaRankings, getTeamTbaStats, refreshTbaRankings, refreshTbaStats } from '@/lib/tba-cache'
import { fetchEventOprDpr, refreshEventData } from '@/lib/tba-query'

const events = [
  { event_id: 'early', name: 'Early', start_date: '2026-03-05', end_date: '2026-03-08' },
  { event_id: 'late', name: 'Late', start_date: '2026-04-02', end_date: '2026-04-05' }
]
const on = (date: string) => vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(new Date(date))

describe('the current event', () => {
  const pick = async (date: string) => {
    on(date)
    fake.respond = () => ({ data: events })
    return (await getCurrentEventInfo()).id
  }

  it('is the one under way, or else the nearest', async () => {
    expect(await pick('2026-03-06T18:00Z')).toBe('early')
    expect(await pick('2026-03-10T18:00Z')).toBe('early')
    expect(await pick('2026-03-30T18:00Z')).toBe('late')
    expect(await pick('2026-12-01T18:00Z')).toBe('late')
  })

  it("falls back to the default when events can't be read", async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    fake.respond = () => ({ error: { message: 'offline' } })
    expect(await getCurrentEventInfo()).toEqual({ id: defaultEventId, name: '' })
  })

  it('is the one picked on this device, while it exists', async () => {
    on('2026-03-06T18:00Z')
    setEventOverride('late')
    fake.respond = (r) => ({ data: r.has('eq') ? events.filter((e) => e.event_id === r.op('eq')![1]) : events })
    expect(await getCurrentEventInfo()).toEqual({ id: 'late', name: 'Late' })
    setEventOverride('gone')
    expect((await getCurrentEventInfo()).id).toBe('early')
    setEventOverride(null)
    expect(localStorage.getItem(eventOverrideKey)).toBeNull()
  })
})

describe('TBA', () => {
  it('keys OPRs by team number, B teams included', async () => {
    fake.respond = () => ({ data: { oprs: { frc973: 50, frc973B: 20, junk: 1 }, dprs: null } })
    expect(await fetchEventOprDpr('2026cc')).toEqual({ oprs: { '973': 50, '973B': 20 }, dprs: {} })
    expect(fake.requests[0]).toMatchObject({ name: 'tba-proxy', args: { action: 'get_oprs', event_id: '2026cc' } })
  })

  it('caches stats and rankings by event', async () => {
    fake.respond = (r: any) => ({
      data: r.args.action === 'get_oprs' ? { oprs: { frc973: 50 }, dprs: { frc973: 0 } } : { rankings: [{ team_number: 'frc973', rank: '3' }, { team_number: null, rank: 1 }] }
    })
    await refreshTbaRankings('2026cc')
    await refreshTbaStats('2026cc')
    expect(getTeamTbaStats('2026cc', '973')).toEqual({ opr: 50, dpr: 0 })
    expect(getTeamTbaStats('2026cc', '254')).toBeNull()
    expect(getTeamTbaStats('other', '973')).toBeNull()
    expect(getCachedTbaRankings('2026cc').ranks).toEqual({ '973': 3 })
  })

  it("passes on the function's own error message", async () => {
    fake.respond = () => ({ error: { message: 'non-2xx', context: { json: async () => ({ error: 'Leads only' }) } } as never })
    expect(await refreshEventData('2026cc')).toEqual({ teamCount: 0, removedTeams: [], matchCount: 0, error: { message: 'Leads only' } })
    await expect(fetchEventOprDpr('2026cc')).rejects.toThrow('Leads only')
  })
})

it('remembers preferences, ignoring ones it does not know', () => {
  expect(savePreferences({ allianceEntry: 'type' })).toEqual({ allianceEntry: 'type', alliancePoolOrder: 'tba' })
  expect(loadPreferences().allianceEntry).toBe('type')
  savePreferences({ alliancePoolOrder: 'bogus' as never })
  expect(loadPreferences()).toEqual({ allianceEntry: 'type', alliancePoolOrder: 'tba' })
  localStorage.setItem(localStorage.key(0)!, '{broken')
  expect(loadPreferences()).toEqual({ allianceEntry: 'drag', alliancePoolOrder: 'tba' })
})
