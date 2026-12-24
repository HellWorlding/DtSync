import type { InboxCursor, InboxItemSummary, InboxPage } from '../../../../packages/shared/src/inbox/types';

export interface InboxState {
  items: InboxItemSummary[];
  nextCursor: InboxCursor | null;
  revision: number;
  query: string;
  loading: boolean;
  loadingMore: boolean;
  error: unknown;
}

export type InboxLoader = (query: string, cursor: InboxCursor | null) => Promise<InboxPage>;

// Holds one consistent snapshot of the list. Every first-page read starts a new
// generation, so slower responses from an earlier search or revision are dropped.
export function createInboxStore(load: InboxLoader, onChange: (state: InboxState) => void) {
  let state: InboxState = { items: [], nextCursor: null, revision: 0, query: '', loading: false, loadingMore: false, error: null };
  let generation = 0;
  let announced = 0;
  let caughtUp = false;
  let disposed = false;

  function update(patch: Partial<InboxState>) {
    state = { ...state, ...patch };
    if (!disposed) onChange(state);
  }

  async function refresh(): Promise<void> {
    if (disposed) return;
    const current = ++generation;
    update({ loading: true, loadingMore: false });
    try {
      const page = await load(state.query, null);
      if (disposed || current !== generation) return;
      update({ items: page.items, nextCursor: page.next_cursor, revision: page.revision, loading: false, error: null });
      // A change announced while this read was in flight may not be in its snapshot.
      if (announced > page.revision && !caughtUp) {
        caughtUp = true;
        void refresh();
      } else {
        caughtUp = false;
        announced = page.revision;
      }
    } catch (reason) {
      if (!disposed && current === generation) update({ loading: false, error: reason });
    }
  }

  async function loadMore(): Promise<void> {
    if (disposed || state.loading || state.loadingMore || !state.nextCursor) return;
    const current = generation;
    update({ loadingMore: true });
    try {
      const page = await load(state.query, state.nextCursor);
      if (disposed || current !== generation) return;
      if (page.revision !== state.revision) {
        // The inbox changed between pages; earlier pages may show removed rows.
        void refresh();
        return;
      }
      const known = new Set(state.items.map(item => item.id));
      update({
        items: [...state.items, ...page.items.filter(item => !known.has(item.id))],
        nextCursor: page.next_cursor, loadingMore: false, error: null,
      });
    } catch (reason) {
      if (!disposed && current === generation) update({ loadingMore: false, error: reason });
    }
  }

  return {
    getState: () => state,
    refresh,
    loadMore,
    setQuery(query: string): Promise<void> {
      if (query === state.query) return Promise.resolve();
      // Rows and the cursor of the previous search must not outlive it.
      state = { ...state, query, items: [], nextCursor: null };
      return refresh();
    },
    // Duplicate and out-of-order signals are harmless: only a newer revision reloads.
    noteRevision(revision: number): void {
      if (disposed) return;
      if (!Number.isFinite(revision)) { void refresh(); return; }
      if (revision <= state.revision && revision <= announced) return;
      announced = Math.max(announced, revision);
      if (!state.loading && announced > state.revision) void refresh();
    },
    dispose(): void {
      disposed = true;
      generation++;
    },
  };
}

export type InboxStore = ReturnType<typeof createInboxStore>;
