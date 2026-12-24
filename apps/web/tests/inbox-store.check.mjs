// Run from repository root: node apps/web/tests/inbox-store.check.mjs
// Synthetic rows only; exercises list ordering rules without a browser or server.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const dir = await mkdtemp(join(tmpdir(), 'dtsync-store-'));
try {
  const output = join(dir, 'store.mjs');
  await build({ entryPoints: ['apps/web/src/inbox/inboxStore.ts'], bundle: true, platform: 'node', format: 'esm', outfile: output });
  const { createInboxStore } = await import(pathToFileURL(output));
  const row = id => ({ id, kind: 'text', title: id, preview: null, source_label: null, ready_at: '2026-12-11T00:00:00Z', stored_bytes: null });
  const page = (ids, revision, next = null) => ({ items: ids.map(row), next_cursor: next, revision });
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  const ids = store => store.getState().items.map(item => item.id);

  // Each load is resolved by hand so responses can arrive in any order.
  function harness() {
    const calls = [];
    const load = (query, cursor) => new Promise((resolve, reject) => calls.push({ query, cursor, resolve, reject }));
    const states = [];
    return { calls, states, store: createInboxStore(load, state => states.push(state)) };
  }

  { // A slower response for an earlier search never replaces the current one.
    const { calls, store } = harness();
    void store.setQuery('가');
    void store.setQuery('가상');
    calls[1].resolve(page(['current'], 1));
    await settle();
    calls[0].resolve(page(['stale'], 1));
    await settle();
    assert.deepEqual(ids(store), ['current']);
    assert.equal(store.getState().query, '가상');
    assert.equal(store.getState().loading, false);
  }

  { // Duplicate and out-of-order signals do not reload; a newer one reloads once.
    const { calls, store } = harness();
    void store.refresh();
    calls[0].resolve(page(['a'], 5));
    await settle();
    store.noteRevision(5);
    store.noteRevision(3);
    assert.equal(calls.length, 1);
    store.noteRevision(6);
    store.noteRevision(6);
    assert.equal(calls.length, 2);
    calls[1].resolve(page(['b', 'a'], 6));
    await settle();
    assert.deepEqual(ids(store), ['b', 'a']);
    assert.equal(calls.length, 2);
  }

  { // A change announced during a read that missed it triggers exactly one more read.
    const { calls, store } = harness();
    void store.refresh();
    store.noteRevision(2);
    assert.equal(calls.length, 1);
    calls[0].resolve(page(['a'], 1));
    await settle();
    assert.equal(calls.length, 2);
    calls[1].resolve(page(['b', 'a'], 2));
    await settle();
    assert.deepEqual(ids(store), ['b', 'a']);
    assert.equal(calls.length, 2);
  }

  { // A signal without a usable revision still reloads.
    const { calls, store } = harness();
    store.noteRevision(Number.NaN);
    assert.equal(calls.length, 1);
  }

  { // More pages append without duplicates and keep the server cursor.
    const { calls, store } = harness();
    void store.refresh();
    const cursor = { ready_at: '2026-12-11T00:00:00Z', id: 'b' };
    calls[0].resolve(page(['a', 'b'], 4, cursor));
    await settle();
    void store.loadMore();
    void store.loadMore();
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].cursor, cursor);
    calls[1].resolve(page(['b', 'c'], 4));
    await settle();
    assert.deepEqual(ids(store), ['a', 'b', 'c']);
    assert.equal(store.getState().nextCursor, null);
  }

  { // A deletion arriving while a page loads discards that page; the row stays gone.
    const { calls, store } = harness();
    void store.refresh();
    calls[0].resolve(page(['a', 'b'], 4, { ready_at: '2026-12-11T00:00:00Z', id: 'b' }));
    await settle();
    void store.loadMore();
    store.noteRevision(5);
    assert.equal(calls.length, 3);
    calls[2].resolve(page(['a'], 5));
    await settle();
    calls[1].resolve(page(['c'], 4));
    await settle();
    assert.deepEqual(ids(store), ['a']);
    assert.equal(store.getState().loadingMore, false);
  }

  { // A page read from a newer snapshot resets to the first page of that snapshot.
    const { calls, store } = harness();
    void store.refresh();
    calls[0].resolve(page(['a', 'b'], 4, { ready_at: '2026-12-11T00:00:00Z', id: 'b' }));
    await settle();
    void store.loadMore();
    calls[1].resolve(page(['c'], 5));
    await settle();
    assert.equal(calls.length, 3);
    assert.equal(calls[2].cursor, null);
    calls[2].resolve(page(['a'], 5));
    await settle();
    assert.deepEqual(ids(store), ['a']);
  }

  { // A failed read keeps the visible rows and reports the error; the next read clears it.
    const { calls, store } = harness();
    void store.refresh();
    calls[0].resolve(page(['a'], 1));
    await settle();
    void store.refresh();
    calls[1].reject(new Error('synthetic failure'));
    await settle();
    assert.deepEqual(ids(store), ['a']);
    assert.match(String(store.getState().error), /synthetic failure/);
    void store.refresh();
    calls[2].resolve(page(['a'], 1));
    await settle();
    assert.equal(store.getState().error, null);
  }

  { // After sign-out nothing from the previous account reaches the screen.
    const { calls, states, store } = harness();
    void store.refresh();
    const seen = states.length;
    store.dispose();
    calls[0].resolve(page(['previous-account'], 1));
    await settle();
    store.noteRevision(9);
    assert.equal(states.length, seen);
    assert.equal(calls.length, 1);
  }

  console.log('PASS: stale searches dropped; duplicate, reordered and missed revision signals converge on one current list');
  console.log('PASS: paging appends once, removed rows stay removed, and disposed stores stay silent');
} finally {
  await rm(dir, { recursive: true, force: true });
}
