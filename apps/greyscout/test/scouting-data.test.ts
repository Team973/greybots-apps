import { describe, expect, it, vi } from 'vitest'
import { fake } from '@testing/fake-supabase'
import { buildTeamRowSchema } from '@/lib/2026/match-scouting-form'
import { computeAccuracy, computeEventStatistics, computeTeamStatistics } from '@/lib/compute-statistics'
import { deleteScoutData, isNetworkError, parseScoutData, validateForm } from '@/lib/data-submission'
import { computeBasicStats, computeFlagStats, computeInlineStats, computePitStats } from '@/lib/picklist-stats'
import { fetchTeamMatchSummaries } from '@/lib/picklist-query'
import { setCachedTbaStats } from '@/lib/tba-cache'

const component = (schema: any, section: string, key: string) => schema.find((s: any) => s.key === section).components.find((c: any) => c.key === key)

describe('match scouting form', () => {
  it('needs comments, except from leads', () => {
    const schema = buildTeamRowSchema()
    expect(validateForm(schema).valid).toBe(false)
    expect(component(schema, 'postmatch', 'comments').error).toBe(true)
    component(schema, 'postmatch', 'comments').value = 'fast'
    expect(validateForm(schema).valid).toBe(true)
    expect(component(schema, 'postmatch', 'comments').error).toBe(false)
    expect(validateForm(buildTeamRowSchema({ requireComments: false })).valid).toBe(true)
  })

  it('writes the database columns, and reads them back for editing', () => {
    const schema = buildTeamRowSchema()
    component(schema, 'postmatch', 'cards').value = 1
    component(schema, 'postmatch', 'played_defense').value = true
    component(schema, 'postmatch', 'defense_impact').value = 1
    component(schema, 'postmatch', 'comments').value = 'strong'
    const row = parseScoutData(schema, '2026cc')
    expect(row).toEqual({
      event: '2026cc',
      prematch_noshow: false,
      auto_failed: false,
      postmatch_cards: 'yellow',
      postmatch_died: false,
      postmatch_broke: false,
      postmatch_beached: false,
      postmatch_played_defense: true,
      postmatch_defense_impact: 'amazing',
      postmatch_comments: 'strong'
    })
    expect(parseScoutData(buildTeamRowSchema({ existingData: row }), '2026cc')).toEqual(row)
  })

  it('gives every row its own form', () => {
    const first = buildTeamRowSchema()
    component(first, 'auto', 'failed').value = true
    expect(component(buildTeamRowSchema(), 'auto', 'failed').value).toBe(false)
  })
})

describe('form values', () => {
  const parse = (c: any) => parseScoutData([{ key: 'Auto', components: [{ key: 'Fuel', ...c }] }], 'e')

  it('stores each kind of input', () => {
    expect(parse({ type: 'number', value: 4 })).toEqual({ event: 'e', auto_fuel: 4 })
    expect(parse({ type: 'optionswitch', value: false, options: { selected: 'yes', unselected: 'no' } })).toEqual({ event: 'e', auto_fuel: 'no' })
    expect(parse({ type: 'stacked-counters', value: [1, 2], options: { labels: ['Made', 'Missed'] } })).toEqual({ event: 'e', auto_fuel_made: 1, auto_fuel_missed: 2 })
    expect(parse({ type: 'grid-counters', value: [[1, 2]], options: { labels: ['L4'], sections: [{ key: 'Hit' }, { key: 'Miss' }] } })).toEqual({
      event: 'e', auto_fuel_l4_hit: 1, auto_fuel_l4_miss: 2
    })
  })

  it('requires what is required', () => {
    const valid = (c: any) => validateForm([{ components: [{ required: true, ...c }] }]).valid
    expect(valid({ type: 'dropdown', value: 0 })).toBe(false)
    expect(valid({ type: 'dropdown', value: 2 })).toBe(true)
    expect(valid({ type: 'radio', value: 1, defaultValue: 1 })).toBe(false)
    expect(valid({ type: 'number', value: null, defaultValue: null })).toBe(false)
    expect(valid({ type: 'text', value: '', required: false })).toBe(true)
  })
})

describe('submitting', () => {
  it('only queues errors a retry could fix', () => {
    expect(isNetworkError({ message: 'Failed to fetch' })).toBe(true)
    expect(isNetworkError({ message: 'denied', code: '42501' })).toBe(false)
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    expect(isNetworkError({ message: 'denied', code: '42501' })).toBe(true)
  })

  it('reports a delete the database quietly blocked', async () => {
    fake.respond = () => ({ data: [] })
    expect(await deleteScoutData(7, 'MatchData')).toMatchObject({ message: expect.stringContaining('not deleted') })
    expect(fake.requests[0].op('eq')).toEqual(['id', 7])
    fake.respond = () => ({ data: [{ id: 7 }] })
    expect(await deleteScoutData(7, 'MatchData')).toBeNull()
  })
})

describe('statistics', () => {
  it('computes accuracy', () => {
    expect(computeAccuracy(3, 1)).toBe(0.75)
    expect(computeAccuracy(0, 0)).toBe(0)
  })

  it('averages matches, leaving out N/A samples', () => {
    const data = computeTeamStatistics({ '973': { numMatches: 3, matchData: { fuel: [2, 4, 6], climb: [-1, 3], none: [-1], notes: ['x'] } } }, ['notes'], ['climb', 'none'])
    expect(data['973']).toMatchObject({ mean_fuel: 4, min_fuel: 2, max_fuel: 6, mean_climb: 3, mean_none: 0, max_none: 0 })
    expect(data['973'].stddev_fuel).toBeCloseTo(Math.sqrt(8 / 3))
    expect(data['973']).not.toHaveProperty('mean_notes')
  })

  it('ranks teams, best first', () => {
    const stats = computeEventStatistics({ '973': { fuel: 5 }, '254': { fuel: 10 }, '1678': { fuel: 0 } }, [])
    expect(stats.rankings.fuel).toEqual(['254', '973', '1678'])
    expect(stats.distributions.fuel).toMatchObject({ mean: 5, min: 0, max: 10 })
    expect(computeEventStatistics({}, [])).toEqual({})
  })
})

describe('pick list stats', () => {
  it("sums up each team's matches", async () => {
    fake.respond = () => ({
      data: [
        { prematch_team_number: 973, postmatch_broke: true, postmatch_cards: 'red', postmatch_played_defense: true, postmatch_defense_impact: 'amazing' },
        { prematch_team_number: '973', postmatch_cards: 'yellow' },
        { prematch_team_number: '254', postmatch_cards: 'none', prematch_noshow: true },
        { prematch_team_number: null }
      ]
    })
    const summaries = await fetchTeamMatchSummaries('2026cc')
    expect(Object.keys(summaries).sort()).toEqual(['254', '973'])
    expect(summaries['973']).toMatchObject({ matches: 2, brokeCount: 1, defenseCount: 1, amazingDefenseCount: 1, defensePercent: 50, worstCard: 'red' })
    expect(summaries['254']).toMatchObject({ matches: 1, noShowCount: 1, worstCard: null })
    expect(fake.requests[0].op('eq')).toEqual(['event', '2026cc'])
  })

  it('shows the inline chips, flagging trouble', () => {
    setCachedTbaStats('2026cc', { oprs: { '973': 51.26 }, dprs: {} })
    const summary = { matches: 4, defenseCount: 1, amazingDefenseCount: 0, autoFailCount: 2, brokeCount: 0, diedCount: 0, beachedCount: 0, noShowCount: 0 }
    const chips = Object.fromEntries(computeInlineStats('2026cc', '973', summary, { vibe: 2, weight: 114.96 }).map((c: any) => [c.label, c]))
    expect(chips.OPR.value).toBe('51.3')
    expect(chips.DPR).toBeUndefined()
    expect(chips['Auto fail']).toMatchObject({ value: '50%', warn: true })
    expect(chips.Break).toMatchObject({ value: '0%', warn: false })
    expect(chips.Vibe).toMatchObject({ value: '2/5', warn: true })
    expect(chips.Weight.value).toBe('115 lbs')
    expect(computeInlineStats('2026cc', '1', undefined, undefined)).toEqual([{ label: 'Matches', value: '0' }])
  })

  it('summarizes match and pit data', () => {
    const rows = [
      { id: 1, prematch_match_number: 1, auto_fuel: 2, auto_failed: true, postmatch_defense_impact: 'amazing' },
      { id: 2, prematch_match_number: 2, auto_fuel: 5, auto_failed: false, postmatch_defense_impact: 'good' }
    ]
    expect(computeBasicStats(rows)).toEqual([{ label: 'Fuel', avg: '3.5', max: 5 }])
    const flags = Object.fromEntries(computeFlagStats(rows).map((f: any) => [f.label, f.pct]))
    expect(flags).toMatchObject({ 'Auto Fail %': '50', 'Break %': '0', 'Amazing D %': '50' })
    expect(computePitStats(null)).toEqual([])
    expect(computePitStats({ batteries: 0 })).toMatchObject([{ label: 'Batteries', avg: '0' }])
  })
})
