// Run from repository root: node apps/web/tests/presence.check.mjs
// Who else is on a document and where their caret is: frame format, validation of
// what other clients send, expiry, and placing carets in changing text. Synthetic data only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const dir = await mkdtemp(join(tmpdir(), 'dtsync-presence-'));
try {
  const root = process.cwd();
  const entry = join(dir, 'entry.ts');
  await writeFile(entry, [`export * from '${root}/apps/web/src/docs/presence';`, `export * as Y from 'yjs';`].join('\n'));
  const output = join(dir, 'bundle.mjs');
  await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', outfile: output, logLevel: 'silent', nodePaths: [join(root, 'node_modules')] });
  const lib = await import(pathToFileURL(output));
  const { Y } = lib;
  const bytes = value => new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value));

  // Two devices of one document.
  const mine = new Y.Doc();
  const theirs = new Y.Doc();
  const link = (from, to) => from.on('update', update => Y.applyUpdate(to, update));
  link(mine, theirs); link(theirs, mine);
  const myText = mine.getText('body');
  const theirText = theirs.getText('body');
  theirText.insert(0, '첫 줄 😀\n둘째 줄');
  assert.equal(myText.toString(), theirText.toString());

  const account = randomUUID();
  const session = randomUUID();
  const frame = (extra = {}) => ({ session, account, name: '윈도우', color: lib.colorOf(session), anchor: null, head: null, leaving: false, ...extra });

  // --- Format ---------------------------------------------------------------------
  // A caret travels as a position relative to the text and arrives at the same place.
  const caret = lib.caretOf(theirText, 4, 4);
  const sent = lib.encodePresence(frame(caret));
  assert.ok(sent.length < lib.PRESENCE_MAX_BYTES);
  const received = lib.decodePresence(sent);
  assert.equal(received.session, session);
  assert.equal(received.account, account);
  assert.equal(received.name, '윈도우');
  assert.equal(received.leaving, false);
  assert.deepEqual(lib.rangeOf(received, mine, myText), { start: 4, end: 4 });
  // A selection keeps both ends, whichever way it was dragged.
  assert.deepEqual(lib.rangeOf(lib.decodePresence(lib.encodePresence(frame(lib.caretOf(theirText, 9, 2)))), mine, myText), { start: 2, end: 9 });
  // No caret: the device is on the document but not in the text.
  const idle = lib.decodePresence(lib.encodePresence(frame()));
  assert.equal(idle.anchor, null);
  assert.equal(lib.rangeOf(idle, mine, myText), null);
  assert.equal(lib.decodePresence(lib.encodePresence(frame({ leaving: true }))).leaving, true);
  // Out-of-range indexes are pulled into the text instead of failing.
  assert.deepEqual(lib.rangeOf(lib.decodePresence(lib.encodePresence(frame(lib.caretOf(theirText, -5, 9999)))), mine, myText), { start: 0, end: myText.length });
  // A long name is cut by code points, never through an emoji.
  const longName = lib.decodePresence(lib.encodePresence(frame({ name: '😀'.repeat(80) }))).name;
  assert.equal(Array.from(longName).length, lib.PRESENCE_MAX_LABEL);
  assert.equal(longName, '😀'.repeat(lib.PRESENCE_MAX_LABEL));
  assert.ok(lib.colorOf(session) >= 0 && lib.colorOf(session) < lib.PRESENCE_COLORS.length);
  assert.equal(lib.colorOf(session), lib.colorOf(session));
  console.log('PASS presence format: a caret, a selection and a departure survive the trip; names and indexes are bounded');

  // --- Untrusted input ----------------------------------------------------------------
  const good = { s: session, a: account, n: '이름', c: 1 };
  assert.ok(lib.decodePresence(bytes(good)));
  for (const bad of [
    '', 'not json', '[]', 'null', '"text"', '{}',
    { ...good, s: 'not-a-uuid' }, { ...good, s: 42 }, { ...good, a: '' }, { ...good, a: null },
    { ...good, n: 7 }, { ...good, n: '가'.repeat(41) },
    { ...good, c: -1 }, { ...good, c: 6 }, { ...good, c: 1.5 }, { ...good, c: '1' },
    { ...good, x: true }, { ...good, x: 2 },
    { ...good, p: 'here', q: 'there' }, { ...good, p: [], q: [] }, { ...good, p: { type: null, tname: 'body', item: null, assoc: 0 } },
    { ...good, n: 'x'.repeat(40), pad: 'y'.repeat(3000) },
  ]) {
    assert.equal(lib.decodePresence(bytes(bad)), null, `accepted: ${JSON.stringify(bad).slice(0, 60)}`);
  }
  assert.equal(lib.decodePresence(new Uint8Array([0xff, 0xfe, 0x00])), null);
  // A name cannot carry line breaks or control characters onto the screen.
  assert.equal(lib.decodePresence(bytes({ ...good, n: ' 줄\n바꿈\u0000\u2028 ' })).name, '줄 바꿈');
  // A position that names text this device does not have places no caret.
  const elsewhere = new Y.Doc();
  elsewhere.getText('body').insert(0, '다른 문서의 글');
  const alien = lib.decodePresence(lib.encodePresence(frame(lib.caretOf(elsewhere.getText('body'), 3, 3))));
  assert.ok(alien);
  const alienRange = lib.rangeOf(alien, mine, myText);
  assert.ok(alienRange === null || (alienRange.start >= 0 && alienRange.end <= myText.length));
  console.log('PASS presence input: malformed, oversized and foreign frames are dropped or made harmless');

  // --- Who is here ----------------------------------------------------------------------
  const self = randomUUID();
  const table = lib.createPeerTable(self);
  const t0 = 1_000_000;
  assert.equal(table.accept(frame({ session: self }), t0), false);
  assert.equal(table.accept(frame({ session: self.toUpperCase() === self ? self : self }), t0), false);
  assert.equal(table.list().length, 0);
  assert.equal(table.accept(lib.decodePresence(sent), t0), true);
  assert.equal(table.list().length, 1);
  // Not heard from for the expiry time: dropped. A heartbeat in between keeps it.
  assert.equal(table.prune(t0 + lib.PRESENCE_EXPIRY_MS - 1), false);
  assert.equal(table.accept(lib.decodePresence(sent), t0 + 5_000), true);
  assert.equal(table.prune(t0 + lib.PRESENCE_EXPIRY_MS), false);
  assert.equal(table.prune(t0 + 5_000 + lib.PRESENCE_EXPIRY_MS), true);
  assert.equal(table.list().length, 0);
  assert.equal(table.prune(t0 + 99_999), false);
  // A departure removes the peer at once; one from a stranger changes nothing.
  table.accept(lib.decodePresence(sent), t0);
  assert.equal(table.accept(frame({ session: randomUUID(), leaving: true }), t0), false);
  assert.equal(table.accept(frame({ leaving: true }), t0), true);
  assert.equal(table.list().length, 0);
  // The table is bounded; known peers are still refreshed when it is full.
  const crowd = Array.from({ length: lib.PRESENCE_MAX_PEERS + 5 }, () => randomUUID());
  const admitted = crowd.map(id => table.accept(frame({ session: id }), t0));
  assert.equal(admitted.filter(Boolean).length, lib.PRESENCE_MAX_PEERS);
  assert.equal(table.list().length, lib.PRESENCE_MAX_PEERS);
  assert.equal(table.accept(frame({ session: crowd[0], name: '바뀐 이름' }), t0 + 1), true);
  assert.equal(table.list().find(peer => peer.session === crowd[0]).name, '바뀐 이름');
  assert.deepEqual(table.list().map(peer => peer.session), [...table.list().map(peer => peer.session)].sort());
  assert.equal(table.clear(), true);
  assert.equal(table.clear(), false);
  console.log('PASS presence table: own frames are ignored, silence expires a peer, departures are immediate and the table is bounded');

  // --- Carets in changing text ------------------------------------------------------------
  // Their caret sits after "첫 줄" (index 3). Text typed before it pushes it along.
  const held = lib.decodePresence(lib.encodePresence(frame(lib.caretOf(theirText, 3, 3))));
  myText.insert(0, '머리말 ');
  assert.deepEqual(lib.rangeOf(held, mine, myText), { start: 7, end: 7 });
  // Text typed after it leaves it alone; text typed exactly at it lands after it.
  myText.insert(myText.length, ' 끝');
  assert.deepEqual(lib.rangeOf(held, mine, myText), { start: 7, end: 7 });
  myText.insert(7, '!!');
  assert.deepEqual(lib.rangeOf(held, mine, myText), { start: 7, end: 7 });
  // Deleting the text around it collapses it to where that text was.
  myText.delete(0, 9);
  assert.deepEqual(lib.rangeOf(held, mine, myText), { start: 0, end: 0 });
  assert.equal(theirText.toString(), myText.toString());

  // Names: another device of the account shows its device name; another account shows
  // only what this editor already knows, never a name taken from the frame.
  const owner = randomUUID();
  assert.equal(lib.labelOf(held, account, owner, null), '윈도우');
  assert.equal(lib.labelOf({ ...held, name: '' }, account.toUpperCase(), owner, null), '다른 기기');
  assert.equal(lib.labelOf({ ...held, account: owner, name: '관리자인 척' }, account, owner, 'Owner.Name@example.test'), 'Owner.Name');
  assert.equal(lib.labelOf({ ...held, account: owner, name: '관리자인 척' }, account, owner, null), '참여자');
  assert.equal(lib.labelOf({ ...held, account: randomUUID(), name: '관리자인 척' }, account, owner, 'owner@example.test'), '참여자');

  // The overlay is cut at every caret and selection edge and covers the text exactly once.
  const mark = (id, start, end) => ({ session: id, label: id, color: '#112233', start, end });
  const pieces = lib.overlayPieces(10, [mark('a', 2, 2), mark('b', 4, 7), mark('c', 10, 10), mark('d', -3, 99)]);
  assert.equal(pieces.filter(piece => piece.from < piece.to).map(piece => piece.to - piece.from).reduce((a, b) => a + b, 0), 10);
  assert.deepEqual(pieces.map(piece => [piece.from, piece.to]), [[0, 2], [2, 4], [4, 7], [7, 10], [10, 10]]);
  assert.deepEqual(pieces.map(piece => piece.carets.map(caretMark => caretMark.session)), [[], ['a'], [], ['b'], ['c', 'd']]);
  assert.ok(pieces.slice(0, 4).every(piece => piece.highlight === '#112233'));
  assert.equal(pieces[4].highlight, null);
  assert.deepEqual(lib.overlayPieces(10, [mark('a', 4, 7)]).map(piece => [piece.from, piece.to, piece.highlight, piece.carets.length]),
    [[0, 4, null, 0], [4, 7, '#112233', 0], [7, 10, null, 1]]);
  assert.deepEqual(lib.overlayPieces(0, [mark('a', 0, 0)]).map(piece => [piece.from, piece.to, piece.carets.length]), [[0, 0, 1]]);
  assert.deepEqual(lib.overlayPieces(5, []).map(piece => [piece.from, piece.to]), [[0, 5]]);
  assert.deepEqual(lib.overlayPieces(0, []), []);
  console.log('PASS presence carets: a caret follows text typed before it, names come only from what the device knows, the overlay covers the text once');
} finally {
  await rm(dir, { recursive: true, force: true });
}
