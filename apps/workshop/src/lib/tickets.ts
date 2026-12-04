import { supabase } from '@greybots/common/supabase/client';
import { check, unwrap } from './db';
import { today } from './dates';

// Tickets: the shop's units of work. The rules about who can do what live in
// the database (enforce_workshop_ticket in the Workshop migration); the
// helpers here mirror them so the pages only offer what will be accepted.

// Overdue is a stage set by hand (see nextStages); anything not closed is open.
export type TicketStatus = 'open' | 'in_progress' | 'overdue' | 'closed';
export type CloseReason = 'complete' | 'duplicate' | 'wont_do';

export interface Ticket {
    id: string;
    number: number;
    title: string;
    description: string;
    milestone_id: string | null;
    component_ids: string[];
    owner_id: string | null;
    assignee_ids: string[];
    due_date: string | null;
    status: TicketStatus;
    close_reason: CloseReason | null;
    closed_at: string | null;
    closed_by: string | null;
    created_by: string | null;
    created_at: string;
    updated_at: string;
}

// What a person fills in to open or edit a ticket.
export interface TicketDraft {
    title: string;
    description: string;
    milestone_id: string | null;
    component_ids: string[];
    owner_id: string | null;
    assignee_ids: string[];
    due_date: string | null;
    status: Exclude<TicketStatus, 'closed'>;
}

export const statusLabels: Record<TicketStatus, string> = {
    open: 'To do',
    in_progress: 'In progress',
    overdue: 'Overdue',
    closed: 'Closed'
};

// Where a ticket can go from the stage it's in. Closing and reopening need a
// lead or admin (closing also needs a reason, from the close dialog).
export interface StageChoice {
    to: TicketStatus;
    label: string;
}
export function nextStages(status: TicketStatus): StageChoice[] {
    const toDo = { to: 'open' as const, label: statusLabels.open };
    const close = { to: 'closed' as const, label: 'Closed…' };
    switch (status) {
        case 'open':
            return [{ to: 'in_progress', label: statusLabels.in_progress }, close];
        case 'in_progress':
            return [toDo, { to: 'overdue', label: statusLabels.overdue }, close];
        case 'overdue':
            return [toDo, close];
        case 'closed':
            return [{ to: 'open', label: 'Reopen' }];
        default:
            return [];
    }
}

// The stages this person can move a ticket to. Members and above move an
// open ticket between stages; closing (which asks why) and reopening are for
// leads and admins. Observers move nothing.
export function stageChoicesFor(ticket: Pick<Ticket, 'status'>, role: { isMember: boolean; isLead: boolean }): StageChoice[] {
    if (ticket.status === 'closed') return role.isLead ? nextStages('closed') : [];
    if (!role.isMember) return [];
    return nextStages(ticket.status).filter((c) => c.to !== 'closed' || role.isLead);
}

export const closeReasons: { key: CloseReason; label: string; hint: string }[] = [
    { key: 'complete', label: 'Complete', hint: 'The work is done.' },
    { key: 'duplicate', label: 'Duplicate', hint: 'Another ticket covers it.' },
    { key: 'wont_do', label: "Won't do", hint: "It's not happening." }
];

export const closeReasonLabels: Record<CloseReason, string> = {
    complete: 'Complete',
    duplicate: 'Duplicate',
    wont_do: "Won't do"
};

export function statusText(ticket: Pick<Ticket, 'status' | 'close_reason'>): string {
    return ticket.status === 'closed' && ticket.close_reason ? closeReasonLabels[ticket.close_reason] : statusLabels[ticket.status];
}

// Past its estimated completion date (whatever stage it's in, short of closed).
export function isOverdue(ticket: Pick<Ticket, 'status' | 'due_date'>): boolean {
    return ticket.status !== 'closed' && !!ticket.due_date && ticket.due_date < today();
}

// Owner or assignee: someone with a stake in the ticket.
export function isInterested(ticket: Pick<Ticket, 'owner_id' | 'assignee_ids'>, userId: string | null): boolean {
    return !!userId && (ticket.owner_id === userId || ticket.assignee_ids.includes(userId));
}

export function emptyDraft(): TicketDraft {
    return {
        title: '',
        description: '',
        milestone_id: null,
        component_ids: [],
        owner_id: null,
        assignee_ids: [],
        due_date: null,
        status: 'open'
    };
}

export function draftOf(ticket: Ticket): TicketDraft {
    return {
        title: ticket.title,
        description: ticket.description,
        milestone_id: ticket.milestone_id,
        component_ids: [...ticket.component_ids],
        owner_id: ticket.owner_id,
        assignee_ids: [...ticket.assignee_ids],
        due_date: ticket.due_date,
        status: ticket.status === 'closed' ? 'open' : ticket.status
    };
}

// --- Reading ---

export interface TicketFilter {
    status?: 'active' | 'closed' | 'all';
    milestoneId?: string | null;
    // Owned by or assigned to this person.
    involving?: string;
}

export async function fetchTickets(filter: TicketFilter = {}): Promise<Ticket[]> {
    let query = supabase.from('WorkshopTicket').select('*');
    if (filter.status === 'active' || filter.status === undefined) query = query.neq('status', 'closed');
    else if (filter.status === 'closed') query = query.eq('status', 'closed');
    if (filter.milestoneId) query = query.eq('milestone_id', filter.milestoneId);
    if (filter.involving) query = query.or(`owner_id.eq.${filter.involving},assignee_ids.cs.{${filter.involving}}`);
    return unwrap(await query.order('number', { ascending: false })) as Ticket[];
}

// What the board shows: every ticket that isn't closed, and those closed in
// the last `closedDays` days.
export async function fetchBoardTickets(closedDays: number): Promise<Ticket[]> {
    const since = new Date(Date.now() - closedDays * 86_400_000).toISOString();
    return unwrap(await supabase.from('WorkshopTicket').select('*').or(`status.neq.closed,closed_at.gte.${since}`).order('number')) as Ticket[];
}

// How cards sit in a board column (the Board page, a milestone): soonest due
// first (undated after), then oldest; closed ones newest closed first.
export function boardOrder(a: Ticket, b: Ticket): number {
    if (a.status === 'closed') return (b.closed_at ?? '').localeCompare(a.closed_at ?? '');
    if (a.due_date !== b.due_date) return !a.due_date ? 1 : !b.due_date ? -1 : a.due_date.localeCompare(b.due_date);
    return a.number - b.number;
}

// The filters on the ticket list and the board (kept in the URL there).
export interface TicketListFilter {
    // A milestone's id, or 'none' for tickets without one.
    milestone: string;
    component: string;
    // A person's id (owner or assignee), or 'unassigned'.
    person: string;
    // Words that must all appear in the number, title or description.
    search: string;
}

export function ticketMatches(t: Ticket, filter: TicketListFilter): boolean {
    if (filter.milestone === 'none' ? t.milestone_id : filter.milestone && t.milestone_id !== filter.milestone) return false;
    if (filter.component && !t.component_ids.includes(filter.component)) return false;
    if (filter.person === 'unassigned' ? t.owner_id || t.assignee_ids.length : filter.person && !isInterested(t, filter.person)) return false;
    const words = filter.search.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length) {
        const text = `#${t.number} ${t.title} ${t.description}`.toLowerCase();
        if (!words.every((w) => text.includes(w))) return false;
    }
    return true;
}

export async function fetchTicketsByIds(ids: string[]): Promise<Ticket[]> {
    if (ids.length === 0) return [];
    return unwrap(await supabase.from('WorkshopTicket').select('*').in('id', ids)) as Ticket[];
}

export async function fetchTicket(number: number): Promise<Ticket | null> {
    return unwrap(await supabase.from('WorkshopTicket').select('*').eq('number', number).maybeSingle()) as Ticket | null;
}

// --- Writing ---

function fields(draft: TicketDraft) {
    return {
        title: draft.title.trim(),
        description: draft.description.trim(),
        milestone_id: draft.milestone_id || null,
        component_ids: draft.component_ids,
        owner_id: draft.owner_id || null,
        assignee_ids: draft.assignee_ids,
        due_date: draft.due_date || null,
        status: draft.status
    };
}

export async function createTicket(draft: TicketDraft): Promise<Ticket> {
    if (!draft.title.trim()) throw new Error('Give the ticket a title.');
    return unwrap(await supabase.from('WorkshopTicket').insert(fields(draft)).select().single()) as Ticket;
}

// Saves the ticket. Returns it as the database left it.
export async function updateTicket(ticket: Ticket, draft: TicketDraft): Promise<Ticket> {
    if (!draft.title.trim()) throw new Error('Give the ticket a title.');
    return unwrap(await supabase.from('WorkshopTicket').update(fields(draft)).eq('id', ticket.id).select().single()) as Ticket;
}

// Saves some of a ticket's fields (as a ticket page edits them one at a time),
// leaving the rest as they are in the database. Returns it as the database
// left it.
export async function updateTicketFields(ticket: Ticket, changes: Partial<TicketDraft>): Promise<Ticket> {
    if (changes.title !== undefined && !changes.title.trim()) throw new Error('Give the ticket a title.');
    const all = fields({ ...draftOf(ticket), ...changes });
    const update = Object.fromEntries(Object.keys(changes).map((key) => [key, all[key as keyof typeof all]]));
    return unwrap(await supabase.from('WorkshopTicket').update(update).eq('id', ticket.id).select().single()) as Ticket;
}

export async function patchTicket(ticket: Ticket, changes: Partial<Pick<Ticket, 'status' | 'milestone_id'>>): Promise<Ticket> {
    return unwrap(await supabase.from('WorkshopTicket').update(changes).eq('id', ticket.id).select().single()) as Ticket;
}

// Leads and admins only. (The database stamps when and by whom.)
export async function closeTicket(ticket: Ticket, reason: CloseReason): Promise<Ticket> {
    return unwrap(
        await supabase.from('WorkshopTicket').update({ status: 'closed', close_reason: reason }).eq('id', ticket.id).select().single()
    ) as Ticket;
}

// Leads and admins only.
export async function reopenTicket(ticket: Ticket): Promise<Ticket> {
    return unwrap(await supabase.from('WorkshopTicket').update({ status: 'open' }).eq('id', ticket.id).select().single()) as Ticket;
}

export async function moveTickets(ids: string[], milestoneId: string | null): Promise<void> {
    if (ids.length === 0) return;
    check(await supabase.from('WorkshopTicket').update({ milestone_id: milestoneId }).in('id', ids));
}

// --- Stage history ---

// One step in a ticket's history (recorded by the database on every change of
// stage). `backfilled` ones were filled in for tickets from before history was
// kept, so the steps between them are missing.
export interface StageChange {
    id: number;
    ticket_id: string;
    from_status: TicketStatus | null;
    to_status: TicketStatus;
    close_reason: CloseReason | null;
    changed_at: string;
    changed_by: string | null;
    backfilled: boolean;
}

export async function fetchStageHistory(ticketId: string): Promise<StageChange[]> {
    return unwrap(
        await supabase.from('WorkshopTicketStageChange').select('*').eq('ticket_id', ticketId).order('changed_at').order('id')
    ) as StageChange[];
}
