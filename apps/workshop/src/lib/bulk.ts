import { supabase } from '@greybots/common/supabase/client';
import { unwrap } from './db';
import { fetchTicketsByIds, stageChoicesFor, type Ticket, type TicketStatus } from './tickets';

// Changing one thing on several tickets at once (the Tickets page).

export const bulkActionLabels = {
    milestone: 'Set milestone',
    owner: 'Set owner',
    addAssignee: 'Add assignee',
    removeAssignee: 'Remove assignee',
    addComponent: 'Add component',
    removeComponent: 'Remove component',
    due: 'Set estimated completion',
    stage: 'Change stage'
};
export type BulkAction = keyof typeof bulkActionLabels;

type Changes = Partial<Pick<Ticket, 'milestone_id' | 'owner_id' | 'assignee_ids' | 'component_ids' | 'due_date' | 'status'>>;

// What an action changes on one ticket, or null if nothing: it's that way
// already, or the ticket can't change like that (a closed one only changes
// milestone, and stages go in order). `value` is an id, a date, or a stage; ''
// clears the milestone, owner, or date.
export function bulkChange(ticket: Ticket, action: BulkAction, value: string): Changes | null {
    if (action === 'milestone') return ticket.milestone_id === (value || null) ? null : { milestone_id: value || null };
    if (ticket.status === 'closed') return null;
    const { assignee_ids: people, component_ids: components } = ticket;
    switch (action) {
        case 'owner':
            return ticket.owner_id === (value || null) ? null : { owner_id: value || null };
        case 'addAssignee':
            return people.includes(value) ? null : { assignee_ids: [...people, value] };
        case 'removeAssignee':
            return people.includes(value) ? { assignee_ids: people.filter((id) => id !== value) } : null;
        case 'addComponent':
            return components.includes(value) ? null : { component_ids: [...components, value] };
        case 'removeComponent':
            return components.includes(value) ? { component_ids: components.filter((id) => id !== value) } : null;
        case 'due':
            return ticket.due_date === (value || null) ? null : { due_date: value || null };
        case 'stage':
            // Closing asks why, so it's done a ticket at a time.
            return value !== 'closed' && stageChoicesFor(ticket, { isMember: true, isLead: false }).some((c) => c.to === value) ? { status: value as TicketStatus } : null;
    }
}

// Ids per request, to keep its URL short enough.
const batchSize = 100;
function batches<T>(all: T[]): T[][] {
    return Array.from({ length: Math.ceil(all.length / batchSize) }, (_, i) => all.slice(i * batchSize, (i + 1) * batchSize));
}

// Applies an action to these tickets, as they are in the database now (someone
// else may have changed their assignees since this page loaded). Returns the
// ones it changed, as the database left them.
export async function applyBulk(ids: string[], action: BulkAction, value: string): Promise<Ticket[]> {
    const tickets = (await Promise.all(batches(ids).map(fetchTicketsByIds))).flat();
    // Tickets getting the same change go in one request.
    const groups = new Map<string, { changes: Changes; ids: string[] }>();
    for (const ticket of tickets) {
        const changes = bulkChange(ticket, action, value);
        if (!changes) continue;
        const key = JSON.stringify(changes);
        if (!groups.has(key)) groups.set(key, { changes, ids: [] });
        groups.get(key)!.ids.push(ticket.id);
    }
    const changed: Ticket[] = [];
    for (const group of groups.values()) {
        for (const batch of batches(group.ids)) {
            changed.push(...(unwrap(await supabase.from('WorkshopTicket').update(group.changes).in('id', batch).select()) as Ticket[]));
        }
    }
    return changed;
}
