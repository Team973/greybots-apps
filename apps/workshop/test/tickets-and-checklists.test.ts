import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fake } from '@testing/fake-supabase'
import { canAssign, canChangeOwner, canRemove, canTick, openStepsFor, progress, saveTemplate, type FullChecklist } from '@/lib/checklists'
import { applyBulk, bulkChange } from '@/lib/bulk'
import { searchOptions } from '@/lib/search'
import { chartTickets } from '@/lib/dashboard'
import { boardOrder, createTicket, fetchTickets, isOverdue, stageChoicesFor, statusText, ticketMatches, updateTicketFields } from '@/lib/tickets'
import { ticket } from './factories'

beforeEach(() => vi.useFakeTimers({ now: new Date('2026-10-14T12:00:00-07:00'), toFake: ['Date'] }))

describe('ticket stages', () => {
  const observer = { isMember: false, isLead: false }
  const member = { isMember: true, isLead: false }
  const lead = { isMember: true, isLead: true }
  const stages = (status: any, role: any) => stageChoicesFor({ status }, role).map((c) => c.to)

  it('lets members move open tickets, and only leads close and reopen', () => {
    expect(stages('open', observer)).toEqual([])
    expect(stages('open', member)).toEqual(['in_progress'])
    expect(stages('in_progress', member)).toEqual(['open', 'overdue'])
    expect(stages('closed', member)).toEqual([])
    expect(stages('in_progress', lead)).toEqual(['open', 'overdue', 'closed'])
    expect(stages('closed', lead)).toEqual(['open'])
  })

  it('names a closed ticket by why it was closed', () => {
    expect(statusText({ status: 'closed', close_reason: 'wont_do' })).toBe("Won't do")
    expect(statusText({ status: 'open', close_reason: null })).toBe('To do')
  })

  it('is overdue the day after it was due, until closed', () => {
    expect(isOverdue({ status: 'open', due_date: '2026-10-13' })).toBe(true)
    expect(isOverdue({ status: 'open', due_date: '2026-10-14' })).toBe(false)
    expect(isOverdue({ status: 'closed', due_date: '2026-10-13' })).toBe(false)
    expect(isOverdue({ status: 'open', due_date: null })).toBe(false)
  })
})

describe('finding tickets', () => {
  const all = { milestone: '', component: '', person: '', search: '' }
  const t = ticket({ number: 42, title: 'Intake Shafts', description: 'lathe', milestone_id: 'm1', component_ids: ['c1'], owner_id: 'u1', assignee_ids: ['u2'] })

  it('filters by milestone, component, and person', () => {
    expect(ticketMatches(t, all)).toBe(true)
    expect(ticketMatches(t, { ...all, milestone: 'm1', component: 'c1', person: 'u2' })).toBe(true)
    expect(ticketMatches(t, { ...all, milestone: 'none' })).toBe(false)
    expect(ticketMatches(ticket(), { ...all, milestone: 'none', person: 'unassigned' })).toBe(true)
    expect(ticketMatches(t, { ...all, component: 'c2' })).toBe(false)
    expect(ticketMatches(t, { ...all, person: 'u3' })).toBe(false)
    expect(ticketMatches(t, { ...all, person: 'unassigned' })).toBe(false)
  })

  it('searches for every word, anywhere', () => {
    expect(ticketMatches(t, { ...all, search: ' LATHE intake #42 ' })).toBe(true)
    expect(ticketMatches(t, { ...all, search: 'intake gears' })).toBe(false)
  })

  it('orders the board by due date, then age; closed ones by when', () => {
    const [undated, later, sooner, older] = [ticket({ number: 1 }), ticket({ number: 2, due_date: '2026-11-01' }), ticket({ number: 4, due_date: '2026-10-20' }), ticket({ number: 3, due_date: '2026-10-20' })]
    expect([undated, later, sooner, older].sort(boardOrder).map((x) => x.number)).toEqual([3, 4, 2, 1])
    const shut = (n: number, closed_at: string) => ticket({ number: n, status: 'closed', closed_at })
    expect([shut(1, '2026-10-01'), shut(2, '2026-10-05')].sort(boardOrder).map((x) => x.number)).toEqual([2, 1])
  })

  it("matches a chart's milestones and components", () => {
    const tickets = [t, ticket({ milestone_id: 'm1' }), ticket()]
    expect(chartTickets(tickets, { milestone_ids: [], component_ids: [] })).toHaveLength(3)
    expect(chartTickets(tickets, { milestone_ids: ['m1'], component_ids: [] })).toHaveLength(2)
    expect(chartTickets(tickets, { milestone_ids: ['m1'], component_ids: ['c1', 'c9'] })).toEqual([t])
  })

  it('asks for open tickets unless told otherwise', async () => {
    await fetchTickets()
    await fetchTickets({ status: 'closed', involving: 'u1' })
    expect(fake.requests[0].op('neq')).toEqual(['status', 'closed'])
    expect(fake.requests[1].op('eq')).toEqual(['status', 'closed'])
    expect(fake.requests[1].op('or')).toEqual(['owner_id.eq.u1,assignee_ids.cs.{u1}'])
  })
})

describe('changing several tickets', () => {
  const t = ticket({ milestone_id: 'm1', owner_id: 'ada', assignee_ids: ['ada'], component_ids: ['c1'] })

  it('changes one thing, and only if it would', () => {
    expect(bulkChange(t, 'milestone', 'm2')).toEqual({ milestone_id: 'm2' })
    expect(bulkChange(t, 'milestone', '')).toEqual({ milestone_id: null })
    expect(bulkChange(t, 'owner', 'ada')).toBeNull()
    expect(bulkChange(t, 'addAssignee', 'bo')).toEqual({ assignee_ids: ['ada', 'bo'] })
    expect(bulkChange(t, 'addAssignee', 'ada')).toBeNull()
    expect(bulkChange(t, 'removeAssignee', 'ada')).toEqual({ assignee_ids: [] })
    expect(bulkChange(t, 'addComponent', 'c2')).toEqual({ component_ids: ['c1', 'c2'] })
    expect(bulkChange(t, 'removeComponent', 'c2')).toBeNull()
    expect(bulkChange(t, 'due', '')).toBeNull()
  })

  it('moves tickets only to stages they can go to, and never closes them', () => {
    expect(bulkChange(t, 'stage', 'in_progress')).toEqual({ status: 'in_progress' })
    expect(bulkChange(t, 'stage', 'overdue')).toBeNull()
    expect(bulkChange(t, 'stage', 'closed')).toBeNull()
  })

  it('changes only the milestone of a closed one', () => {
    const closed = { ...t, status: 'closed' as const }
    expect(bulkChange(closed, 'milestone', 'm2')).toEqual({ milestone_id: 'm2' })
    expect(bulkChange(closed, 'owner', 'bo')).toBeNull()
    expect(bulkChange(closed, 'stage', 'open')).toBeNull()
  })

  it('starts from the tickets as they are now, a request per different change', async () => {
    const now = [ticket({ id: 'a' }), ticket({ id: 'b' }), ticket({ id: 'c', assignee_ids: ['cy'] }), ticket({ id: 'd', assignee_ids: ['bo'] })]
    fake.respond = (r) => ({ data: r.has('update') ? (r.op('in')![1] as string[]).map((id) => ({ id })) : now })
    expect(await applyBulk(['a', 'b', 'c', 'd'], 'addAssignee', 'bo')).toHaveLength(3)
    expect(fake.requests.filter((r) => r.has('update')).map((r) => [r.op('update')![0], r.op('in')![1]])).toEqual([
      [{ assignee_ids: ['bo'] }, ['a', 'b']],
      [{ assignee_ids: ['cy', 'bo'] }, ['c']]
    ])
  })
})

describe('search boxes', () => {
  const options = ['Drivetrain', 'Code: autos', 'Autonomous', 'Pit cart'].map((name) => ({ id: name, name }))
  const found = (q: string) => searchOptions(options, q).map((o) => o.name)

  it('finds options by any part of the name, words starting with it first', () => {
    expect(found(' ')).toHaveLength(4)
    expect(found('AUTO')).toEqual(['Code: autos', 'Autonomous'])
    expect(found('tr')).toEqual(['Drivetrain'])
    expect(found('art')).toEqual(['Pit cart'])
    expect(found('zzz')).toEqual([])
  })
})

describe('saving tickets', () => {
  it('sends only the fields that changed', async () => {
    await updateTicketFields(ticket({ id: 'x', description: 'keep' }), { title: ' New ', due_date: '' })
    expect(fake.requests[0].op('update')).toEqual([{ title: 'New', due_date: null }])
    expect(fake.requests[0].op('eq')).toEqual(['id', 'x'])
  })

  it('needs a title', async () => {
    await expect(createTicket({ ...ticket(), title: '  ', status: 'open' })).rejects.toThrow('Give the ticket a title.')
    await expect(updateTicketFields(ticket(), { title: '' })).rejects.toThrow('Give the ticket a title.')
    expect(fake.requests).toHaveLength(0)
  })
})

describe('checklists', () => {
  const step = (over = {}) => ({ id: 's', checklist_id: 'c', title: '', details: '', sort_order: 0, assignee_id: null as string | null, completed_at: null as string | null, completed_by: null, ...over })
  const list = (over = {}) => ({ id: 'c', owner_id: 'owner', signed_off_at: null as string | null, steps: [step()], ...over }) as FullChecklist
  const actor = (userId: string, role = 'member') => ({ userId, isMember: role !== 'observer', isLead: role === 'lead' || role === 'admin', isAdmin: role === 'admin' })

  it("lets a step's assignee, the owner, or an admin tick it", () => {
    const mine = step({ assignee_id: 'ada' })
    expect(canTick(list(), mine, actor('ada'))).toBe(true)
    expect(canTick(list(), mine, actor('owner'))).toBe(true)
    expect(canTick(list(), mine, actor('other', 'admin'))).toBe(true)
    expect(canTick(list(), mine, actor('other', 'lead'))).toBe(false)
    expect(canTick(list(), mine, actor('ada', 'observer'))).toBe(false)
  })

  it('lets the owner hand out steps, and leads change the owner or remove it', () => {
    expect(canAssign(list(), actor('owner'))).toBe(true)
    expect(canAssign(list(), actor('other', 'lead'))).toBe(false)
    for (const can of [canChangeOwner, canRemove]) {
      expect(can(list(), actor('other', 'lead'))).toBe(true)
      expect(can(list(), actor('owner'))).toBe(false)
    }
  })

  it('freezes once signed off', () => {
    const signed = list({ signed_off_at: '2026-10-14' })
    const admin = actor('x', 'admin')
    expect([canTick(signed, step(), admin), canAssign(signed, admin), canChangeOwner(signed, admin), canRemove(signed, admin)]).toEqual([false, false, false, false])
  })

  it('tracks progress', () => {
    const half = list({ steps: [step({ completed_at: 'x', assignee_id: 'ada' }), step({ assignee_id: 'ada' })] })
    expect(progress(half)).toEqual({ done: 1, total: 2, complete: false })
    expect(progress(list({ steps: [] })).complete).toBe(false)
    expect(openStepsFor(half, 'ada')).toHaveLength(1)
    expect(openStepsFor(half, null)).toEqual([])
  })

  it('cleans up a template before saving, and refuses a bad one', async () => {
    const blank = { title: ' ', details: '' }
    await saveTemplate(null, ' Teardown ', '', [{ title: ' Lock up ', details: '' }, blank])
    expect(fake.requests[0]).toMatchObject({ kind: 'rpc', args: { p_id: null, p_name: 'Teardown', p_steps: [{ title: 'Lock up', details: '' }] } })
    await expect(saveTemplate(null, '', '', [{ title: 'a', details: '' }])).rejects.toThrow('name')
    await expect(saveTemplate(null, 'A', '', [blank])).rejects.toThrow('at least one step')
    await expect(saveTemplate(null, 'A', '', [{ title: '', details: 'x' }])).rejects.toThrow('needs a title')
  })
})
