// The parts of the Workshop CLI that don't talk to the database, kept apart
// so they can be tested (lib.test.mjs).

// A list of tickets to open, one title per line, as pasted from notes or a
// chat: bullets ("- ", "* ", "• ") and numbering ("1. ", "2) ") are dropped,
// as are blank lines and lines starting with "#". The prefix, if any, goes in
// front of each title ("Inventory: " + "shafts").
export function parseTitles(text, prefix = '') {
    return text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#'))
        .map((line) => line.replace(/^(?:[-*•]|\d+[.)])\s+/, '').trim())
        .filter(Boolean)
        .map((title) => prefix + title);
}

// Finds the one item a person meant by a name they typed: an exact match
// (ignoring case and extra spaces) first, then the only name that starts with
// it, then the only name that contains it. Anything else is an error that
// says what was found, so a typo or an ambiguous name never picks the wrong
// thing.
export function resolveByName(kind, query, items, nameOf = (item) => item.name) {
    const wanted = normalise(query);
    if (!wanted) throw new Error(`Give a ${kind} name.`);
    const named = items.map((item) => ({ item, name: normalise(nameOf(item)) }));
    for (const test of [(n) => n === wanted, (n) => n.startsWith(wanted), (n) => n.includes(wanted)]) {
        const matches = named.filter(({ name }) => test(name));
        if (matches.length === 1) return matches[0].item;
        if (matches.length > 1) {
            const names = matches.map(({ item }) => nameOf(item)).join(', ');
            throw new Error(`"${query}" matches more than one ${kind}: ${names}. Be more specific.`);
        }
    }
    const known = items.map(nameOf).join(', ') || 'none';
    throw new Error(`No ${kind} called "${query}". The ${kind}s are: ${known}.`);
}

function normalise(text) {
    return String(text ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

// A due date as YYYY-MM-DD, checked to be a real day.
export function parseDate(text) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim());
    const date = match && new Date(Date.UTC(+match[1], +match[2] - 1, +match[3]));
    if (!date || date.getUTCMonth() !== +match[2] - 1 || date.getUTCDate() !== +match[3]) {
        throw new Error(`"${text}" isn't a date. Use YYYY-MM-DD, like 2027-01-15.`);
    }
    return text.trim();
}

// The stages a new ticket can start in, by the names people use.
const statuses = { open: 'open', todo: 'open', 'to do': 'open', in_progress: 'in_progress', 'in progress': 'in_progress' };
export function parseStatus(text) {
    const status = statuses[normalise(text).replace(/-/g, ' ')] ?? statuses[normalise(text).replace(/[- ]/g, '_')];
    if (!status) throw new Error(`"${text}" isn't a stage a new ticket can start in. Use "open" (To do) or "in_progress".`);
    return status;
}

// Rows as aligned columns for the terminal.
export function table(headers, rows) {
    const all = [headers, ...rows].map((row) => row.map((cell) => String(cell ?? '')));
    const widths = headers.map((_, i) => Math.max(...all.map((row) => row[i].length)));
    const line = (row) => row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]))).join('  ').trimEnd();
    return [line(all[0]), line(widths.map((w) => '-'.repeat(w))), ...all.slice(1).map(line)].join('\n');
}
