// Run from repository root: node apps/web/tests/supabase-adapter.check.mjs
// The Supabase adapter against a fake provider client: no network, synthetic values only.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const dir = await mkdtemp(join(tmpdir(), 'dtsync-adapter-'));
try {
  const root = process.cwd();
  const entry = join(dir, 'entry.ts');
  await writeFile(entry, `export { createSupabaseBackend } from '${root}/apps/web/src/backend/supabase';`);
  const output = join(dir, 'bundle.mjs');
  await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', outfile: output, logLevel: 'silent' });
  const { createSupabaseBackend } = await import(pathToFileURL(output));
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  const user = { id: '00000000-0000-4000-8000-000000000001', email: 'one@example.test' };

  // A provider client that records what the adapter asks of it.
  function provider() {
    const state = {
      rpcCalls: [], rpcResult: { data: null, error: null },
      sessionResult: { data: { session: { user, access_token: 'synthetic-token' } }, error: null },
      signIns: [], signInError: null, signOuts: [], signOutError: null,
      signUps: [], signUpResult: { data: { session: { user } }, error: null }, userUpdates: [], userUpdateFails: false,
      authListeners: new Set(), unsubscribed: 0,
      downloads: [], downloadResult: { data: new Blob(['x']), error: null },
      channels: [], removed: [],
    };
    const client = {
      rpc: async (name, args) => { state.rpcCalls.push({ name, args }); return state.rpcResult; },
      auth: {
        getSession: async () => state.sessionResult,
        signInWithPassword: async credentials => { state.signIns.push(credentials); return { error: state.signInError }; },
        signUp: async request => { state.signUps.push(request); return state.signUpResult; },
        updateUser: async change => { state.userUpdates.push(change); if (state.userUpdateFails) throw new Error('offline'); return { error: null }; },
        signOut: async options => { state.signOuts.push(options); return { error: state.signOutError }; },
        onAuthStateChange: listener => {
          state.authListeners.add(listener);
          return { data: { subscription: { unsubscribe: () => { state.unsubscribed++; state.authListeners.delete(listener); } } } };
        },
      },
      storage: { from: bucket => ({ download: async key => { state.downloads.push({ bucket, key }); return state.downloadResult; } }) },
      channel: (name, options) => {
        const channel = {
          name, options, topic: `realtime:${name}`, bindings: [], sent: [], status: null,
          on(type, filter, handler) { this.bindings.push({ type, filter, handler }); return this; },
          subscribe(handler) { this.status = handler; return this; },
          send: async message => { channel.sent.push(message); return 'ok'; },
        };
        state.channels.push(channel);
        return channel;
      },
      getChannels: () => state.channels.filter(channel => !state.removed.includes(channel)),
      removeChannel: async channel => { await settle(); state.removed.push(channel); return 'ok'; },
    };
    return { state, client };
  }
  const config = { url: 'http://127.0.0.1:56321', publishableKey: 'synthetic-public-key' };

  { // Server functions: result and error are passed through in the contract's shape.
    const { state, client } = provider();
    const backend = createSupabaseBackend(client, config);
    state.rpcResult = { data: { id: 'a' }, error: null };
    assert.deepEqual(await backend.rpc('get_item', { p_id: 'a' }), { data: { id: 'a' }, error: null });
    assert.deepEqual(state.rpcCalls, [{ name: 'get_item', args: { p_id: 'a' } }]);
    state.rpcResult = { data: null, error: { message: 'NOT_FOUND', code: 'P0002', details: 'internal', hint: null } };
    assert.deepEqual(await backend.rpc('get_item', { p_id: 'b' }), { data: null, error: { message: 'NOT_FOUND', code: 'P0002' } });
  }

  { // Accounts.
    const { state, client } = provider();
    const backend = createSupabaseBackend(client, config);
    assert.deepEqual(await backend.session(), { userId: user.id, email: user.email });
    state.sessionResult = { data: { session: { user: { id: user.id }, access_token: 't' } }, error: null };
    assert.deepEqual(await backend.session(), { userId: user.id, email: null });
    state.sessionResult = { data: { session: null }, error: null };
    assert.equal(await backend.session(), null);
    state.sessionResult = { data: { session: null }, error: new Error('synthetic session failure') };
    await assert.rejects(backend.session(), /synthetic session failure/);

    assert.equal(await backend.signIn('one@example.test', 'synthetic-password'), true);
    assert.deepEqual(state.signIns, [{ email: 'one@example.test', password: 'synthetic-password' }]);
    state.signInError = { message: 'Invalid login credentials' };
    assert.equal(await backend.signIn('one@example.test', 'wrong'), false);

    // Sign-up carries the invite code as account metadata and clears it afterwards.
    assert.equal(await backend.signUp('new@example.test', 'synthetic-password', 'synthetic-code'), 'ok');
    assert.deepEqual(state.signUps, [{ email: 'new@example.test', password: 'synthetic-password', options: { data: { invite_code: 'synthetic-code' } } }]);
    assert.deepEqual(state.userUpdates, [{ data: { invite_code: null } }]);
    state.userUpdateFails = true;
    assert.equal(await backend.signUp('new@example.test', 'synthetic-password', 'synthetic-code'), 'ok');
    state.signUpResult = { data: { session: null }, error: { message: 'INVITE_INVALID' } };
    assert.equal(await backend.signUp('new@example.test', 'synthetic-password', 'bad'), 'invite');
    state.signUpResult = { data: { session: null }, error: { message: 'User already registered' } };
    assert.equal(await backend.signUp('new@example.test', 'synthetic-password', 'synthetic-code'), 'rejected');
    state.signUpResult = { data: { session: null, user }, error: null };
    assert.equal(await backend.signUp('new@example.test', 'synthetic-password', 'synthetic-code'), 'rejected');
    assert.equal(state.userUpdates.length, 2);

    assert.equal(await backend.signOut(), true);
    assert.equal(await backend.signOut(true), true);
    assert.deepEqual(state.signOuts, [{ scope: 'local' }, { scope: 'global' }]);
    state.signOutError = { message: 'offline' };
    assert.equal(await backend.signOut(), false);

    const seen = [];
    const subscription = backend.onSession(session => seen.push(session));
    for (const listener of state.authListeners) listener('SIGNED_IN', { user, access_token: 'never forwarded' });
    for (const listener of state.authListeners) listener('SIGNED_OUT', null);
    assert.deepEqual(seen, [{ userId: user.id, email: user.email }, null]);
    assert.ok(!JSON.stringify(seen).includes('never forwarded'));
    subscription.close();
    assert.equal(state.unsubscribed, 1);
    assert.equal(state.authListeners.size, 0);
  }

  { // Downloads come from the private bucket and fail loudly.
    const { state, client } = provider();
    const backend = createSupabaseBackend(client, config);
    const blob = new Blob(['sealed']);
    state.downloadResult = { data: blob, error: null };
    assert.equal(await backend.download(`${user.id}/item`), blob);
    assert.deepEqual(state.downloads, [{ bucket: 'inbox-files', key: `${user.id}/item` }]);
    state.downloadResult = { data: null, error: new Error('synthetic download failure') };
    await assert.rejects(backend.download('k'), /synthetic download failure/);
    state.downloadResult = { data: null, error: null };
    await assert.rejects(backend.download('k'), /DOWNLOAD_FAILED/);
  }

  { // Change signals: one row's updates, a fresh channel per subscription.
    const { state, client } = provider();
    const backend = createSupabaseBackend(client, config);
    const rows = [];
    const statuses = [];
    const first = backend.watch('inbox_versions', 'owner_id', user.id, row => rows.push(row), connected => statuses.push(connected));
    const second = backend.watch('inbox_versions', 'owner_id', user.id, () => {}, () => {});
    const third = backend.watch('doc_versions', 'doc_id', 'doc-1', () => {}, () => {});
    assert.equal(state.channels.length, 3);
    assert.equal(new Set(state.channels.map(channel => channel.name)).size, 3);
    const [channel] = state.channels;
    assert.equal(channel.bindings.length, 1);
    assert.equal(channel.bindings[0].type, 'postgres_changes');
    assert.deepEqual(channel.bindings[0].filter, { event: 'UPDATE', schema: 'public', table: 'inbox_versions', filter: `owner_id=eq.${user.id}` });
    assert.deepEqual(state.channels[2].bindings[0].filter, { event: 'UPDATE', schema: 'public', table: 'doc_versions', filter: 'doc_id=eq.doc-1' });
    channel.bindings[0].handler({ new: { owner_id: user.id, revision: 7 }, old: {} });
    channel.bindings[0].handler({ new: null });
    assert.deepEqual(rows, [{ owner_id: user.id, revision: 7 }, {}]);
    for (const status of ['SUBSCRIBED', 'CHANNEL_ERROR', 'TIMED_OUT', 'CLOSED', 'SUBSCRIBED']) channel.status(status);
    assert.deepEqual(statuses, [true, false, false, false, true]);
    first.close();
    await settle(); await settle();
    assert.deepEqual(state.removed, [channel]);
    second.close(); third.close();
  }

  { // Relay: a private channel on exactly the given topic, silent unless connected.
    const { state, client } = provider();
    const backend = createSupabaseBackend(client, config);
    // A channel left over from a previous mount under the same topic.
    const stale = client.channel('doc:abc');
    const received = [];
    const statuses = [];
    const relay = backend.relay('doc:abc', (event, payload) => received.push([event, payload]), connected => statuses.push(connected));
    relay.send('u', { d: 'too early' });
    await settle(); await settle(); await settle();
    assert.deepEqual(state.removed, [stale]);
    assert.equal(state.channels.length, 2);
    const channel = state.channels[1];
    assert.equal(channel.name, 'doc:abc');
    assert.deepEqual(channel.options, { config: { private: true, broadcast: { self: false } } });
    assert.equal(channel.bindings.length, 1);
    assert.equal(channel.bindings[0].type, 'broadcast');
    assert.deepEqual(channel.bindings[0].filter, { event: '*' });

    relay.send('u', { d: 'not connected yet' });
    assert.deepEqual(channel.sent, []);
    channel.status('SUBSCRIBED');
    relay.send('u', { d: 'envelope' });
    assert.deepEqual(channel.sent, [{ type: 'broadcast', event: 'u', payload: { d: 'envelope' } }]);
    channel.bindings[0].handler({ event: 'ink', payload: { d: 'frame' } });
    assert.deepEqual(received, [['ink', { d: 'frame' }]]);
    channel.status('CHANNEL_ERROR');
    relay.send('u', { d: 'while down' });
    assert.equal(channel.sent.length, 1);
    channel.status('SUBSCRIBED');
    assert.deepEqual(statuses, [true, false, true]);

    relay.close();
    relay.send('u', { d: 'after close' });
    channel.bindings[0].handler({ event: 'u', payload: { d: 'late' } });
    channel.status('SUBSCRIBED');
    await settle(); await settle();
    assert.equal(channel.sent.length, 1);
    assert.equal(received.length, 1);
    assert.deepEqual(statuses, [true, false, true]);
    assert.ok(state.removed.includes(channel));

    // Closed before the stale channel is gone: nothing new is opened.
    const again = provider();
    const leftover = again.client.channel('doc:abc');
    const early = createSupabaseBackend(again.client, config).relay('doc:abc', () => {}, () => {});
    early.close();
    await settle(); await settle(); await settle();
    assert.deepEqual(again.state.channels, [leftover]);
  }

  console.log('PASS: the Supabase adapter maps functions, accounts and downloads to the Backend contract');
  console.log('PASS: change signals use one fresh channel per subscription; the relay is private, silent while disconnected and inert after close');
} finally {
  await rm(dir, { recursive: true, force: true });
}
