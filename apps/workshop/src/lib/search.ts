// Something a search box can find: a person, a milestone...
export interface SearchOption {
    id: string;
    name: string;
}

// The options matching what's typed: names with a word starting with it
// first, then names containing it anywhere. Everything if nothing's typed.
export function searchOptions<T extends SearchOption>(options: T[], query: string): T[] {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    const starts = options.filter((o) => o.name.toLowerCase().startsWith(q) || o.name.toLowerCase().split(/\s+/).some((w) => w.startsWith(q)));
    const contains = options.filter((o) => !starts.includes(o) && o.name.toLowerCase().includes(q));
    return [...starts, ...contains];
}
