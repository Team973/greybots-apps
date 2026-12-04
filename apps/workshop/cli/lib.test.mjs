import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseTitles, resolveByName, parseDate, parseStatus, table } from './lib.mjs';
import { supabaseUrl, supabasePublicKey } from './workshop.mjs';

test('parseTitles drops bullets, numbering, blanks and comments, and adds the prefix', () => {
    const text = '- shafts\r\n* belts\n\n  • wire\n1. gears\n2) bespoke parts (nutstrip, bearing blocks, etc)\n# not a ticket\n';
    assert.deepEqual(parseTitles(text, 'Inventory: '), [
        'Inventory: shafts',
        'Inventory: belts',
        'Inventory: wire',
        'Inventory: gears',
        'Inventory: bespoke parts (nutstrip, bearing blocks, etc)'
    ]);
});

test('parseTitles keeps a hyphen that is part of the title', () => {
    assert.deepEqual(parseTitles('T-nuts\n-10 bolts'), ['T-nuts', '-10 bolts']);
});

const people = [{ name: 'Caden Jenkins' }, { name: 'Allen Bailey' }, { name: 'Ari Nunez' }, { name: 'Caden Smith' }];

test('resolveByName prefers an exact match, ignoring case and spacing', () => {
    assert.equal(resolveByName('person', '  caden   jenkins ', people).name, 'Caden Jenkins');
});

test('resolveByName takes the only name that starts with or contains the query', () => {
    assert.equal(resolveByName('person', 'allen', people).name, 'Allen Bailey');
    assert.equal(resolveByName('person', 'nunez', people).name, 'Ari Nunez');
});

test('resolveByName refuses an ambiguous or unknown name', () => {
    assert.throws(() => resolveByName('person', 'caden', people), /more than one person: Caden Jenkins, Caden Smith/);
    assert.throws(() => resolveByName('person', 'nobody', people), /No person called "nobody"/);
    assert.throws(() => resolveByName('person', ' ', people), /Give a person name/);
});

test('parseDate accepts real days only', () => {
    assert.equal(parseDate('2027-01-15'), '2027-01-15');
    assert.throws(() => parseDate('2027-02-30'), /isn't a date/);
    assert.throws(() => parseDate('1/15/2027'), /isn't a date/);
});

test('parseStatus knows the names people use', () => {
    for (const text of ['open', 'To do', 'todo']) assert.equal(parseStatus(text), 'open');
    for (const text of ['in_progress', 'in progress', 'In-progress']) assert.equal(parseStatus(text), 'in_progress');
    assert.throws(() => parseStatus('closed'), /isn't a stage/);
});

test('table aligns columns', () => {
    assert.equal(table(['#', 'Title'], [[4, 'Shafts'], [10, 'Belts']]), '#   Title\n--  ------\n4   Shafts\n10  Belts');
});

test('the CLI talks to the same Supabase project as the apps', () => {
    const client = readFileSync(new URL('../../../packages/common/src/supabase/client.ts', import.meta.url), 'utf8');
    const projectId = /supabaseProjectId = "([^"]+)"/.exec(client)[1];
    assert.equal(supabaseUrl, `https://${projectId}.supabase.co`);
    assert.ok(client.includes(`"${supabasePublicKey}"`));
});
