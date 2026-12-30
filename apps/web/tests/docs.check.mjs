// Run from repository root: node apps/web/tests/docs.check.mjs
// Synthetic content only. Two and three devices edit one document through the
// encrypted transport, with an in-memory stand-in for the database functions.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const dir = await mkdtemp(join(tmpdir(), 'dtsync-docs-'));
try {
  const root = process.cwd();
  const entry = join(dir, 'entry.ts');
  await writeFile(entry, [
    `export * from '${root}/packages/shared/src/inbox/docs';`,
    `export { createAccountKey, MIN_KDF_ITERATIONS } from '${root}/packages/shared/src/inbox/crypto';`,
    `export * as Y from 'yjs';`,
    `export * from '${root}/apps/web/src/docs/docSession';`,
    `export * from '${root}/apps/web/src/docs/fromText';`,
  ].join('\n'));
  const output = join(dir, 'bundle.mjs');
  await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', outfile: output, logLevel: 'silent', nodePaths: [join(root, 'node_modules')] });
  const lib = await import(pathToFileURL(output));
  const { Y } = lib;
  const owner = '00000000-0000-4000-8000-000000000001';
  const { key: accountKey } = await lib.createAccountKey('synthetic passphrase', owner, lib.MIN_KDF_ITERATIONS);
  const fails = (promise, code) => assert.rejects(promise, error => String(error.message).includes(code));

  // Stand-in for create_doc, append_doc_update, get_doc_updates, compact_doc, list_docs.
  const store = new Map();
  const wire = [];
  const client = { rpc: async (name, args = {}) => {
    wire.push(JSON.stringify(args));
    const doc = store.get(args.p_id);
    if (name === 'create_doc') {
      if (!doc) store.set(args.p_id, { enc_key: args.p_enc_key, enc_meta: args.p_enc_meta, head: 0, rows: [] });
      else if (doc.enc_key !== args.p_enc_key) return { data: null, error: { message: 'REQUEST_CONFLICT' } };
      return { data: { id: args.p_id, head_seq: store.get(args.p_id).head }, error: null };
    }
    if (name === 'list_docs') return { data: [...store].map(([id, d]) => ({ id, enc_key: d.enc_key, enc_meta: d.enc_meta, head_seq: d.head, updated_at: '2026-12-11T00:00:00Z' })), error: null };
    if (!doc) return { data: null, error: { message: 'NOT_FOUND' } };
    if (name === 'append_doc_update') {
      doc.rows.push({ seq: ++doc.head, kind: 'update', enc_update: args.p_enc_update });
      return { data: { id: args.p_id, seq: doc.head }, error: null };
    }
    if (name === 'get_doc_updates') return { data: { id: args.p_id, enc_key: doc.enc_key, enc_meta: doc.enc_meta, head_seq: doc.head,
      updates: doc.rows.filter(row => row.seq > (args.p_after_seq ?? 0)).sort((a, b) => a.seq - b.seq) }, error: null };
    if (name === 'compact_doc') {
      doc.rows = doc.rows.filter(row => row.seq > args.p_upto_seq);
      doc.rows.push({ seq: args.p_upto_seq, kind: 'snapshot', enc_update: args.p_enc_snapshot });
      return { data: { id: args.p_id }, error: null };
    }
    if (name === 'rename_doc') { doc.enc_meta = args.p_enc_meta; return { data: { id: args.p_id }, error: null }; }
    throw new Error(`unexpected ${name}`);
  } };

  // One simulated device: a local CRDT document plus what it has read so far.
  async function device(id) {
    const opened = await lib.openDoc(client, accountKey, owner, id);
    const ydoc = new Y.Doc();
    const pending = [];
    ydoc.on('update', (update, origin) => { if (origin !== 'remote') pending.push(new Uint8Array(update)); });
    let seen = 0;
    const apply = updates => { for (const update of updates) { Y.applyUpdate(ydoc, update.data, 'remote'); seen = Math.max(seen, update.seq); } };
    apply(opened.updates);
    return {
      ydoc, text: ydoc.getText('body'), strokes: ydoc.getArray('strokes'),
      get seen() { return seen; },
      async push() { while (pending.length) await lib.appendDocUpdate(client, opened.key, owner, id, pending.shift()); },
      async pull() { apply((await lib.fetchDocUpdates(client, opened.key, owner, id, seen)).updates); },
      async compact() { await lib.compactDoc(client, opened.key, owner, id, seen, new Uint8Array(Y.encodeStateAsUpdate(ydoc))); },
      key: opened.key,
    };
  }

  const prepared = await lib.prepareDoc(accountKey, owner, '가상 회의 메모');
  await lib.createDoc(client, prepared, owner);
  await lib.createDoc(client, prepared, owner);
  assert.equal(store.size, 1);
  assert.deepEqual((await lib.listDocs(client, accountKey, owner)).map(doc => [doc.title, doc.unreadable]), [['가상 회의 메모', false]]);

  // Two devices type at the same position and draw at the same time, offline from each other.
  const mac = await device(prepared.id);
  const pad = await device(prepared.id);
  mac.text.insert(0, '맥에서 쓴 줄\n');
  pad.text.insert(0, '아이패드에서 쓴 줄\n');
  mac.strokes.push([{ id: 'm1', color: '#111', points: [[0, 0, 0.5], [10, 12, 0.7]] }]);
  pad.strokes.push([{ id: 'p1', color: '#c00', points: [[5, 5, 0.3], [6, 9, 0.9], [8, 14, 0.4]] }]);
  await mac.push();
  await pad.push();
  await mac.pull();
  await pad.pull();
  assert.equal(mac.text.toString(), pad.text.toString());
  assert.ok(mac.text.toString().includes('맥에서 쓴 줄') && mac.text.toString().includes('아이패드에서 쓴 줄'));
  assert.deepEqual(mac.strokes.toJSON(), pad.strokes.toJSON());
  assert.deepEqual(mac.strokes.toJSON().map(stroke => stroke.id).sort(), ['m1', 'p1']);

  // Erasing a stroke on one device while the other keeps writing keeps both intentions.
  pad.strokes.delete(pad.strokes.toJSON().findIndex(stroke => stroke.id === 'm1'), 1);
  mac.text.insert(mac.text.length, '삭제와 동시에 쓴 글');
  await pad.push(); await mac.push(); await pad.pull(); await mac.pull();
  assert.deepEqual(mac.strokes.toJSON().map(stroke => stroke.id), ['p1']);
  assert.equal(mac.text.toString(), pad.text.toString());
  assert.ok(pad.text.toString().endsWith('삭제와 동시에 쓴 글'));

  // Nothing readable left the devices.
  const sent = wire.join('\n');
  for (const secret of ['회의', '맥에서', '아이패드', 'strokes', '#c00', '삭제와']) assert.ok(!sent.includes(secret), secret);

  // Compaction on one device while the other keeps editing loses nothing.
  pad.text.insert(0, '압축 중에 쓴 글\n');
  await pad.push();
  const before = store.get(prepared.id).rows.length;
  await mac.compact();
  assert.ok(store.get(prepared.id).rows.length < before);
  await mac.pull(); await pad.pull();
  assert.equal(mac.text.toString(), pad.text.toString());
  assert.ok(mac.text.toString().startsWith('압축 중에 쓴 글'));

  // A device that opens the document afterwards gets the same state from snapshot plus later changes.
  const windows = await device(prepared.id);
  assert.equal(windows.text.toString(), mac.text.toString());
  assert.deepEqual(windows.strokes.toJSON(), mac.strokes.toJSON());
  // Receiving the same changes again changes nothing.
  const repeated = await lib.fetchDocUpdates(client, windows.key, owner, prepared.id, 0);
  for (const update of repeated.updates) Y.applyUpdate(windows.ydoc, update.data, 'remote');
  assert.equal(windows.text.toString(), mac.text.toString());

  // A modified record, or one moved in from another document, stops the load instead of being skipped.
  const other = await lib.prepareDoc(accountKey, owner, '다른 문서');
  await lib.createDoc(client, other, owner);
  await lib.appendDocUpdate(client, other.key, owner, other.id, new Uint8Array([1, 2, 3]));
  const rows = store.get(prepared.id).rows;
  rows.push({ seq: 999, kind: 'update', enc_update: store.get(other.id).rows[0].enc_update });
  await fails(lib.openDoc(client, accountKey, owner, prepared.id), 'DECRYPT_FAILED');
  rows.pop();
  const original = rows[0].enc_update;
  rows[0].enc_update = original.slice(0, -4) + (original.endsWith('AAAA') ? 'BBBB' : 'AAAA');
  await fails(lib.openDoc(client, accountKey, owner, prepared.id), 'DECRYPT_FAILED');
  rows[0].enc_update = original;
  // A different account key cannot open the document at all.
  const { key: stranger } = await lib.createAccountKey('synthetic passphrase', owner, lib.MIN_KDF_ITERATIONS);
  await fails(lib.openDoc(client, stranger, owner, prepared.id), 'DECRYPT_FAILED');
  assert.deepEqual((await lib.listDocs(client, stranger, owner)).map(doc => doc.unreadable), [true, true]);
  await fails(lib.appendDocUpdate(client, mac.key, owner, prepared.id, new Uint8Array(lib.MAX_DOC_UPDATE_BYTES + 1)), 'UPDATE_TOO_LARGE');

  await lib.renameDoc(client, mac.key, owner, prepared.id, '바꾼 제목');
  assert.equal((await lib.openDoc(client, accountKey, owner, prepared.id)).title, '바꾼 제목');

  // --- The editing session used by the screen ---------------------------------
  const settle = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));
  const sessionDoc = await lib.prepareDoc(accountKey, owner, '세션 문서');
  await lib.createDoc(client, sessionDoc, owner);
  const transport = () => ({
    open: () => lib.openDoc(client, accountKey, owner, sessionDoc.id),
    fetch: after => lib.fetchDocUpdates(client, sessionDoc.key, owner, sessionDoc.id, after),
    append: update => lib.appendDocUpdate(client, sessionDoc.key, owner, sessionDoc.id, update),
    compact: (upto, snapshot) => lib.compactDoc(client, sessionDoc.key, owner, sessionDoc.id, upto, snapshot),
  });
  const one = lib.createDocSession(transport(), () => {}, { flushMs: 5, compactAfter: 4 });
  const two = lib.createDocSession(transport(), () => {}, { flushMs: 5, compactAfter: 4 });
  await one.ready(); await two.ready();
  assert.equal(one.getState().title, '세션 문서');

  // Typing is expressed as "the field now reads…"; emoji must survive partial overlaps.
  lib.applyTextChange(one.text, '한글 😀 메모');
  lib.applyTextChange(one.text, '한글 😁 메모');
  lib.applyTextChange(one.text, '한글 😁😀 메모!');
  assert.equal(one.text.toString(), '한글 😁😀 메모!');
  assert.equal(new TextDecoder().decode(new TextEncoder().encode(one.text.toString())), '한글 😁😀 메모!');
  await settle(); await one.sync(); await two.sync();
  assert.equal(two.text.toString(), '한글 😁😀 메모!');

  // Changes typed quickly travel as one record.
  const rowsBefore = store.get(sessionDoc.id).head;
  for (const next of ['a', 'ab', 'abc', 'abcd']) lib.applyTextChange(two.text, next + two.text.toString().slice(next.length - 1));
  await settle(); await two.sync();
  assert.equal(store.get(sessionDoc.id).head, rowsBefore + 1);

  // While one device is composing, incoming text waits; its own typing still goes out.
  one.hold(true);
  lib.applyTextChange(two.text, two.text.toString() + '\n상대가 쓴 줄');
  await settle(); await two.sync();
  const duringComposition = one.text.toString();
  await one.sync();
  assert.equal(one.text.toString(), duringComposition);
  lib.applyTextChange(one.text, one.text.toString() + ' 조합 중 입력');
  await settle(); await one.sync(); await two.sync();
  assert.ok(two.text.toString().includes('조합 중 입력'));
  one.hold(false);
  await one.sync();
  assert.equal(one.text.toString(), two.text.toString());
  assert.ok(one.text.toString().includes('상대가 쓴 줄'));

  // Pen strokes ride the same session, and enough changes trigger compaction.
  one.strokes.push([{ id: 's1', color: '#111111', width: 2, points: [0, 0, 5, 5] }]);
  await settle(); await one.sync(); await two.sync();
  assert.deepEqual(two.strokes.toJSON().map(stroke => stroke.id), ['s1']);
  for (let n = 0; n < 6; n++) { lib.applyTextChange(one.text, one.text.toString() + n); await settle(10); await one.sync(); }
  assert.ok(store.get(sessionDoc.id).rows.some(row => row.kind === 'snapshot'));
  const three = lib.createDocSession(transport(), () => {}, { flushMs: 5 });
  await three.ready(); await two.sync();
  assert.equal(three.text.toString(), one.text.toString());
  assert.equal(two.text.toString(), one.text.toString());
  assert.deepEqual(three.strokes.toJSON(), one.strokes.toJSON());

  // A failed send keeps the edit and delivers it on the next attempt.
  const realRpc = client.rpc;
  client.rpc = async (name, args) => name === 'append_doc_update' ? { data: null, error: { message: 'synthetic network failure' } } : realRpc(name, args);
  lib.applyTextChange(three.text, three.text.toString() + ' 끊긴 동안 쓴 글');
  await settle(); await three.sync();
  assert.match(String(three.getState().error?.message), /synthetic network failure/);
  assert.equal(three.getState().saving, true);
  client.rpc = realRpc;
  await three.sync(); await one.sync();
  assert.equal(three.getState().error, null);
  assert.ok(one.text.toString().endsWith('끊긴 동안 쓴 글'));

  // Directly relayed changes show at once, wait while composing, and are harmless when repeated.
  const relayed = [];
  const fast = lib.createDocSession(transport(), () => {}, { flushMs: 100000, onLocalUpdate: update => relayed.push(update) });
  await fast.ready();
  lib.applyTextChange(fast.text, fast.text.toString() + ' 소켓으로 먼저');
  assert.equal(relayed.length, 1);
  const frame = await lib.sealLiveFrame(sessionDoc.key, owner, sessionDoc.id, relayed[0]);
  assert.ok(!frame.includes('소켓'));
  one.applyLive(await lib.openLiveFrame(sessionDoc.key, owner, sessionDoc.id, frame));
  assert.ok(one.text.toString().endsWith('소켓으로 먼저'));
  // A relayed change builds on earlier ones, so the receiver must have those first;
  // until then it waits inside the document and completes when they arrive.
  await two.sync();
  two.hold(true);
  two.applyLive(relayed[0]);
  assert.ok(!two.text.toString().includes('소켓으로 먼저'));
  two.hold(false);
  assert.ok(two.text.toString().endsWith('소켓으로 먼저'));
  await fast.sync(); await one.sync(); await two.sync();
  assert.equal(one.text.toString(), fast.text.toString());
  assert.equal(two.text.toString(), fast.text.toString());
  assert.equal(one.text.toString().split('소켓으로 먼저').length, 2);
  // A live frame cannot be passed off as a stored change, nor moved to another document.
  store.get(sessionDoc.id).rows.push({ seq: 9999, kind: 'update', enc_update: frame });
  await fails(lib.openDoc(client, accountKey, owner, sessionDoc.id), 'DECRYPT_FAILED');
  store.get(sessionDoc.id).rows.pop();
  await fails(lib.openLiveFrame(sessionDoc.key, owner, prepared.id, frame), 'DECRYPT_FAILED');
  fast.dispose();

  // A caret keeps its place when someone else edits before or after it.
  assert.equal(lib.shiftIndex(5, [{ retain: 2 }, { insert: 'abc' }]), 8);
  assert.equal(lib.shiftIndex(5, [{ retain: 7 }, { insert: 'abc' }]), 5);
  assert.equal(lib.shiftIndex(5, [{ retain: 1 }, { delete: 2 }]), 3);
  assert.equal(lib.shiftIndex(5, [{ retain: 3 }, { delete: 10 }]), 3);
  for (const session of [one, two, three]) session.dispose();

  // An inbox text becomes a document; a retry after a lost response makes no second
  // document and does not double the text.
  const source = '첫 줄 😀\n\tnpm run dev\n';
  const seeded = await lib.prepareDocFromText(accountKey, owner, '   ', source);
  const docsBefore = store.size;
  const seededId = await lib.saveDocFromText(client, owner, seeded);
  assert.equal(await lib.saveDocFromText(client, owner, seeded), seededId);
  assert.equal(store.size, docsBefore + 1);
  const reopenedSeed = await lib.openDoc(client, accountKey, owner, seededId);
  const rebuilt = new Y.Doc();
  for (const row of reopenedSeed.updates) Y.applyUpdate(rebuilt, row.data);
  assert.equal(rebuilt.getText('body').toString(), source);
  assert.equal((await lib.listDocs(client, accountKey, owner)).find(doc => doc.id === seededId).title, '제목 없음');
  assert.ok(!wire.some(sent => sent.includes('npm run dev')));
  console.log('PASS: an inbox text becomes an editable document once, with its text intact and sealed');

  console.log('PASS: relayed changes apply at once, wait during composition, repeat harmlessly and cannot be replayed elsewhere');
  console.log('PASS: the editing session batches typing, protects text being composed, compacts, and resends after failures');
  console.log('PASS: simultaneous typing and pen strokes on separate devices converge through encrypted change records');
  console.log('PASS: compaction during editing loses nothing, late devices catch up, and altered or foreign records stop the load');
} finally {
  await rm(dir, { recursive: true, force: true });
}
