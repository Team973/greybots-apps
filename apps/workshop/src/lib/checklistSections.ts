import type { StepDraft } from './checklists';

// A checklist's steps are one ordered list, and each says which section it's
// in ("Machines") and which group within that ("Laser"), or '' for neither.
// Pages show them under headings; the template editor edits them as rows, a
// heading being a row that applies to the steps below it.

export interface Sectioned {
    section?: string;
    subsection?: string;
}

// Consecutive steps with the same section and group, together.
export function groupSteps<T extends Sectioned>(steps: T[]): { section: string; steps: T[]; groups: { subsection: string; steps: T[] }[] }[] {
    const sections: ReturnType<typeof groupSteps<T>> = [];
    for (const step of steps) {
        // Rows from before there were sections don't have one.
        const name = step.section ?? '';
        const groupName = step.subsection ?? '';
        let section = sections[sections.length - 1];
        if (!section || section.section !== name) sections.push((section = { section: name, steps: [], groups: [] }));
        let group = section.groups[section.groups.length - 1];
        if (!group || group.subsection !== groupName) section.groups.push((group = { subsection: groupName, steps: [] }));
        section.steps.push(step);
        group.steps.push(step);
    }
    return sections;
}

// --- The template editor ---

export interface EditorRow {
    kind: 'section' | 'subsection' | 'step';
    title: string;
    details: string;
}

export const newRow = (kind: EditorRow['kind'], title = '', details = ''): EditorRow => ({ kind, title, details });

export function toRows(steps: StepDraft[]): EditorRow[] {
    return groupSteps(steps).flatMap((section) => [
        ...(section.section ? [newRow('section', section.section)] : []),
        ...section.groups.flatMap((group) => [
            ...(group.subsection ? [newRow('subsection', group.subsection)] : []),
            ...group.steps.map((step) => newRow('step', step.title, step.details))
        ])
    ]);
}

// Blank steps and headings are left out, but a heading has to have a name if
// there are steps under it, and steps if it has a name.
export function toSteps(rows: EditorRow[]): StepDraft[] {
    const kept = rows.map((row) => ({ ...row, title: row.title.trim(), details: row.details.trim() })).filter((row) => row.kind !== 'step' || row.title || row.details);
    const steps: StepDraft[] = [];
    let section = '';
    let subsection = '';
    kept.forEach((row, index) => {
        if (row.kind === 'step') {
            steps.push({ section, subsection, title: row.title, details: row.details });
            return;
        }
        const hasSteps = kept.slice(index, blockEnd(kept, index)).some((r) => r.kind === 'step');
        const what = row.kind === 'section' ? 'section' : 'group';
        if (hasSteps && !row.title) throw new Error(`Every ${what} needs a name.`);
        if (!hasSteps && row.title) throw new Error(`“${row.title}” has no steps. Add one, or remove the ${what}.`);
        if (row.kind === 'section') section = row.title;
        subsection = row.kind === 'section' ? '' : row.title;
    });
    return steps;
}

const level = { section: 0, subsection: 1, step: 2 };

// Where the rows belonging to this one end: a heading's steps (and a
// section's groups) go with it.
function blockEnd(rows: EditorRow[], index: number): number {
    let end = index + 1;
    while (end < rows.length && level[rows[end].kind] > level[rows[index].kind]) end++;
    return end;
}

// The rows with this one moved up (-1) or down (1), or null if it can't go
// any further. A step moves one row, so past a heading into the next group. A
// heading takes its steps with it: a section past the next section, a group
// past the next group in its section.
export function moveRow(rows: EditorRow[], index: number, by: -1 | 1): EditorRow[] | null {
    const { kind } = rows[index];
    let start = index;
    if (by === -1) {
        start--;
        while (start >= 0 && level[rows[start].kind] > level[kind]) start--;
        if (start < 0 || (kind !== 'step' && rows[start].kind !== kind)) return null;
    }
    const middle = by === -1 ? index : blockEnd(rows, index);
    if (middle >= rows.length || (by === 1 && kind !== 'step' && rows[middle].kind !== kind)) return null;
    const end = kind === 'step' ? middle + 1 : blockEnd(rows, middle);
    return [...rows.slice(0, start), ...rows.slice(middle, end), ...rows.slice(start, middle), ...rows.slice(end)];
}
