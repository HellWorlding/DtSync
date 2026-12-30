import type { RealtimeChannel, SupabaseClient } from '@supabase/supabase-js';
import type { Backend, BackendSession, RelayChannel, Subscription, UploadOptions } from '../../../../packages/shared/src/inbox/backend';
import { uploadResumable } from './supabaseResumable';

// The only file that knows the app runs on Supabase: Postgres functions through
// PostgREST, Auth, Storage (single request or resumable TUS) and Realtime.
const BUCKET = 'inbox-files';
const RESUMABLE_THRESHOLD = 6 * 1024 * 1024;
let watchers = 0;

export function createSupabaseBackend(client: SupabaseClient, config: { url: string; publishableKey: string }): Backend {
  const toSession = (session: { user: { id: string; email?: string | null } } | null | undefined): BackendSession | null =>
    session ? { userId: session.user.id, email: session.user.email ?? null } : null;

  return {
    async rpc(name, args) {
      const { data, error } = await client.rpc(name, args);
      if (!error) return { data, error: null };
      // The gateway reports an expired or invalid token in its own words.
      return { data, error: { message: /JWT/.test(error.message) ? `AUTH_REQUIRED: ${error.message}` : error.message, code: error.code } };
    },

    async session() {
      const { data, error } = await client.auth.getSession();
      if (error) throw error;
      return toSession(data.session);
    },

    async signIn(email, password) {
      const { error } = await client.auth.signInWithPassword({ email, password });
      return !error;
    },

    async signUp(email, password, inviteCode) {
      const { data, error } = await client.auth.signUp({ email, password, options: { data: { invite_code: inviteCode } } });
      if (error) return /INVITE_INVALID/.test(error.message) ? 'invite' : 'rejected';
      // Without a session the account exists but cannot be used yet (mail confirmation
      // is on); the screens have no step for that, so it is reported as refused.
      if (!data.session) return 'rejected';
      // The spent code is of no further use; it is taken out of the account record.
      await client.auth.updateUser({ data: { invite_code: null } }).catch(() => undefined);
      return 'ok';
    },

    async signOut(everywhere = false) {
      const { error } = await client.auth.signOut({ scope: everywhere ? 'global' : 'local' });
      return !error;
    },

    onSession(listener) {
      const { data } = client.auth.onAuthStateChange((_event, session) => listener(toSession(session)));
      return { close: () => data.subscription.unsubscribe() };
    },

    async upload(objectKey, data, options: UploadOptions) {
      const headers = async (): Promise<Record<string, string>> => {
        if (options.signal.aborted) throw new Error('UPLOAD_CANCELLED');
        const { data: current, error } = await client.auth.getSession();
        if (error) throw error;
        if (!current.session || current.session.user.id !== options.expectedUserId) throw new Error('AUTH_REQUIRED');
        if (options.signal.aborted) throw new Error('UPLOAD_CANCELLED');
        return { Authorization: `Bearer ${current.session.access_token}`, apikey: config.publishableKey };
      };
      const progress = async (sent: number, total: number) => { await options.onProgress(sent, total); };
      if (data.size > RESUMABLE_THRESHOLD) {
        await uploadResumable({ endpoint: config.url, bucket: BUCKET, file: data, objectKey, headers, signal: options.signal, onProgress: progress, state: options.state });
        return;
      }
      const target = new URL(`/storage/v1/object/${BUCKET}/${objectKey.split('/').map(encodeURIComponent).join('/')}`, config.url);
      const response = await fetch(target, { method: 'POST', signal: options.signal, body: data,
        headers: { ...await headers(), 'Content-Type': 'application/octet-stream', 'x-upsert': 'false' } });
      if (!response.ok) throw new Error(`UPLOAD_HTTP_${response.status}`);
      await progress(data.size, data.size);
    },

    async download(objectKey) {
      const { data, error } = await client.storage.from(BUCKET).download(objectKey);
      if (error) throw error;
      if (!data) throw new Error('DOWNLOAD_FAILED');
      return data;
    },

    watch(table, column, value, onChange, onStatus): Subscription {
      let closed = false;
      // The client hands back an existing channel of the same name, so every
      // subscription gets its own; a remount must not share one being removed.
      const channel = client.channel(`${table.replace('_', '-')}:${value}:${++watchers}`)
        .on('postgres_changes', { event: 'UPDATE', schema: 'public', table, filter: `${column}=eq.${value}` },
          payload => onChange((payload.new ?? {}) as Record<string, unknown>))
        .subscribe(status => { if (!closed) onStatus(status === 'SUBSCRIBED'); });
      return { close: () => { closed = true; void client.removeChannel(channel); } };
    },

    relay(topic, onMessage, onStatus): RelayChannel {
      let closed = false;
      let ready = false;
      let channel: RealtimeChannel | null = null;
      void (async () => {
        // All devices must use the same topic, so a channel left by a previous mount
        // has to be gone before this one is configured.
        const stale = client.getChannels().find(existing => existing.topic === `realtime:${topic}`);
        if (stale) await client.removeChannel(stale);
        if (closed) return;
        channel = client.channel(topic, { config: { private: true, broadcast: { self: false } } })
          .on('broadcast', { event: '*' }, message => { if (!closed) onMessage(String(message.event), message.payload); })
          .subscribe(status => {
            ready = status === 'SUBSCRIBED';
            if (!closed) onStatus(ready);
          });
      })();
      return {
        send(event, payload) {
          // Sending while disconnected would fall back to a stored request; skip instead.
          if (ready && channel && !closed) void channel.send({ type: 'broadcast', event, payload });
        },
        close() {
          closed = true;
          ready = false;
          if (channel) void client.removeChannel(channel);
        },
      };
    },
  };
}
