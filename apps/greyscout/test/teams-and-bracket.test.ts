import { describe, expect, it } from 'vitest'
import { buildMatchTeamChoices } from '@/lib/match-schedule'
import {
  championAlliance,
  eliminatedAlliances,
  normalizeAlliances,
  normalizeWinners,
  pruneWinners,
  resolveBracket,
  withWinner
} from '@/lib/playoffs-bracket'
import { hasDividers, layoutFromSaved, layoutFromTierSections, serializeLayout, type LayoutItem } from '@/lib/team-list-layout'
import { compareTeamNumbers, normalizeTeamFields, toTeamNumber, toTeamNumbers } from '@/lib/team-number'

describe('team numbers', () => {
  it('reads every form they arrive in', () => {
    expect([973, '973', ' 973b ', 'frc973B', 'FRC254'].map(toTeamNumber)).toEqual(['973', '973', '973B', '973B', '254'])
  })

  it('refuses what is not one', () => {
    for (const raw of [null, undefined, '', 'frc', '0', '0973', '973BC', '1234567', '9.5', 'none']) expect(toTeamNumber(raw), String(raw)).toBeNull()
  })

  it('sorts by number, then letter', () => {
    expect(['1678', '973B', '254', '973'].sort(compareTeamNumbers)).toEqual(['254', '973', '973B', '1678'])
  })

  it('normalizes lists and rows', () => {
    expect(toTeamNumbers([254, 'x', null, 'frc973b'])).toEqual(['254', '973B'])
    expect(toTeamNumbers('254')).toEqual([])
    expect(normalizeTeamFields([{ red1: 973, name: 'q' }], ['red1', 'blue1'])).toEqual([{ red1: '973', name: 'q' }])
    expect(normalizeTeamFields(null, ['red1'])).toEqual([])
  })
})

it('offers the scheduled teams with their alliance, skipping empty slots', () => {
  const choices = buildMatchTeamChoices({ red1: '973', red2: null, blue3: '254' }, { '973': 'Greybots' })
  expect(choices).toEqual([
    { key: 'none', text: 'Select team...' },
    { key: '973', text: 'Red 1: 973 - Greybots', isBlue: false },
    { key: '254', text: 'Blue 3: 254', isBlue: true }
  ])
})

describe('playoff bracket', () => {
  // The higher seed always wins.
  const chalk = { 1: 1, 2: 4, 3: 2, 4: 3, 5: 5, 6: 6, 7: 1, 8: 2, 9: 4, 10: 3, 11: 1, 12: 3, 13: 2, 14: 1 }

  it('plays a whole double-elimination bracket', () => {
    const resolved = resolveBracket(chalk)
    const pairs = Object.fromEntries(resolved.map((m) => [m.match, [m.redAlliance, m.blueAlliance]]))
    expect(pairs).toEqual({
      1: [1, 8], 2: [4, 5], 3: [2, 7], 4: [3, 6],
      5: [8, 5], 6: [7, 6], 7: [1, 4], 8: [2, 3],
      9: [4, 6], 10: [3, 5], 11: [1, 2], 12: [3, 4], 13: [2, 3], 14: [1, 2]
    })
    expect(championAlliance(resolved)).toBe(1)
    expect([...eliminatedAlliances(resolved)].sort()).toEqual([2, 3, 4, 5, 6, 7, 8])
  })

  it('knocks nobody out in the first round', () => {
    expect(eliminatedAlliances(resolveBracket({ 1: 1, 2: 4, 3: 2, 4: 3 })).size).toBe(0)
  })

  it('drops later results that a correction makes impossible, and keeps the rest', () => {
    const corrected = withWinner(chalk, 1, 8)
    expect(corrected[1]).toBe(8)
    expect(corrected[7]).toBeUndefined() // Alliance 1 isn't in it any more.
    expect(corrected[14]).toBeUndefined()
    expect(corrected[8]).toBe(2)
    expect(chalk[1]).toBe(1)
  })

  it('clears a result that is picked again', () => {
    expect(withWinner({ 1: 1 }, 1, 1)).toEqual({})
  })

  it('ignores winners that are not in the match', () => {
    expect(pruneWinners({ 1: 5, 7: 1 })).toEqual({})
  })

  it('cleans up stored data', () => {
    expect(normalizeWinners({ '1': '8', x: 1, '2': 'y' })).toEqual({ 1: 8 })
    expect(normalizeWinners(null)).toEqual({})
    const alliances = normalizeAlliances([[973, 'frc254', 'x', 1, 2, 3], 'bad'])
    expect(alliances).toHaveLength(8)
    expect(alliances[0]).toEqual(['973', '254', '1', '2'])
    expect(alliances[1]).toEqual([])
    expect(normalizeAlliances(null)).toHaveLength(8)
  })
})

describe('team pick list layout', () => {
  const text = (items: LayoutItem[]) => items.map((i) => (i.kind === 'team' ? i.team : `[${i.label}]`))
  const dividers = [
    { id: 'b', label: 'Second', position: 2 },
    { id: 'a', label: 'First', position: 0 }
  ]

  it('survives a save and reload', () => {
    const layout = layoutFromSaved(['254', '973', '1678'], dividers, ['254', '973', '1678', '971'])
    expect(text(layout.ranked)).toEqual(['[First]', '254', '973', '[Second]', '1678'])
    expect(text(layout.unranked)).toEqual(['971'])
    expect(serializeLayout(layout.ranked)).toEqual({
      teamNumbers: ['254', '973', '1678'],
      dividers: [{ id: 'a', label: 'First', position: 0 }, { id: 'b', label: 'Second', position: 2 }]
    })
  })

  it('keeps dividers above the same teams when a team has left the event', () => {
    expect(text(layoutFromSaved(['254', '973', '1678'], dividers, ['973', '1678']).ranked)).toEqual(['[First]', '973', '[Second]', '1678'])
  })

  it("keeps every ranked team when the event's teams didn't load", () => {
    expect(text(layoutFromSaved(['254', '973'], [], []).ranked)).toEqual(['254', '973'])
  })

  it('ranks a repeated team once', () => {
    expect(text(layoutFromSaved(['254', '254'], null, ['254']).ranked)).toEqual(['254'])
  })

  it('turns non-empty tiers into dividers', () => {
    const layout = layoutFromTierSections({ S: ['254'], A: [], B: ['973'] } as never, ['254', '973', '971'])
    expect(text(layout.ranked)).toEqual(['[S]', '254', '[B]', '973'])
    expect(text(layout.unranked)).toEqual(['971'])
  })

  it('knows which rows use dividers', () => {
    expect([{ dividers: [] }, { dividers: null }, {}, null].map((r) => hasDividers(r))).toEqual([true, false, false, false])
  })
})
