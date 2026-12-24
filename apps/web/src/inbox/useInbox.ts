import { useEffect, useMemo, useRef, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createInboxLoader } from '../../../../packages/shared/src/inbox/text';
import { createInboxStore, type InboxState, type InboxStore } from './inboxStore';

const POLL_MS = 15_000;
const WAKE_GAP_MS = 1_000;
let subscriptions = 0;

// Keeps the first page current: a revision signal, regained focus, a restored
// connection and, while the socket is down, a visible-tab poll all re-read it.
export function useInbox(client: SupabaseClient, ownerId: string, key: CryptoKey) {
  const [state, setState] = useState<InboxState | null>(null);
  const [live, setLive] = useState<'connecting' | 'live' | 'offline'>('connecting');
  const store = useRef<InboxStore | null>(null);

  useEffect(() => {
    const current = createInboxStore(createInboxLoader(client, key, ownerId), setState);
    store.current = current;
    setState(current.getState());
    setLive('connecting');
    let closed = false;
    let connected = false;
    let lastWake = Date.now();
    let timer: number | undefined;

    const wake = () => {
      if (closed || document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastWake < WAKE_GAP_MS) return;
      lastWake = now;
      void current.refresh();
    };
    const schedule = () => {
      const wanted = !closed && !connected && document.visibilityState === 'visible';
      // Repeated reconnect failures must not keep restarting the countdown.
      if (wanted && timer === undefined) timer = window.setInterval(() => void current.refresh(), POLL_MS);
      if (!wanted && timer !== undefined) { clearInterval(timer); timer = undefined; }
    };
    const visibility = () => { schedule(); wake(); };

    void current.refresh();
    // The client reuses a channel by topic, so a remount must not share the one being removed.
    const channel = client.channel(`inbox-versions:${ownerId}:${++subscriptions}`)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'inbox_versions', filter: `owner_id=eq.${ownerId}` },
        payload => { if (!closed) current.noteRevision(Number((payload.new as { revision?: unknown } | null)?.revision)); })
      .subscribe(status => {
        if (closed) return;
        connected = status === 'SUBSCRIBED';
        setLive(connected ? 'live' : 'offline');
        schedule();
        // Anything saved between the first read and the subscription is picked up here.
        if (connected) void current.refresh();
      });
    schedule();
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('focus', wake);
    window.addEventListener('online', wake);

    return () => {
      closed = true;
      if (timer !== undefined) clearInterval(timer);
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('focus', wake);
      window.removeEventListener('online', wake);
      current.dispose();
      store.current = null;
      void client.removeChannel(channel);
    };
  }, [client, ownerId, key]);

  const actions = useMemo(() => ({
    refresh: () => store.current?.refresh() ?? Promise.resolve(),
    loadMore: () => store.current?.loadMore() ?? Promise.resolve(),
    setQuery: (query: string) => store.current?.setQuery(query) ?? Promise.resolve(),
  }), []);

  return { state, live, ...actions };
}
