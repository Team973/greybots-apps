import { createPinia, setActivePinia } from 'pinia'
import { vi } from 'vitest'
import type { ChecklistSequence } from '@/lib/checklists/config'
import { db } from '@/lib/db'
import type { MatchInfo, ScheduleItem } from '@/lib/schedule/types'

export const eventKey = '2026cc'

// A fresh device with an empty database, at noon on the event's first day.
export async function freshDevice() {
  setActivePinia(createPinia())
  await Promise.all(db.tables.map((table) => table.clear()))
  // Only the date is faked: the database needs real timers.
  vi.useFakeTimers({ toFake: ['Date'] })
  setTime('12:00')
}

// Today at this local time.
export const at = (time: string) => new Date(`2026-10-10T${time}:00-07:00`).toISOString()
export const setTime = (time: string) => vi.setSystemTime(new Date(at(time)))

export function match(number: number, time: string, info: Partial<MatchInfo> = {}, over: Partial<ScheduleItem> = {}): ScheduleItem {
  return {
    id: `m${number}`,
    event_key: eventKey,
    kind: 'match',
    category: 'match',
    title: `Qual ${number}`,
    notes: null,
    start_at: at(time),
    end_at: new Date(Date.parse(at(time)) + 8 * 60_000).toISOString(),
    match_key: `${eventKey}_qm${number}`,
    match_info: {
      comp_level: 'qm',
      set_number: 1,
      match_number: number,
      alliance: 'red',
      red: ['973'],
      blue: ['254'],
      scheduled_time: at(time),
      predicted_time: null,
      actual_time: null,
      ...info
    },
    updated_by_name: null,
    updated_at: at('08:00'),
    deleted: false,
    _dirty: 0,
    ...over
  }
}

const step = (id: string) => ({ id, title: id, instructions: '', role_ids: [] })
export const sequence: ChecklistSequence = {
  checklists: [
    { id: 'post', name: 'Post-match', steps: [step('inspect'), step('logs')] },
    { id: 'pre', name: 'Pre-match', prematch: true, steps: [step('battery'), { ...step('bumpers'), condition: 'bumper_swap' as const }, step('ready')] }
  ]
}
