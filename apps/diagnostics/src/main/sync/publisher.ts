// Sends the window what's changed (shared/sync.ts). Whatever changes a part
// says so with stateChanged(); it's read, compared with what the window has, and
// sent, a few times a second at most while a transfer's going.

import type { SyncChange, SyncSnapshot, SyncView } from '@shared/sync';

import { recording } from '../performance/recorder';

type Part = keyof SyncView;
export type PartReaders = { [K in Part]: () => SyncView[K] | Promise<SyncView[K]> };

export const sendEveryMs = 250;

export class Publisher {
  private version = 0;
  private sent: Partial<Record<Part, string>> = {};
  private dirty = new Set<Part>();
  private lastSent = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readers: PartReaders,
    private send: (change: SyncChange) => void
  ) {}

  // `now` for what someone's just clicked, or a store coming or going.
  changed(part: Part, now = false) {
    this.dirty.add(part);
    if (now) {
      clearTimeout(this.timer);
      this.timer = undefined;
      void this.flush().catch((error) => console.error(error));
    } else {
      this.timer ??= setTimeout(() => {
        this.timer = undefined;
        void this.flush().catch((error) => console.error(error));
      }, Math.max(0, this.lastSent + sendEveryMs - Date.now()));
    }
  }

  // Everything, as it is now.
  snapshot(): Promise<SyncSnapshot> {
    for (const part of Object.keys(this.readers) as Part[]) this.dirty.add(part);
    return this.inTurn(async () => {
      await this.sendChanges();
      const view = Object.fromEntries(Object.entries(this.sent).map(([part, text]) => [part, JSON.parse(text)]));
      recording?.snapshot(view.files?.length ?? 0);
      return { version: this.version, view: view as unknown as SyncView };
    });
  }

  flush(): Promise<void> {
    return this.inTurn(() => this.sendChanges());
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const done = this.queue.then(work);
    this.queue = done.catch(() => {});
    return done;
  }

  private async sendChanges() {
    // Whether anything's being transferred goes with the rest.
    const parts = new Set([...this.dirty, 'indicator' as const]);
    this.dirty.clear();
    const changes: Partial<Record<Part, unknown>> = {};
    for (const part of parts) {
      const text = JSON.stringify(await this.readers[part]());
      if (text === this.sent[part]) continue;
      this.sent[part] = text;
      changes[part] = JSON.parse(text);
    }
    if (!Object.keys(changes).length) return;
    this.lastSent = Date.now();
    this.send({ version: ++this.version, changes: changes as Partial<SyncView> });
  }
}

// The services say what's changed without knowing who's listening: nobody
// is until the window's there, or in a test.
let publisher: Publisher | undefined;
export const publishTo = (next: Publisher) => { publisher = next; };
export const stateChanged = (part: Part, now = false) => publisher?.changed(part, now);

// An object whose properties, when set, say that `part` changed. Not what's
// inside them: replace those, or call stateChanged().
export function watched<T extends object>(part: Part, value: T): T {
  return new Proxy(value, {
    set(target, key, next) {
      Reflect.set(target, key, next);
      stateChanged(part);
      return true;
    },
    deleteProperty(target, key) {
      stateChanged(part);
      return Reflect.deleteProperty(target, key);
    }
  });
}
