import { describe, expect, it } from 'vitest'
import { age, ampHours, amps, bytes, celsius, duration, hex, outcomeText, outcomeTone, volts, wattHours, watts } from '@/lib/format'

describe('measurements', () => {
  it('converts from wire units', () => {
    expect(volts(12_845)).toBe('12.85')
    expect(amps(1500)).toBe('+1.50')
    expect(amps(1500, false)).toBe('1.50')
    expect(amps(-1500)).toBe('-1.50')
    expect(watts(60_250)).toBe('60.3')
    expect(celsius(253)).toBe('25.3')
    expect(ampHours(1_234_567)).toBe('+1.235')
    expect(wattHours(1500)).toBe('1.50')
    expect(hex(10, 3)).toBe('0x00A')
  })

  it('shows a missing value as a dash, and zero as zero', () => {
    for (const format of [volts, amps, watts, celsius, ampHours, wattHours, bytes]) {
      expect(format(null)).toBe('—')
      expect(format(undefined)).toBe('—')
      expect(format(0)).toMatch(/^0/)
    }
    expect(hex(null, 2)).toBe('—')
  })
})

it('describes ages and durations', () => {
  const [s, m, h] = [1000, 60_000, 3_600_000]
  expect([null, 500, 5 * s, 30 * s, 5 * m, 3 * h, 72 * h].map(age)).toEqual(['never', 'just now', '5.0 s ago', '30 s ago', '5 min ago', '3 h ago', '3 d ago'])
  expect([30 * s, 5 * m, 3 * h + 5 * m, 50 * h].map(duration)).toEqual(['30 s', '5 min', '3 h 5 min', '2 d 2 h'])
  expect([512, 2048, 5 * 1024 ** 2, 3 * 1024 ** 3].map(bytes)).toEqual(['512 B', '2.0 KB', '5.0 MB', '3.00 GB'])
})

it('only calls an observed effect good', () => {
  const tones = Object.fromEntries(Object.keys(outcomeText).map((o) => [o, outcomeTone(o)]))
  expect(tones).toEqual({
    pending: 'pending',
    awaiting: 'pending',
    awaiting_visual: 'pending',
    observed: 'ok',
    not_observed: 'bad',
    unconfirmed: 'muted',
    reset_fault: 'bad',
    send_failed: 'bad'
  })
})
