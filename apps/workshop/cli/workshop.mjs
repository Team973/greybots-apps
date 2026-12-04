#!/usr/bin/env node
// The Workshop CLI: open a batch of tickets (and look things up) from a
// terminal instead of filling in the New ticket dialog once per ticket.
// Run it from the repo root with `npm run workshop -- <command>`; `help`
// lists the commands. See apps/workshop/README.md.
//
// It signs in as you, with your greybots-apps account, so the database's
// rules apply exactly as they do in the app (members and above open tickets,
// and each ticket records you as its creator). The session is kept in
// ~/.greybots/workshop-cli-session.json until `logout`.

import { createClient } from '@supabase/supabase-js';
import { parseArgs } from 'node:util';
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { parseTitles, resolveByName, parseDate, parseStatus, table } from './lib.mjs';

// The same project and publishable key as packages/common/src/supabase/client.ts
// (a test checks they match). That file is TypeScript, so plain Node can't
// import it.
export const supabaseUrl = 'https://rqezalinpkjjckztwgmj.supabase.co';
export const supabasePublicKey = 'sb_publishable_EXHZUoCVfKAZlBWDladlEQ_DSqHcT4X';
const appUrl = 'https://greybots-workshop.vercel.app';
const sessionFile = join(homedir(), '.greybots', 'workshop-cli-session.json');

const roleRank = { deactivated: -2, pending: -1, observer: 0, member: 1, lead: 2, admin: 3 };
const stageLabels = { open: 'To do', in_progress: 'In progress', overdue: 'Overdue', closed: 'Closed' };

const help = `Workshop CLI

Usage: npm run workshop -- <command> [options]

  login [--email you@example.com]   Sign in (asks for your password once; stays signed in)
  logout                            Sign out and forget the session
  whoami                            Who you're signed in as, and your Workshop role

  tickets create [TITLE...] [options]
      Opens one ticket per title. Titles come from the arguments, from
      --file (one per line; "- " bullets and "1. " numbering are dropped),
      or both. Every ticket gets the same fields:
      --file PATH         Titles from a file, or "-" for stdin
      --prefix TEXT       Put in front of every title, e.g. "Inventory: "
      --description TEXT  Description (what done looks like)
      --milestone NAME    Milestone (open ones only)
      --owner NAME        Owner, responsible for it getting done
      --assignee NAME     Someone doing the work (repeat for more)
      --component NAME    Component (repeat for more)
      --due YYYY-MM-DD    Estimated completion
      --status STAGE      open (To do, the default) or in_progress
      --dry-run           Show what would be opened, and stop
      -y, --yes           Don't ask before opening them

  tickets list [--status active|closed|all] [--milestone NAME]
               [--person NAME] [--component NAME] [--search TEXT]
      Tickets, newest first (open ones unless --status says otherwise).
      --person matches the owner or an assignee.

  people | milestones | components
      What names can be used above.

Names match ignoring case, and a unique part of a name is enough
("caden" works if there's only one Caden).

Example:
  npm run workshop -- tickets create --prefix "Inventory: " \\
    --milestone "Season Preparation" --owner "Caden Jenkins" --component Assembly \\
    --description "Success criteria: inventory updated in the inventory document" \\
    shafts belts wire gears "bespoke parts (nutstrip, bearing blocks, etc)"
`;

// --- Session storage: a small JSON file in the home directory ---

function readStore() {
    try {
        return JSON.parse(readFileSync(sessionFile, 'utf8'));
    } catch {
        return {};
    }
}

function writeStore(store) {
    mkdirSync(join(homedir(), '.greybots'), { recursive: true });
    // It holds a refresh token, so only you can read it (where the OS allows).
    writeFileSync(sessionFile, JSON.stringify(store, null, 2), { mode: 0o600 });
}

const fileStorage = {
    getItem: (key) => readStore()[key] ?? null,
    setItem: (key, value) => writeStore({ ...readStore(), [key]: value }),
    removeItem: (key) => {
        const store = readStore();
        delete store[key];
        if (Object.keys(store).length) writeStore(store);
        else if (existsSync(sessionFile)) rmSync(sessionFile);
    }
};

function client() {
    return createClient(supabaseUrl, supabasePublicKey, {
        auth: { storage: fileStorage, persistSession: true, autoRefreshToken: false, detectSessionInUrl: false }
    });
}

// --- Helpers ---

function unwrap({ data, error }) {
    if (error) throw new Error(error.message);
    return data;
}

async function ask(question) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
        return (await rl.question(question)).trim();
    } finally {
        rl.close();
    }
}

// Reads a password without echoing it, where the terminal lets us.
function askHidden(question) {
    const stdin = process.stdin;
    if (!stdin.isTTY || !stdin.setRawMode) {
        process.stderr.write('(This terminal can\'t hide input, so the password will show as you type.)\n');
        return ask(question);
    }
    return new Promise((resolve) => {
        process.stdout.write(question);
        let text = '';
        stdin.setRawMode(true);
        stdin.resume();
        stdin.setEncoding('utf8');
        const onData = (chunk) => {
            for (const ch of chunk) {
                if (ch === '\r' || ch === '\n') {
                    stdin.setRawMode(false);
                    stdin.pause();
                    stdin.off('data', onData);
                    process.stdout.write('\n');
                    resolve(text);
                    return;
                } else if (ch === '\u0003') {
                    stdin.setRawMode(false);
                    process.stdout.write('\n');
                    process.exit(130);
                } else if (ch === '\u007f' || ch === '\b') {
                    text = text.slice(0, -1);
                } else {
                    text += ch;
                }
            }
        };
        stdin.on('data', onData);
    });
}

// The signed-in person, with their Workshop role. Refreshes the session if
// it has expired.
async function signedIn(db) {
    const { data, error } = await db.auth.getSession();
    if (error || !data.session) throw new Error('Not signed in. Run: npm run workshop -- login');
    const user = data.session.user;
    const row = unwrap(await db.from('User').select('name, workshop_role, deactivated').eq('user_id', user.id).maybeSingle());
    const role = row?.deactivated ? 'deactivated' : row?.workshop_role ?? 'pending';
    return { id: user.id, email: user.email, name: row?.name || user.email, role };
}

async function directory(db) {
    const [people, components, milestones] = await Promise.all([
        db.from('User').select('user_id, name, workshop_role, deactivated').then(unwrap),
        db.from('WorkshopComponent').select('id, name, archived').order('sort_order').order('name').then(unwrap),
        db.from('WorkshopMilestone').select('id, name, target_date, closed_at').order('target_date', { ascending: true, nullsFirst: false }).then(unwrap)
    ]);
    return {
        // Anyone with a Workshop role can be given a ticket, as in the app.
        people: people
            .map((p) => ({ id: p.user_id, name: p.name || 'Unnamed', role: p.deactivated ? 'deactivated' : p.workshop_role ?? 'pending' }))
            .filter((p) => roleRank[p.role] >= roleRank.observer)
            .sort((a, b) => a.name.localeCompare(b.name)),
        components: components.filter((c) => !c.archived),
        milestones: milestones.filter((m) => !m.closed_at),
        allMilestones: milestones,
        allPeople: people
    };
}

function readTitleFile(path) {
    return path === '-' ? readFileSync(0, 'utf8') : readFileSync(path, 'utf8');
}

// --- Commands ---

async function login(args) {
    const { values } = parseArgs({ args, options: { email: { type: 'string' } } });
    const email = values.email || (await ask('Email: '));
    const password = await askHidden('Password: ');
    const db = client();
    const { error } = await db.auth.signInWithPassword({ email, password });
    if (error) throw new Error(`Couldn't sign in: ${error.message}`);
    const me = await signedIn(db);
    console.log(`Signed in as ${me.name} (Workshop role: ${me.role}).`);
    if (roleRank[me.role] < roleRank.member) console.log('Only members and above can open tickets; a lead can change your role on the People page.');
}

async function logout() {
    const db = client();
    await db.auth.signOut({ scope: 'local' }).catch(() => {});
    if (existsSync(sessionFile)) rmSync(sessionFile);
    console.log('Signed out.');
}

async function whoami() {
    const me = await signedIn(client());
    console.log(`${me.name} <${me.email}>, Workshop role: ${me.role}`);
}

async function createTickets(args) {
    const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: {
            file: { type: 'string' },
            prefix: { type: 'string', default: '' },
            description: { type: 'string', default: '' },
            milestone: { type: 'string' },
            owner: { type: 'string' },
            assignee: { type: 'string', multiple: true, default: [] },
            component: { type: 'string', multiple: true, default: [] },
            due: { type: 'string' },
            status: { type: 'string', default: 'open' },
            'dry-run': { type: 'boolean', default: false },
            yes: { type: 'boolean', short: 'y', default: false }
        }
    });

    const titles = [
        ...positionals.map((t) => values.prefix + t.trim()).filter((t) => t.trim() && t !== values.prefix),
        ...(values.file ? parseTitles(readTitleFile(values.file), values.prefix) : [])
    ];
    if (titles.length === 0) throw new Error('No tickets to open. Give titles as arguments or with --file.');
    const status = parseStatus(values.status);
    const due = values.due ? parseDate(values.due) : null;

    const db = client();
    const me = await signedIn(db);
    if (roleRank[me.role] < roleRank.member) {
        throw new Error(`You're a Workshop ${me.role}; only members and above open tickets.`);
    }
    const dir = await directory(db);
    const milestone = values.milestone ? resolveByName('milestone', values.milestone, dir.milestones) : null;
    const owner = values.owner ? resolveByName('person', values.owner, dir.people) : null;
    const assignees = values.assignee.map((name) => resolveByName('person', name, dir.people));
    const components = values.component.map((name) => resolveByName('component', name, dir.components));

    const fields = {
        description: values.description.trim(),
        milestone_id: milestone?.id ?? null,
        component_ids: [...new Set(components.map((c) => c.id))],
        owner_id: owner?.id ?? null,
        assignee_ids: [...new Set(assignees.map((p) => p.id))],
        due_date: due,
        status
    };

    console.log(`${titles.length} ticket${titles.length === 1 ? '' : 's'} to open, as ${me.name}:\n`);
    console.log(titles.map((t) => `  ${t}`).join('\n'));
    console.log('\nEach with:');
    console.log(
        table(
            ['Field', 'Value'],
            [
                ['Description', fields.description || '(none)'],
                ['Milestone', milestone?.name ?? '(none)'],
                ['Owner', owner?.name ?? '(nobody)'],
                ['Assignees', assignees.map((p) => p.name).join(', ') || '(nobody)'],
                ['Components', components.map((c) => c.name).join(', ') || '(none)'],
                ['Due', due ?? '(none)'],
                ['Stage', stageLabels[status]]
            ]
        )
    );

    if (values['dry-run']) {
        console.log('\nDry run: nothing opened.');
        return;
    }
    if (!values.yes) {
        if (!process.stdin.isTTY) throw new Error('Add --yes to open them without being asked (stdin isn\'t a terminal).');
        const answer = await ask(`\nOpen ${titles.length === 1 ? 'it' : `these ${titles.length}`}? [y/N] `);
        if (!/^y(es)?$/i.test(answer)) {
            console.log('Nothing opened.');
            return;
        }
    }

    console.log('');
    let opened = 0;
    // One at a time, so the numbers follow the order given and a failure
    // says exactly which tickets were opened.
    for (const title of titles) {
        try {
            const ticket = unwrap(await db.from('WorkshopTicket').insert({ ...fields, title: title.trim() }).select('number, title').single());
            console.log(`  #${ticket.number}  ${ticket.title}  ${appUrl}/tickets/${ticket.number}`);
            opened++;
        } catch (e) {
            throw new Error(`Opened ${opened} of ${titles.length}; "${title}" failed: ${e.message}`);
        }
    }
    console.log(`\nOpened ${opened} ticket${opened === 1 ? '' : 's'}.`);
}

async function listTickets(args) {
    const { values } = parseArgs({
        args,
        options: {
            status: { type: 'string', default: 'active' },
            milestone: { type: 'string' },
            person: { type: 'string' },
            component: { type: 'string' },
            search: { type: 'string' }
        }
    });
    if (!['active', 'closed', 'all'].includes(values.status)) throw new Error('--status is active, closed or all.');

    const db = client();
    await signedIn(db);
    const dir = await directory(db);
    let query = db.from('WorkshopTicket').select('number, title, status, close_reason, milestone_id, owner_id, due_date');
    if (values.status === 'active') query = query.neq('status', 'closed');
    if (values.status === 'closed') query = query.eq('status', 'closed');
    if (values.milestone) query = query.eq('milestone_id', resolveByName('milestone', values.milestone, dir.allMilestones).id);
    if (values.person) {
        const id = resolveByName('person', values.person, dir.people).id;
        query = query.or(`owner_id.eq.${id},assignee_ids.cs.{${id}}`);
    }
    if (values.component) query = query.contains('component_ids', [resolveByName('component', values.component, dir.components).id]);
    if (values.search) query = query.ilike('title', `%${values.search.replace(/[%_]/g, '\\$&')}%`);
    const tickets = unwrap(await query.order('number', { ascending: false }));

    const milestoneName = Object.fromEntries(dir.allMilestones.map((m) => [m.id, m.name]));
    const personName = Object.fromEntries(dir.allPeople.map((p) => [p.user_id, p.name || 'Unnamed']));
    if (tickets.length === 0) {
        console.log('No tickets.');
        return;
    }
    console.log(
        table(
            ['#', 'Stage', 'Milestone', 'Owner', 'Due', 'Title'],
            tickets.map((t) => [
                t.number,
                t.status === 'closed' && t.close_reason ? `Closed (${t.close_reason.replace('_', ' ')})` : stageLabels[t.status],
                milestoneName[t.milestone_id] ?? '',
                personName[t.owner_id] ?? '',
                t.due_date ?? '',
                t.title
            ])
        )
    );
    console.log(`\n${tickets.length} ticket${tickets.length === 1 ? '' : 's'}.`);
}

async function listDirectory(what) {
    const db = client();
    await signedIn(db);
    const dir = await directory(db);
    if (what === 'people') console.log(table(['Name', 'Workshop role'], dir.people.map((p) => [p.name, p.role])));
    if (what === 'milestones') console.log(table(['Milestone', 'Target'], dir.milestones.map((m) => [m.name, m.target_date ?? ''])));
    if (what === 'components') console.log(table(['Component'], dir.components.map((c) => [c.name])));
}

export async function main(argv) {
    const [command, ...rest] = argv;
    switch (command) {
        case 'login':
            return login(rest);
        case 'logout':
            return logout();
        case 'whoami':
            return whoami();
        case 'tickets': {
            const [sub, ...args] = rest;
            if (sub === 'create') return createTickets(args);
            if (sub === 'list') return listTickets(args);
            throw new Error('Use "tickets create" or "tickets list". Run "help" for the options.');
        }
        case 'people':
        case 'milestones':
        case 'components':
            return listDirectory(command);
        case undefined:
        case 'help':
        case '--help':
        case '-h':
            console.log(help);
            return;
        default:
            throw new Error(`Unknown command "${command}". Run "help" for the commands.`);
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main(process.argv.slice(2)).catch((e) => {
        console.error(`error: ${e.message}`);
        process.exitCode = 1;
    });
}
