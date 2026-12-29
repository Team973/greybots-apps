import type { Session } from '@/lib/sessions'
import type { Ticket } from '@/lib/tickets'

let number = 0

export function ticket(over: Partial<Ticket> = {}): Ticket {
  number += 1
  return {
    id: `t${number}`,
    number,
    title: 'Shafts',
    description: '',
    milestone_id: null,
    component_ids: [],
    owner_id: null,
    assignee_ids: [],
    due_date: null,
    status: 'open',
    close_reason: null,
    closed_at: null,
    closed_by: null,
    created_by: null,
    created_at: '2026-10-01T19:00:00Z',
    updated_at: '2026-10-01T19:00:00Z',
    ...over
  }
}

export function session(startsAt: string, over: Partial<Session> = {}): Session {
  return {
    id: startsAt,
    series_id: null,
    title: 'Shop',
    kind: 'shop',
    starts_at: startsAt,
    ends_at: new Date(Date.parse(startsAt) + 3 * 3_600_000).toISOString(),
    notes: '',
    shop_boss: null,
    plan_seeded: false,
    created_at: startsAt,
    ...over
  }
}
