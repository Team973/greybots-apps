import { defineStore } from 'pinia';
import { shallowRef } from 'vue';

import type { SyncView } from '@shared/sync';

// Logs moving between the robot, this computer, USB and Drive, as the main
// process last sent them. The one copy of it in the window: pages read it
// from here, and none asks on a timer.
export const useSyncStore = defineStore('sync', () => {
  const view = shallowRef<SyncView>();
  let version = -1;
  let latest = -1;
  let loading: Promise<void> | undefined;

  // The whole of it: at the start, after missing a change, and after a
  // command, to have what it did before going on.
  function load(): Promise<void> {
    loading ??= (async () => {
      try {
        do {
          const snapshot = await window.diagnostics.getSyncState();
          if (snapshot.version >= version) {
            version = snapshot.version;
            view.value = snapshot.view;
          }
        } while (latest > version);
      } finally {
        loading = undefined;
      }
    })();
    return loading;
  }

  window.onSyncState((change) => {
    latest = change.version;
    if (loading) return;
    if (!view.value || change.version !== version + 1) {
      load().catch((error) => console.error(error));
      return;
    }
    version = change.version;
    view.value = { ...view.value, ...change.changes };
  });

  return { view, load };
});
