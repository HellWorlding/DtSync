// Run from repository root: node apps/web/tests/backend-contract.check.mjs
// What any implementation of `Backend` must do, checked by driving the real client
// modules (key setup, sending, files, documents) with real encryption. It runs here
// against the in-memory implementation; synthetic accounts and content only.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const ERROR_NAMES = [
  'AUTH_REQUIRED', 'UNAUTHENTICATED', 'ACCOUNT_CHANGED', 'REQUEST_CONFLICT', 'INVALID_ENVELOPE', 'BODY_TOO_LARGE',
  'INVALID_FILE', 'INVALID_EXPIRY', 'UPLOAD_INCOMPLETE', 'SIZE_MISMATCH', 'NOT_FOUND', 'QUOTA_EXCEEDED',
  'INVALID_ACCOUNT_KEY', 'KEY_CHANGED_ELSEWHERE', 'UPDATE_TOO_LARGE', 'COMPACTION_REQUIRED', 'INVALID_SEQUENCE',
  'INVALID_LIMIT', 'INVALID_CURSOR', 'FORBIDDEN', 'INVALID_INVITE',
  'READ_ONLY', 'INVALID_SHARE', 'INVALID_SHARE_KEY',
];

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const settle = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
async function until(condition, label, tries = 200) {
  for (let n = 0; n < tries; n++) { if (await condition()) return; await settle(2); }
  assert.fail(`timed out waiting for ${label}`);
}

// `makeEnv(limits?)` returns the server under test plus the few operations a test
// needs that no client may perform: creating accounts, moving the clock, dropping a
// response, interrupting an upload, cutting signals, and running the scheduled work.
export async function runContract(lib, makeEnv) {
  const { Y } = lib;
  const seen = new Set();
  const note = message => { for (const name of ERROR_NAMES) if (String(message).includes(name)) seen.add(name); };
  // Records every server call so the suite can check what left the device.
  function spy(backend) {
    const calls = [];
    const wrapped = Object.create(backend);
    wrapped.rpc = async (name, args) => {
      calls.push({ name, args });
      const result = await backend.rpc(name, args);
      if (result.error) note(result.error.message);
      return result;
    };
    wrapped.calls = calls;
    return wrapped;
  }
  const refused = async (result, name) => {
    const { data, error } = await result;
    assert.equal(data, null, name);
    assert.ok(error && String(error.message).includes(name), `expected ${name}, got ${error?.message}`);
  };
  const rejects = (promise, name) => assert.rejects(promise, error => { note(error?.message); return String(error?.message).includes(name); }, name);
  const envelope = (length = 40, fill = 'A') => fill.repeat(length);
  const iterations = lib.MIN_KDF_ITERATIONS;

  const env = await makeEnv();
  const ownerA = env.createAccount('a@example.test', 'login-password-a');
  const ownerB = env.createAccount('b@example.test', 'login-password-b');
  const mac = spy(env.device());
  const windows = spy(env.device());
  const stranger = spy(env.device());

  // --- Accounts and sessions ---------------------------------------------------------
  const sessionEvents = [];
  const sessionWatch = mac.onSession(session => sessionEvents.push(session?.userId ?? null));
  await until(() => sessionEvents.length === 1, 'initial session report');
  assert.deepEqual(sessionEvents, [null]);
  assert.equal(await mac.session(), null);
  await refused(mac.rpc('get_account_key'), 'AUTH_REQUIRED');
  await refused(mac.rpc('list_items', { p_cursor: null, p_limit: 30, p_with_body: false }), 'UNAUTHENTICATED');
  await refused(mac.rpc('send_text', { p_request_id: randomUUID(), p_enc_meta: envelope(), p_enc_body: envelope(), p_expected_owner: ownerA }), 'AUTH_REQUIRED');
  assert.equal(await mac.signIn('a@example.test', 'wrong'), false);
  assert.equal(await mac.signIn('nobody@example.test', 'login-password-a'), false);
  assert.equal(await mac.signIn('a@example.test', 'login-password-a'), true);
  assert.equal(await windows.signIn('a@example.test', 'login-password-a'), true);
  assert.equal(await stranger.signIn('b@example.test', 'login-password-b'), true);
  assert.deepEqual(await mac.session(), { userId: ownerA, email: 'a@example.test' });
  await until(() => sessionEvents.at(-1) === ownerA, 'session change report');
  console.log('PASS accounts: sign-in is per device, refused credentials leave no session, signed-out calls are rejected');

  // --- Encryption key ----------------------------------------------------------------
  assert.equal(await lib.fetchAccountKey(mac), null);
  await refused(mac.rpc('init_account_key', { p_salt: 'A'.repeat(22) + '==', p_iterations: 5, p_wrapped_key: envelope(84), p_expected_owner: ownerA }), 'INVALID_ACCOUNT_KEY');
  await refused(mac.rpc('init_account_key', { p_salt: 'A'.repeat(22) + '==', p_iterations: 600000, p_wrapped_key: envelope(84), p_expected_owner: ownerB }), 'ACCOUNT_CHANGED');
  await refused(mac.rpc('replace_account_key', { p_old_wrapped_key: envelope(84), p_salt: 'A'.repeat(22) + '==', p_iterations: 600000, p_wrapped_key: envelope(84, 'B'), p_expected_owner: ownerA }), 'NOT_FOUND');
  let passphrase = 'synthetic 문구 하나 one';
  // Both devices create a key at the same moment; they must end up with the same one.
  const [macKey, windowsKey] = await Promise.all([
    lib.setUpAccountKey(mac, passphrase, ownerA, iterations),
    lib.setUpAccountKey(windows, passphrase, ownerA, iterations),
  ]);
  const probe = await lib.sealText(macKey, '같은 키', 'probe');
  assert.equal(await lib.openText(windowsKey, probe, 'probe'), '같은 키');
  const storedKey = await lib.fetchAccountKey(windows);
  await rejects(lib.unlockAccountKey('틀린 문구 synthetic wrong', ownerA, storedKey), 'WRONG_PASSPHRASE');
  assert.equal(await lib.fetchAccountKey(stranger), null);
  const strangerKey = await lib.setUpAccountKey(stranger, 'synthetic stranger passphrase', ownerB, iterations);
  for (const call of [...mac.calls, ...windows.calls]) assert.ok(!JSON.stringify(call.args ?? {}).includes('문구'));
  console.log('PASS key: simultaneous setup converges on one key, wrong passphrase fails, the passphrase never leaves the device');

  // --- Text: exactly once, paging, search, delete ----------------------------------------
  const signals = [];
  const inboxWatch = windows.watch('inbox_versions', 'owner_id', ownerA, row => signals.push(Number(row.revision)), () => undefined);
  const leaked = [];
  const strangerWatch = stranger.watch('inbox_versions', 'owner_id', ownerA, row => leaked.push(row), () => undefined);
  await settle(5);

  const firstRequest = randomUUID();
  const firstBody = '  한글 메모\n\n\tnpm run dev -- needle-in-body 100%_\n';
  const sealedFirst = await lib.sealTextItem(macKey, ownerA, firstRequest, firstBody, '맥북');
  env.loseNextResponse('send_text');
  await rejects(lib.sendText(mac, firstRequest, sealedFirst, ownerA), 'NETWORK_ERROR');
  await lib.sendText(mac, firstRequest, sealedFirst, ownerA);
  let page = await lib.listItems(windows, windowsKey, ownerA);
  assert.equal(page.items.length, 1);
  assert.equal(page.revision, 1);
  assert.deepEqual([page.items[0].title, page.items[0].source_label, page.items[0].unreadable], ['  한글 메모', '맥북', false]);
  assert.equal(await lib.getText(windows, windowsKey, ownerA, page.items[0].id), firstBody);
  await until(() => signals.includes(1), 'revision signal on the other device');
  const resealed = await lib.sealTextItem(macKey, ownerA, firstRequest, firstBody + '!', '맥북');
  await rejects(lib.sendText(mac, firstRequest, resealed, ownerA), 'REQUEST_CONFLICT');
  await rejects(lib.sendText(mac, firstRequest, sealedFirst, ownerA, 600), 'REQUEST_CONFLICT');
  const raw = (overrides = {}) => ({ p_request_id: randomUUID(), p_enc_meta: envelope(), p_enc_body: envelope(), p_expected_owner: ownerA, ...overrides });
  await refused(mac.rpc('send_text', raw({ p_expected_owner: ownerB })), 'ACCOUNT_CHANGED');
  await refused(mac.rpc('send_text', raw({ p_enc_body: envelope(174808) })), 'BODY_TOO_LARGE');
  await refused(mac.rpc('send_text', raw({ p_enc_body: 'not an envelope' })), 'INVALID_ENVELOPE');
  await refused(mac.rpc('send_text', raw({ p_enc_meta: envelope(8196) })), 'INVALID_ENVELOPE');
  await refused(mac.rpc('send_text', raw({ p_enc_body: envelope(38) + '=' })), 'INVALID_ENVELOPE');
  await refused(mac.rpc('send_text', raw({ p_expires_in_seconds: 123 })), 'INVALID_EXPIRY');
  assert.equal((await mac.rpc('send_text', raw({ p_enc_body: envelope(174804) }))).error, null);
  const largest = (await lib.listItems(mac, macKey, ownerA)).items.find(item => item.unreadable);
  await lib.deleteItem(mac, largest.id);

  // Thirty more items, some sharing a timestamp, read back in two pages without loss or repeats.
  for (let n = 0; n < 30; n++) {
    if (n % 3 === 0) env.advance(1);
    const request = randomUUID();
    await lib.sendText(n % 2 ? mac : windows, request, await lib.sealTextItem(macKey, ownerA, request, `메모 ${n}\n둘째 줄 ${n}`, null), ownerA);
  }
  page = await lib.listItems(mac, macKey, ownerA);
  assert.equal(page.items.length, 30);
  assert.ok(page.next_cursor);
  const second = await lib.listItems(mac, macKey, ownerA, page.next_cursor);
  assert.equal(second.items.length, 1);
  assert.equal(second.next_cursor, null);
  assert.equal(second.revision, page.revision);
  assert.equal(new Set([...page.items, ...second.items].map(item => item.id)).size, 31);
  const times = [...page.items, ...second.items].map(item => Date.parse(item.ready_at));
  assert.deepEqual(times, [...times].sort((a, b) => b - a));
  assert.equal(second.items[0].title, '  한글 메모');
  await refused(mac.rpc('list_items', { p_cursor: null, p_limit: 101, p_with_body: false }), 'INVALID_LIMIT');
  await refused(mac.rpc('list_items', { p_cursor: null, p_limit: 0, p_with_body: false }), 'INVALID_LIMIT');
  await refused(mac.rpc('list_items', { p_cursor: { ready_at: 'yesterday-ish', id: 'x' }, p_limit: 30, p_with_body: false }), 'INVALID_CURSOR');
  await refused(mac.rpc('list_items', { p_cursor: 'text', p_limit: 30, p_with_body: false }), 'INVALID_CURSOR');
  const plain = (await mac.rpc('list_items', { p_cursor: null, p_limit: 100, p_with_body: false })).data;
  assert.ok(plain.items.every(row => row.enc_body === null && typeof row.enc_meta === 'string' && typeof row.request_id === 'string'));
  const withBodies = (await mac.rpc('list_items', { p_cursor: null, p_limit: 100, p_with_body: true })).data;
  assert.ok(withBodies.items.every(row => typeof row.enc_body === 'string'));
  const bigRequest = randomUUID();
  await lib.sendText(mac, bigRequest, await lib.sealTextItem(macKey, ownerA, bigRequest, '큰 본문\n' + 'x'.repeat(40000), null), ownerA);
  const bigRow = (await mac.rpc('list_items', { p_cursor: null, p_limit: 100, p_with_body: true })).data.items.find(row => row.request_id === bigRequest);
  assert.equal(bigRow.enc_body, null);

  // Search happens on the device; the server is never told what was searched for.
  const before = windows.calls.length;
  const load = lib.createInboxLoader(windows, windowsKey, ownerA);
  assert.deepEqual((await load('NEEDLE-IN-BODY', null)).items.map(item => item.title), ['  한글 메모']);
  assert.equal((await load('둘째 줄 1', null)).items.length, 11);
  assert.deepEqual((await load('없는 검색어', null)).items, []);
  assert.ok(windows.calls.slice(before).every(call => !JSON.stringify(call.args).toLowerCase().includes('needle')));

  // Deleting on one device reaches the other and erases the envelopes on the server.
  const target = (await load('needle-in-body', null)).items[0];
  const revisionBefore = (await lib.listItems(mac, macKey, ownerA)).revision;
  await lib.deleteItem(mac, target.id);
  await lib.deleteItem(mac, target.id);
  assert.equal((await lib.listItems(windows, windowsKey, ownerA)).revision, revisionBefore + 1);
  await until(() => signals.includes(revisionBefore + 1), 'delete signal');
  await rejects(lib.getText(windows, windowsKey, ownerA, target.id), 'NOT_FOUND');
  await refused(mac.rpc('delete_item', { p_id: randomUUID() }), 'NOT_FOUND');
  const replay = await mac.rpc('send_text', { p_request_id: firstRequest, p_enc_meta: sealedFirst.enc_meta, p_enc_body: sealedFirst.enc_body, p_expected_owner: ownerA });
  assert.equal(replay.data.state, 'deleted');
  await rejects(lib.sendText(mac, firstRequest, sealedFirst, ownerA), 'ITEM_DELETED');
  if (env.inspect) {
    const row = env.inspect().items.find(item => item.id === target.id);
    assert.deepEqual([row.state, row.enc_meta, row.enc_body], ['deleted', null, null]);
    assert.ok(env.inspect().items.every(item => !JSON.stringify(item).includes('메모')));
  }
  console.log('PASS text: a lost response and retry store one item, pages neither skip nor repeat, search stays on the device, deletion erases and signals');

  // --- Files -----------------------------------------------------------------------------
  const smallFile = new File([new Uint8Array(70_000).map((_, index) => index % 251)], '한글 보고서.pdf', { type: 'application/pdf' });
  const uploadsBefore = env.stats?.uploadsStarted ?? 0;
  const progress = [];
  const smallTransfer = lib.createFileTransfer(mac, { file: smallFile, key: macKey, sourceLabel: '맥북', ownerId: ownerA, requestId: randomUUID(), onProgress: (sent, total) => progress.push([sent, total]) });
  env.loseNextResponse('upload');
  await rejects(smallTransfer.send(), 'NETWORK_ERROR');
  const finished = await smallTransfer.send();
  assert.equal(finished.state, 'ready');
  if (env.stats) assert.equal(env.stats.uploadsStarted - uploadsBefore, 1);
  assert.deepEqual(progress.at(-1), [smallFile.size + lib.ENVELOPE_OVERHEAD, smallFile.size + lib.ENVELOPE_OVERHEAD]);
  let fileRow = (await lib.listItems(windows, windowsKey, ownerA)).items.find(item => item.kind === 'file');
  assert.deepEqual([fileRow.title, fileRow.size, fileRow.source_label], ['한글 보고서.pdf', 70_000, '맥북']);
  const downloaded = await lib.downloadFile(windows, windowsKey, fileRow.id);
  assert.equal(downloaded.filename, '한글 보고서.pdf');
  assert.equal(sha(new Uint8Array(await downloaded.blob.arrayBuffer())), sha(new Uint8Array(await smallFile.arrayBuffer())));

  // A large upload interrupted part-way continues with the bytes already received.
  const largeFile = new File([new Uint8Array(13 * 1024 * 1024 + 77).map((_, index) => (index * 7) % 253)], '큰 자료.zip', { type: 'application/zip' });
  const largeTransfer = lib.createFileTransfer(windows, { file: largeFile, key: windowsKey, sourceLabel: null, ownerId: ownerA, requestId: randomUUID() });
  const receivedBefore = env.stats?.bytesReceived ?? 0;
  env.interruptNextUpload(1);
  await rejects(largeTransfer.send(), 'NETWORK_ERROR');
  assert.equal((await lib.listItems(mac, macKey, ownerA)).items.filter(item => item.kind === 'file').length, 1);
  await largeTransfer.send();
  if (env.stats) assert.equal(env.stats.bytesReceived - receivedBefore, largeFile.size + lib.ENVELOPE_OVERHEAD);
  const largeRow = (await lib.listItems(mac, macKey, ownerA)).items.find(item => item.title === '큰 자료.zip');
  const largeDownload = await lib.downloadFile(mac, macKey, largeRow.id);
  assert.equal(sha(new Uint8Array(await largeDownload.blob.arrayBuffer())), sha(new Uint8Array(await largeFile.arrayBuffer())));
  if (env.inspect) {
    const stored = [...env.inspect().objects.values()];
    assert.ok(stored.every(bytes => !Buffer.from(bytes).includes(Buffer.from('보고서'))));
  }

  // The server checks the reservation, the bytes and the caller at every step.
  const reserve = (overrides = {}) => mac.rpc('begin_file', { p_request_id: randomUUID(), p_enc_meta: envelope(), p_expected_bytes: 100, p_expected_owner: ownerA, ...overrides });
  await refused(reserve({ p_expected_bytes: 28 }), 'INVALID_FILE');
  await refused(reserve({ p_expected_bytes: 20971585 }), 'INVALID_FILE');
  await refused(reserve({ p_enc_meta: 'x' }), 'INVALID_FILE');
  await refused(reserve({ p_expires_in_seconds: 7 }), 'INVALID_EXPIRY');
  await refused(reserve({ p_expected_owner: ownerB }), 'ACCOUNT_CHANGED');
  const reservation = (await reserve()).data;
  assert.equal(reservation.state, 'pending');
  assert.equal(reservation.object_key, `${ownerA}/${reservation.id}`);
  await refused(mac.rpc('finish_file', { p_id: reservation.id }), 'UPLOAD_INCOMPLETE');
  const uploadOptions = owner => ({ signal: new AbortController().signal, state: { uploadUrl: null }, expectedUserId: owner, onProgress: () => undefined });
  await assert.rejects(stranger.upload(reservation.object_key, new Blob([new Uint8Array(100)]), uploadOptions(ownerB)));
  await assert.rejects(mac.upload(`${ownerA}/${randomUUID()}`, new Blob([new Uint8Array(100)]), uploadOptions(ownerA)));
  await rejects(mac.upload(reservation.object_key, new Blob([new Uint8Array(100)]), uploadOptions(ownerB)), 'AUTH_REQUIRED');
  const aborted = new AbortController();
  aborted.abort();
  await rejects(mac.upload(reservation.object_key, new Blob([new Uint8Array(100)]), { ...uploadOptions(ownerA), signal: aborted.signal }), 'UPLOAD_CANCELLED');
  await mac.upload(reservation.object_key, new Blob([new Uint8Array(50)]), uploadOptions(ownerA));
  await assert.rejects(mac.upload(reservation.object_key, new Blob([new Uint8Array(100)]), uploadOptions(ownerA)), 'an existing object must not be overwritten');
  await refused(mac.rpc('finish_file', { p_id: reservation.id }), 'SIZE_MISMATCH');
  await assert.rejects(mac.download(reservation.object_key), 'an unconfirmed object must not be readable');
  await refused(mac.rpc('finish_file', { p_id: randomUUID() }), 'NOT_FOUND');
  await mac.rpc('delete_item', { p_id: reservation.id });
  await refused(mac.rpc('finish_file', { p_id: reservation.id }), 'NOT_FOUND');

  // A transfer started for one account stops when another account is signed in on the device.
  const shared = spy(env.device());
  await shared.signIn('a@example.test', 'login-password-a');
  const switched = lib.createFileTransfer(shared, { file: smallFile, key: macKey, sourceLabel: null, ownerId: ownerA, requestId: randomUUID() });
  await shared.signOut();
  await shared.signIn('b@example.test', 'login-password-b');
  await rejects(switched.send(), 'AUTH_REQUIRED');
  await rejects(lib.downloadFile(shared, macKey, fileRow.id), 'NOT_FOUND');
  await assert.rejects(shared.download(`${ownerA}/${fileRow.id}`));
  await shared.signOut();

  await lib.deleteItem(windows, fileRow.id);
  await rejects(lib.downloadFile(mac, macKey, fileRow.id), 'NOT_FOUND');
  await assert.rejects(mac.download(`${ownerA}/${fileRow.id}`), 'a deleted file must not be readable');
  console.log('PASS files: lost and interrupted uploads recover without resending, downloads match, reservations cannot be bypassed, account switches stop transfers');

  // --- Items with a lifetime -------------------------------------------------------------
  const fleeting = randomUUID();
  await lib.sendText(mac, fleeting, await lib.sealTextItem(macKey, ownerA, fleeting, 'SECRET=synthetic-value', null), ownerA, 600);
  let fleetingRow = (await lib.listItems(windows, windowsKey, ownerA)).items.find(item => item.request_id === fleeting);
  assert.equal(Date.parse(fleetingRow.expires_at) - Date.parse(fleetingRow.ready_at), 600_000);
  const timedFile = lib.createFileTransfer(mac, { file: smallFile, key: macKey, sourceLabel: null, ownerId: ownerA, requestId: randomUUID(), lifetime: 600 });
  env.loseNextResponse('upload');
  await rejects(timedFile.send(), 'NETWORK_ERROR');
  env.advance(599_000);
  await timedFile.send();
  assert.ok((await lib.listItems(mac, macKey, ownerA)).items.some(item => item.request_id === fleeting));
  env.advance(2_000);
  // Past its lifetime the text is unreadable everywhere at once, before anything has erased it.
  const afterExpiry = await lib.listItems(windows, windowsKey, ownerA);
  assert.ok(!afterExpiry.items.some(item => item.request_id === fleeting));
  await rejects(lib.getText(windows, windowsKey, ownerA, fleetingRow.id), 'NOT_FOUND');
  // The file's lifetime started when its upload was confirmed, so it is still there.
  const timedRow = afterExpiry.items.find(item => item.kind === 'file' && item.expires_at);
  assert.ok(timedRow);
  await lib.downloadFile(windows, windowsKey, timedRow.id);
  const revisionAtExpiry = afterExpiry.revision;
  assert.equal(await env.expireItems(), 1);
  await until(() => signals.includes(revisionAtExpiry + 1), 'expiry signal');
  assert.equal((await lib.listItems(mac, macKey, ownerA)).revision, revisionAtExpiry + 1);
  env.advance(600_000);
  await rejects(lib.downloadFile(windows, windowsKey, timedRow.id), 'NOT_FOUND');
  await assert.rejects(windows.download(`${ownerA}/${timedRow.id}`));
  assert.equal(await env.expireItems(), 1);
  if (env.inspect) assert.ok(env.inspect().items.filter(item => item.expires_at !== null).every(item => item.state === 'deleted' && item.enc_meta === null));
  console.log('PASS lifetime: expired items vanish from every read at once, a file counts from confirmation, the sweep erases and signals');

  // --- Another account ---------------------------------------------------------------------
  const visible = (await lib.listItems(mac, macKey, ownerA)).items[0];
  assert.deepEqual((await lib.listItems(stranger, strangerKey, ownerB)).items, []);
  await refused(stranger.rpc('get_item', { p_id: visible.id }), 'NOT_FOUND');
  await refused(stranger.rpc('delete_item', { p_id: visible.id }), 'NOT_FOUND');
  await refused(stranger.rpc('finish_file', { p_id: largeRow.id }), 'NOT_FOUND');
  await assert.rejects(stranger.download(`${ownerA}/${largeRow.id}`));
  await refused(stranger.rpc('send_text', raw()), 'ACCOUNT_CHANGED');
  assert.notEqual((await lib.fetchAccountKey(stranger)).wrapped_key, (await lib.fetchAccountKey(mac)).wrapped_key);
  await settle(10);
  assert.deepEqual(leaked, []);
  console.log('PASS isolation: another account sees no items, objects, keys or signals, and cannot tell foreign ids from missing ones');

  // --- Limits --------------------------------------------------------------------------------
  const ownerC = env.createAccount('c@example.test', 'login-password-c');
  const filler = spy(env.device());
  await filler.signIn('c@example.test', 'login-password-c');
  const pending = [];
  const firstPending = { p_request_id: randomUUID(), p_enc_meta: envelope(), p_expected_bytes: 29, p_expected_owner: ownerC };
  pending.push((await filler.rpc('begin_file', firstPending)).data);
  for (let n = 1; n < 20; n++) pending.push((await filler.rpc('begin_file', { ...firstPending, p_request_id: randomUUID() })).data);
  assert.ok(pending.every(row => row?.state === 'pending'));
  await refused(filler.rpc('begin_file', { ...firstPending, p_request_id: randomUUID() }), 'QUOTA_EXCEEDED');
  // A retry of a stored request is still answered at the limit, and text is unaffected.
  assert.deepEqual((await filler.rpc('begin_file', firstPending)).data, pending[0]);
  assert.equal((await filler.rpc('send_text', raw({ p_expected_owner: ownerC }))).error, null);
  // Deleted files whose objects are not yet removed keep counting.
  for (const row of pending) await filler.rpc('delete_item', { p_id: row.id });
  for (let n = 20; n < 200; n++) {
    const made = await filler.rpc('begin_file', { ...firstPending, p_request_id: randomUUID() });
    assert.equal(made.error, null, `reservation ${n}`);
    await filler.rpc('delete_item', { p_id: made.data.id });
  }
  await refused(filler.rpc('begin_file', { ...firstPending, p_request_id: randomUUID() }), 'QUOTA_EXCEEDED');
  if (env.cleanDeletedFiles) {
    // The worker serves every account, so earlier deletions in this run are cleaned too.
    assert.ok(await env.cleanDeletedFiles() >= 200);
    assert.equal((await filler.rpc('begin_file', { ...firstPending, p_request_id: randomUUID() })).error, null);
  }
  // The remaining limits are checked on a server configured with small ones, where the test can reach them.
  const small = await makeEnv({ liveItems: 5, allItemRows: 8, fileBytes: 300, activeDocs: 3, allDocRows: 5 });
  if (small.limitsApplied) {
    const owner = small.createAccount('small@example.test', 'login-password-s');
    const device = spy(small.device());
    await device.signIn('small@example.test', 'login-password-s');
    const text = () => device.rpc('send_text', raw({ p_expected_owner: owner }));
    const made = [];
    for (let n = 0; n < 5; n++) made.push((await text()).data);
    await refused(text(), 'QUOTA_EXCEEDED');
    await device.rpc('delete_item', { p_id: made[0].id });
    for (let n = 0; n < 2; n++) { const again = (await text()).data; await device.rpc('delete_item', { p_id: again.id }); }
    assert.equal((await text()).error, null);
    // Eight rows now exist counting the markers of deleted ones.
    await device.rpc('delete_item', { p_id: made[1].id });
    await refused(text(), 'QUOTA_EXCEEDED');
    const bytesOwner = small.createAccount('bytes@example.test', 'login-password-y');
    const bytesDevice = spy(small.device());
    await bytesDevice.signIn('bytes@example.test', 'login-password-y');
    const file = bytes => bytesDevice.rpc('begin_file', { p_request_id: randomUUID(), p_enc_meta: envelope(), p_expected_bytes: bytes, p_expected_owner: bytesOwner });
    assert.equal((await file(200)).error, null);
    await refused(file(101), 'QUOTA_EXCEEDED');
    assert.equal((await file(100)).error, null);
    const doc = () => bytesDevice.rpc('create_doc', { p_id: randomUUID(), p_enc_key: envelope(84), p_enc_meta: envelope(), p_expected_owner: bytesOwner });
    const docsMade = [];
    for (let n = 0; n < 3; n++) docsMade.push((await doc()).data);
    await refused(doc(), 'QUOTA_EXCEEDED');
    for (let n = 0; n < 2; n++) { await bytesDevice.rpc('delete_doc', { p_id: docsMade[n].id }); assert.equal((await doc()).error, null); }
    // Five rows exist counting deleted markers; they are only dropped after a week.
    await bytesDevice.rpc('delete_doc', { p_id: docsMade[2].id });
    await refused(doc(), 'QUOTA_EXCEEDED');
    small.advance(8 * 86_400_000);
    assert.equal((await doc()).error, null);
  }
  console.log('PASS limits: unfinished uploads, files awaiting cleanup, items, bytes and documents are bounded; retries are still answered');

  // --- Passphrase change -------------------------------------------------------------------
  const nextPassphrase = 'synthetic 문구 둘 two!';
  await lib.changePassphrase(mac, passphrase, nextPassphrase, ownerA, iterations);
  const rewrapped = await lib.fetchAccountKey(windows);
  await rejects(lib.unlockAccountKey(passphrase, ownerA, rewrapped), 'WRONG_PASSPHRASE');
  const reopened = await lib.unlockAccountKey(nextPassphrase, ownerA, rewrapped);
  assert.equal((await lib.listItems(windows, reopened, ownerA)).items.filter(item => item.unreadable).length, 0);
  // Two devices change it at the same moment: one wins, the other is told.
  const race = await Promise.allSettled([
    lib.changePassphrase(mac, nextPassphrase, 'synthetic 문구 셋 three', ownerA, iterations),
    lib.changePassphrase(windows, nextPassphrase, 'synthetic 문구 넷 four!', ownerA, iterations),
  ]);
  assert.deepEqual(race.map(result => result.status).sort(), ['fulfilled', 'rejected']);
  note(race.find(result => result.status === 'rejected').reason?.message);
  assert.match(String(race.find(result => result.status === 'rejected').reason?.message), /KEY_CHANGED_ELSEWHERE/);
  passphrase = race[0].status === 'fulfilled' ? 'synthetic 문구 셋 three' : 'synthetic 문구 넷 four!';
  await lib.unlockAccountKey(passphrase, ownerA, await lib.fetchAccountKey(mac));
  await rejects(lib.changePassphrase(stranger, 'not the stranger passphrase', 'another synthetic one', ownerB, iterations), 'WRONG_PASSPHRASE');
  for (const call of [...mac.calls, ...windows.calls]) assert.ok(!JSON.stringify(call.args ?? {}).includes('문구'));
  console.log('PASS passphrase: the key survives a change, the old passphrase stops working, simultaneous changes cannot overwrite each other');

  // --- Documents edited together ---------------------------------------------------------------
  const prepared = await lib.prepareDoc(macKey, ownerA, '가상 회의 메모');
  env.loseNextResponse('create_doc');
  await rejects(lib.createDoc(mac, prepared, ownerA), 'NETWORK_ERROR');
  await lib.createDoc(mac, prepared, ownerA);
  assert.deepEqual((await lib.listDocs(windows, windowsKey, ownerA)).map(doc => [doc.title, doc.unreadable]), [['가상 회의 메모', false]]);
  await refused(mac.rpc('create_doc', { p_id: prepared.id, p_enc_key: envelope(84), p_enc_meta: prepared.enc_meta, p_expected_owner: ownerA }), 'REQUEST_CONFLICT');
  await refused(stranger.rpc('create_doc', { p_id: prepared.id, p_enc_key: prepared.enc_key, p_enc_meta: prepared.enc_meta, p_expected_owner: ownerB }), 'REQUEST_CONFLICT');
  await refused(mac.rpc('create_doc', { p_id: randomUUID(), p_enc_key: 'x', p_enc_meta: prepared.enc_meta, p_expected_owner: ownerA }), 'INVALID_ENVELOPE');
  await refused(mac.rpc('create_doc', { p_id: randomUUID(), p_enc_key: prepared.enc_key, p_enc_meta: prepared.enc_meta, p_expected_owner: ownerB }), 'ACCOUNT_CHANGED');

  const transport = (device, key) => ({
    open: () => lib.openDoc(device, key, ownerA, prepared.id),
    fetch: after => lib.fetchDocUpdates(device, prepared.key, ownerA, prepared.id, after),
    append: update => lib.appendDocUpdate(device, prepared.key, ownerA, prepared.id, update),
    compact: (upto, snapshot) => lib.compactDoc(device, prepared.key, ownerA, prepared.id, upto, snapshot),
  });
  const one = lib.createDocSession(transport(mac, macKey), () => {}, { flushMs: 2, compactAfter: 6 });
  const two = lib.createDocSession(transport(windows, windowsKey), () => {}, { flushMs: 2, compactAfter: 6 });
  await one.ready(); await two.ready();
  assert.equal(two.getState().title, '가상 회의 메모');
  // Each device re-reads when the document's counter moves, as the screen does.
  const docWatches = [
    mac.watch('doc_versions', 'doc_id', prepared.id, () => void one.sync(), () => undefined),
    windows.watch('doc_versions', 'doc_id', prepared.id, () => void two.sync(), () => undefined),
  ];
  const docLeak = [];
  const strangerDocWatch = stranger.watch('doc_versions', 'doc_id', prepared.id, row => docLeak.push(row), () => undefined);
  await settle(5);
  lib.applyTextChange(one.text, '맥에서 쓴 줄 😀\n');
  lib.applyTextChange(two.text, '윈도우에서 쓴 줄\n');
  one.strokes.push([{ id: 's-mac', color: '#1d2420', width: 2.5, points: [0, 0, 10, 12] }]);
  two.strokes.push([{ id: 's-win', color: '#c0392b', width: 3, points: [5, 5, 6, 9, 8, 14] }]);
  await until(() => one.text.toString() === two.text.toString() && one.text.toString().includes('맥에서') && one.text.toString().includes('윈도우에서')
    && one.strokes.length === 2 && two.strokes.length === 2, 'documents to converge through signals alone');
  assert.deepEqual(one.strokes.toJSON(), two.strokes.toJSON());
  for (let n = 0; n < 9; n++) { lib.applyTextChange(one.text, one.text.toString() + n); await settle(5); await one.sync(); }
  await until(() => two.text.toString() === one.text.toString(), 'later edits to arrive');
  const stored = (await mac.rpc('get_doc_updates', { p_id: prepared.id, p_after_seq: 0 })).data;
  assert.equal(stored.updates.filter(row => row.kind === 'snapshot').length, 1);
  assert.ok(stored.updates.every((row, index) => index === 0 || row.seq > stored.updates[index - 1].seq));
  assert.ok(stored.updates.length < stored.head_seq);
  const late = lib.createDocSession(transport(windows, windowsKey), () => {}, { flushMs: 2 });
  await late.ready();
  assert.equal(late.text.toString(), one.text.toString());
  assert.deepEqual(late.strokes.toJSON(), one.strokes.toJSON());
  assert.ok(!JSON.stringify(stored).includes('회의') && !JSON.stringify(stored).includes('맥에서') && !JSON.stringify(stored).includes('#c0392b'));
  await lib.renameDoc(windows, prepared.key, ownerA, prepared.id, '바꾼 제목');
  assert.equal((await lib.listDocs(mac, macKey, ownerA))[0].title, '바꾼 제목');

  // The server orders and bounds the change records without reading them.
  const updateOf = length => envelope(length);
  await refused(mac.rpc('append_doc_update', { p_id: prepared.id, p_enc_update: updateOf(349532) }), 'UPDATE_TOO_LARGE');
  await refused(mac.rpc('append_doc_update', { p_id: prepared.id, p_enc_update: 'x' }), 'INVALID_ENVELOPE');
  await refused(mac.rpc('append_doc_update', { p_id: randomUUID(), p_enc_update: updateOf(40) }), 'NOT_FOUND');
  await refused(mac.rpc('compact_doc', { p_id: prepared.id, p_upto_seq: stored.head_seq + 50, p_enc_snapshot: updateOf(40) }), 'INVALID_SEQUENCE');
  await refused(mac.rpc('compact_doc', { p_id: prepared.id, p_upto_seq: 0, p_enc_snapshot: updateOf(40) }), 'INVALID_SEQUENCE');
  const snapshotSeq = stored.updates.find(row => row.kind === 'snapshot').seq;
  if (snapshotSeq > 1) await refused(mac.rpc('compact_doc', { p_id: prepared.id, p_upto_seq: snapshotSeq - 1, p_enc_snapshot: updateOf(40) }), 'INVALID_SEQUENCE');
  await refused(mac.rpc('compact_doc', { p_id: prepared.id, p_upto_seq: 1, p_enc_snapshot: updateOf(2796208) }), 'UPDATE_TOO_LARGE');
  await refused(mac.rpc('rename_doc', { p_id: prepared.id, p_enc_meta: 'x' }), 'INVALID_ENVELOPE');
  const scratch = await lib.prepareDoc(macKey, ownerA, '한도 시험');
  await lib.createDoc(mac, scratch, ownerA);
  let appended = 0;
  let full = null;
  while (!full && appended < 40) {
    const result = await mac.rpc('append_doc_update', { p_id: scratch.id, p_enc_update: updateOf(349528) });
    if (result.error) full = result.error.message; else assert.equal(result.data.seq, ++appended);
  }
  assert.match(String(full), /COMPACTION_REQUIRED/);
  assert.equal(appended, 31);
  assert.equal((await mac.rpc('compact_doc', { p_id: scratch.id, p_upto_seq: appended, p_enc_snapshot: updateOf(40) })).error, null);
  assert.equal((await mac.rpc('append_doc_update', { p_id: scratch.id, p_enc_update: updateOf(40) })).data.seq, appended + 1);
  assert.equal((await mac.rpc('get_doc_updates', { p_id: scratch.id, p_after_seq: appended - 5 })).data.updates[0].kind, 'snapshot');
  await lib.deleteDoc(mac, scratch.id);

  for (const [name, args] of [
    ['get_doc_updates', { p_id: prepared.id, p_after_seq: 0 }], ['append_doc_update', { p_id: prepared.id, p_enc_update: updateOf(40) }],
    ['compact_doc', { p_id: prepared.id, p_upto_seq: 1, p_enc_snapshot: updateOf(40) }], ['rename_doc', { p_id: prepared.id, p_enc_meta: updateOf(40) }],
    ['delete_doc', { p_id: prepared.id }],
  ]) await refused(stranger.rpc(name, args), 'NOT_FOUND');
  assert.deepEqual(await lib.listDocs(stranger, strangerKey, ownerB), []);
  assert.deepEqual(docLeak, []);
  console.log('PASS documents: two devices converge on text and strokes through signals, compaction keeps one snapshot, late devices catch up, records are bounded');

  // --- Relay between devices editing one document ----------------------------------------------
  const inbox = { mac: [], windows: [], stranger: [] };
  const status = {};
  const relayMac = mac.relay(`doc:${prepared.id}`, (event, payload) => inbox.mac.push([event, payload]), on => { status.mac = on; });
  const relayWindows = windows.relay(`doc:${prepared.id}`, (event, payload) => inbox.windows.push([event, payload]), on => { status.windows = on; });
  const relayStranger = stranger.relay(`doc:${prepared.id}`, (event, payload) => inbox.stranger.push([event, payload]), on => { status.stranger = on; });
  await until(() => status.mac === true && status.windows === true && status.stranger === false, 'relay authorization');
  const frame = await lib.sealLiveFrame(prepared.key, ownerA, prepared.id, new Uint8Array([1, 2, 3, 4]));
  relayMac.send('u', { d: frame });
  relayStranger.send('u', { d: frame });
  await until(() => inbox.windows.length === 1, 'relayed frame');
  await settle(10);
  assert.deepEqual(inbox.mac, []);
  assert.deepEqual(inbox.stranger, []);
  assert.equal(inbox.windows.length, 1);
  assert.equal(inbox.windows[0][0], 'u');
  assert.deepEqual([...await lib.openLiveFrame(prepared.key, ownerA, prepared.id, inbox.windows[0][1].d)], [1, 2, 3, 4]);
  // While signals are cut nothing is delivered and both sides are told; afterwards it works again.
  const watchStatus = [];
  const probeWatch = mac.watch('inbox_versions', 'owner_id', ownerA, () => undefined, on => watchStatus.push(on));
  await until(() => watchStatus.at(-1) === true, 'watch status');
  env.setSignals(false);
  await until(() => status.mac === false && status.windows === false && watchStatus.at(-1) === false, 'disconnect report');
  relayMac.send('u', { d: frame });
  const signalsAtCut = signals.length;
  const quiet = randomUUID();
  await lib.sendText(mac, quiet, await lib.sealTextItem(macKey, ownerA, quiet, '끊긴 동안 보낸 메모', null), ownerA);
  await settle(10);
  assert.equal(inbox.windows.length, 1);
  assert.equal(signals.length, signalsAtCut);
  env.setSignals(true);
  await until(() => status.mac === true && status.windows === true && watchStatus.at(-1) === true, 'reconnect report');
  // A missed signal is expected; the saved state is still there to be read.
  assert.ok((await lib.listItems(windows, windowsKey, ownerA)).items.some(item => item.request_id === quiet));
  relayWindows.send('ink', { d: frame });
  await until(() => inbox.mac.length === 1, 'relay after reconnect');
  assert.equal(inbox.mac[0][0], 'ink');
  console.log('PASS relay: frames reach only the same account\'s other devices, never the sender, and stop while disconnected');

  // --- Deleting a document, and signing out everywhere ---------------------------------------------
  await lib.deleteDoc(windows, prepared.id);
  await lib.deleteDoc(windows, prepared.id);
  assert.deepEqual(await lib.listDocs(mac, macKey, ownerA), []);
  await refused(mac.rpc('get_doc_updates', { p_id: prepared.id, p_after_seq: 0 }), 'NOT_FOUND');
  lib.applyTextChange(one.text, one.text.toString() + ' 지운 뒤');
  await settle(10); await one.sync();
  assert.match(String(one.getState().error?.message), /NOT_FOUND/);
  await until(() => status.mac === false, 'relay closing with its document');
  if (env.inspect) {
    const row = env.inspect().docs.find(doc => doc.id === prepared.id);
    assert.deepEqual([row.state, row.enc_key, row.enc_meta, row.updates.length], ['deleted', null, null, 0]);
  }
  for (const session of [one, two, late]) session.dispose();
  for (const subscription of [...docWatches, strangerDocWatch, relayMac, relayWindows, relayStranger, probeWatch, inboxWatch, strangerWatch]) subscription.close();

  const windowsSessions = [];
  const windowsWatch = windows.onSession(session => windowsSessions.push(session?.userId ?? null));
  await until(() => windowsSessions.length === 1, 'session report');
  assert.equal(await mac.signOut(true), true);
  await until(() => windowsSessions.at(-1) === null, 'other device signed out');
  assert.equal(await windows.session(), null);
  await refused(windows.rpc('list_items', { p_cursor: null, p_limit: 30, p_with_body: false }), 'UNAUTHENTICATED');
  assert.deepEqual(await stranger.session(), { userId: ownerB, email: 'b@example.test' });
  sessionWatch.close();
  windowsWatch.close();
  console.log('PASS cleanup: a deleted document loses its key and history and closes its channel; signing out everywhere ends the other device\'s session');

  // --- One shared document per inbox text ---------------------------------------------
  {
    const desk = await makeEnv();
    const owner = desk.createAccount('desk@example.test', 'login-password-desk');
    desk.createAccount('other@example.test', 'login-password-other');
    const one = spy(desk.device());
    const two = spy(desk.device());
    const other = spy(desk.device());
    await one.signIn('desk@example.test', 'login-password-desk');
    await two.signIn('desk@example.test', 'login-password-desk');
    await other.signIn('other@example.test', 'login-password-other');
    const { key } = await lib.createAccountKey('synthetic passphrase', owner, iterations);
    const itemId = randomUUID();
    const source = '첫 줄 😀\n\tnpm run dev\n';
    let reads = 0;
    const body = async () => { reads++; return source; };
    const textOf = async (device, id) => {
      const opened = await lib.openDoc(device, key, owner, id);
      const doc = new Y.Doc();
      for (const row of opened.updates) Y.applyUpdate(doc, row.data);
      return { text: doc.getText('body').toString(), doc, opened };
    };

    // Every device derives the same id, and pressing again opens the same document.
    assert.match(await lib.docIdForItem(owner, itemId, 0), /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(await lib.docIdForItem(owner.toUpperCase(), itemId.toUpperCase(), 0), await lib.docIdForItem(owner, itemId, 0));
    assert.notEqual(await lib.docIdForItem(owner, itemId, 1), await lib.docIdForItem(owner, itemId, 0));
    const first = await lib.openDocForItem(one, key, owner, itemId, '  ', body);
    assert.equal(first, await lib.docIdForItem(owner, itemId, 0));
    assert.equal(await lib.openDocForItem(two, key, owner, itemId, '다른 제목', body), first);
    assert.equal(await lib.openDocForItem(one, key, owner, itemId, '  ', body), first);
    assert.equal(reads, 1);
    assert.equal((await lib.listDocs(one, key, owner)).length, 1);
    assert.equal((await lib.listDocs(one, key, owner))[0].title, '제목 없음');
    assert.equal((await textOf(two, first)).text, source);
    assert.ok(!one.calls.some(call => JSON.stringify(call.args ?? {}).includes('npm run dev')));

    // An edit made on one device is what the other device opens: not the original text.
    const editing = await textOf(one, first);
    const before = Y.encodeStateVector(editing.doc);
    editing.doc.getText('body').insert(0, '수정함: ');
    await lib.appendDocUpdate(one, editing.opened.key, owner, first, new Uint8Array(Y.encodeStateAsUpdate(editing.doc, before)));
    assert.equal(await lib.openDocForItem(two, key, owner, itemId, '', body), first);
    assert.equal((await textOf(two, first)).text, '수정함: ' + source);
    assert.equal(reads, 1);

    // Two devices pressing at the same moment end with one document and the text once.
    const racedItem = randomUUID();
    const [a, b] = await Promise.all([
      lib.openDocForItem(one, key, owner, racedItem, '경주', body),
      lib.openDocForItem(two, key, owner, racedItem, '경주', body),
    ]);
    assert.equal(a, b);
    assert.equal((await textOf(one, a)).text, source);
    assert.equal((await lib.listDocs(one, key, owner)).length, 2);

    // Lost answers: the creation or the first write is repeated without doubling anything.
    const lostItem = randomUUID();
    desk.loseNextResponse('create_doc');
    await rejects(lib.openDocForItem(one, key, owner, lostItem, '유실', body), 'NETWORK_ERROR');
    const afterLostCreate = await lib.openDocForItem(one, key, owner, lostItem, '유실', body);
    assert.equal((await textOf(one, afterLostCreate)).text, source);
    const lostWrite = randomUUID();
    desk.loseNextResponse('append_doc_update');
    await rejects(lib.openDocForItem(one, key, owner, lostWrite, '유실', body), 'NETWORK_ERROR');
    const afterLostWrite = await lib.openDocForItem(two, key, owner, lostWrite, '유실', body);
    assert.equal((await textOf(one, afterLostWrite)).text, source);

    // A creator that stopped before writing the text: the next device writes it.
    const stalled = randomUUID();
    await lib.createDoc(one, await lib.prepareDoc(key, owner, '멈춤', await lib.docIdForItem(owner, stalled, 0)), owner);
    const repaired = await lib.openDocForItem(two, key, owner, stalled, '멈춤', body);
    assert.equal((await textOf(one, repaired)).text, source);

    // After the document is deleted, both devices move on to the same next one.
    await lib.deleteDoc(one, first);
    const second = await lib.openDocForItem(two, key, owner, itemId, '다시', body);
    assert.equal(second, await lib.docIdForItem(owner, itemId, 1));
    assert.equal(await lib.openDocForItem(one, key, owner, itemId, '다시', body), second);
    assert.equal((await textOf(one, second)).text, source);

    // Another account that knows the item id arrives at a different document of its own.
    const otherId = (await other.session()).userId;
    const otherKey = (await lib.createAccountKey('another synthetic passphrase', otherId, iterations)).key;
    const foreign = await lib.openDocForItem(other, otherKey, otherId, racedItem, '남의 것', async () => '남의 글');
    assert.notEqual(foreign, a);
    assert.equal(foreign, await lib.docIdForItem(otherId, racedItem, 0));
    assert.equal((await textOf(one, a)).text, source);
    await rejects(lib.openDoc(other, otherKey, otherId, a), 'NOT_FOUND');
    console.log('PASS item documents: an inbox text has one document on every device; repeats, races, lost answers and deletion never fork or double it');
  }

  // --- Invite-only sign-up -----------------------------------------------------------
  {
    const club = await makeEnv();
    const adminId = club.createAccount('admin@example.test', 'login-password-admin');
    club.createAccount('member@example.test', 'login-password-member');
    club.makeAdmin(adminId);
    const admin = spy(club.device());
    const member = spy(club.device());
    const guest = spy(club.device());
    const guestTwo = spy(club.device());
    await admin.signIn('admin@example.test', 'login-password-admin');
    await member.signIn('member@example.test', 'login-password-member');

    // Only an administrator sees, issues or withdraws invites.
    assert.equal(await lib.isAdmin(member), false);
    assert.equal(await lib.isAdmin(admin), true);
    const single = await lib.prepareInvite({ maxUses: 1, lifetime: 86400, emailRule: '' });
    assert.match(single.code, lib.INVITE_CODE_PATTERN);
    assert.match(single.hash, /^[0-9a-f]{64}$/);
    assert.notEqual((await lib.prepareInvite({ maxUses: 1, lifetime: 86400, emailRule: '' })).code, single.code);
    await rejects(lib.createInvite(member, single), 'FORBIDDEN');
    await rejects(lib.listInvites(member), 'FORBIDDEN');
    await rejects(lib.createInvite(guest, single), 'AUTH_REQUIRED');

    // A lost response is retried with the same invite; nothing is issued twice.
    club.loseNextResponse('create_invite');
    await rejects(lib.createInvite(admin, single), 'NETWORK_ERROR');
    const issued = await lib.createInvite(admin, single);
    assert.equal((await lib.createInvite(admin, single)).id, issued.id);
    assert.equal((await lib.listInvites(admin)).length, 1);
    await rejects(lib.createInvite(admin, { ...single, terms: { ...single.terms, maxUses: 3 } }), 'INVALID_INVITE');
    for (const bad of [{ hash: 'abc' }, { hash: single.hash.toUpperCase() }, { terms: { maxUses: 0, lifetime: 86400, emailRule: '' } },
      { terms: { maxUses: 101, lifetime: 86400, emailRule: '' } }, { terms: { maxUses: 1, lifetime: 60, emailRule: '' } },
      { terms: { maxUses: 1, lifetime: 86400, emailRule: 'nonsense' } }]) {
      const fresh = await lib.prepareInvite({ maxUses: 1, lifetime: 86400, emailRule: '' });
      await rejects(lib.createInvite(admin, { ...fresh, ...bad }), 'INVALID_INVITE');
    }
    // The server is given a fingerprint, never the code.
    assert.ok(!admin.calls.some(call => JSON.stringify(call.args ?? {}).includes(single.code)));
    assert.ok(!JSON.stringify(await lib.listInvites(admin)).includes(single.hash));

    // Without a valid code no account is made, and every refusal reads the same.
    const unknown = await lib.prepareInvite({ maxUses: 1, lifetime: 86400, emailRule: '' });
    assert.equal(await guest.signUp('new@example.test', 'a-long-password', unknown.code), 'invite');
    assert.equal(await guest.signUp('new@example.test', 'a-long-password', 'short'), 'invite');
    assert.equal(await guest.signUp('new@example.test', 'a-long-password', ''), 'invite');
    assert.equal(await guest.session(), null);
    assert.equal(await guest.signIn('new@example.test', 'a-long-password'), false);
    // An address that already has an account is refused without spending the code.
    assert.equal(await guest.signUp('member@example.test', 'a-long-password', single.code), 'rejected');
    assert.equal((await lib.listInvites(admin))[0].used_count, 0);

    // One code admits one account, even when two devices use it at the same moment.
    const outcomes = await Promise.all([
      guest.signUp('new@example.test', 'a-long-password', single.code),
      guestTwo.signUp('other@example.test', 'another-long-password', single.code),
    ]);
    assert.deepEqual([...outcomes].sort(), ['invite', 'ok']);
    const joined = outcomes[0] === 'ok' ? guest : guestTwo;
    const session = await joined.session();
    assert.ok(session && session.userId);
    assert.equal(await lib.isAdmin(joined), false);
    assert.equal((await joined.rpc('get_account_key')).data, null);
    const [spent] = await lib.listInvites(admin);
    assert.equal(spent.used_count, 1);
    assert.equal(lib.inviteState(spent, Date.parse(spent.created_at)), 'used');

    // Terms: a number of uses, one address, one domain, a lifetime, and withdrawal.
    const visitor = () => spy(club.device());
    const pair = await lib.prepareInvite({ maxUses: 2, lifetime: 86400, emailRule: '' });
    await lib.createInvite(admin, pair);
    assert.equal(await visitor().signUp('p1@example.test', 'a-long-password', pair.code), 'ok');
    assert.equal(await visitor().signUp('p2@example.test', 'a-long-password', pair.code), 'ok');
    assert.equal(await visitor().signUp('p3@example.test', 'a-long-password', pair.code), 'invite');

    const pinned = await lib.prepareInvite({ maxUses: 1, lifetime: 86400, emailRule: lib.normalizeEmailRule(' Pinned@Example.Test ') });
    await lib.createInvite(admin, pinned);
    assert.equal(await visitor().signUp('someone@example.test', 'a-long-password', pinned.code), 'invite');
    assert.equal(await visitor().signUp('PINNED@example.test', 'a-long-password', pinned.code), 'ok');

    const domain = await lib.prepareInvite({ maxUses: 5, lifetime: 86400, emailRule: '@corp.example.test' });
    await lib.createInvite(admin, domain);
    assert.equal(await visitor().signUp('x@evilcorp.example.test', 'a-long-password', domain.code), 'invite');
    assert.equal(await visitor().signUp('x@corp.example.test.evil.test', 'a-long-password', domain.code), 'invite');
    assert.equal(await visitor().signUp('x@corp.example.test', 'a-long-password', domain.code), 'ok');

    const brief = await lib.prepareInvite({ maxUses: 1, lifetime: 86400, emailRule: '' });
    await lib.createInvite(admin, brief);
    club.advance(86400 * 1000);
    assert.equal(await visitor().signUp('late@example.test', 'a-long-password', brief.code), 'invite');

    const withdrawn = await lib.prepareInvite({ maxUses: 1, lifetime: 604800, emailRule: '' });
    const { id: withdrawnId } = await lib.createInvite(admin, withdrawn);
    await rejects(lib.revokeInvite(member, withdrawnId), 'FORBIDDEN');
    await lib.revokeInvite(admin, withdrawnId);
    await lib.revokeInvite(admin, withdrawnId);
    await rejects(lib.revokeInvite(admin, randomUUID()), 'NOT_FOUND');
    assert.equal(await visitor().signUp('gone@example.test', 'a-long-password', withdrawn.code), 'invite');
    assert.equal(lib.inviteState((await lib.listInvites(admin)).find(invite => invite.id === withdrawnId), Date.now()), 'revoked');

    // What the screens accept as a code or an address rule.
    assert.equal(lib.normalizeInviteCode(`  https://app.example.test/#invite=${single.code} `), single.code);
    assert.equal(lib.normalizeInviteCode(single.code), single.code);
    assert.equal(lib.normalizeInviteCode(single.code + 'x'), null);
    assert.equal(lib.normalizeInviteCode('#invite='), null);
    assert.equal(lib.normalizeEmailRule(''), '');
    assert.equal(lib.normalizeEmailRule('a@b@c.test'), null);
    assert.equal(lib.normalizeEmailRule('@Example.Test'), '@example.test');
    console.log('PASS invites: only an administrator issues codes; a code admits its number of accounts once, within its terms, and the server never receives it before use');
  }

  // --- Sharing one document with another account --------------------------------------
  {
    const town = await makeEnv();
    const annId = town.createAccount('ann@example.test', 'login-password-ann');
    const benId = town.createAccount('ben@example.test', 'login-password-ben');
    const calId = town.createAccount('cal@example.test', 'login-password-cal');
    town.createAccount('dee@example.test', 'login-password-dee');
    const ann = spy(town.device());
    const annPhone = spy(town.device());
    const ben = spy(town.device());
    const cal = spy(town.device());
    const dee = spy(town.device());
    await ann.signIn('ann@example.test', 'login-password-ann');
    await annPhone.signIn('ann@example.test', 'login-password-ann');
    await ben.signIn('ben@example.test', 'login-password-ben');
    await cal.signIn('cal@example.test', 'login-password-cal');
    await dee.signIn('dee@example.test', 'login-password-dee');
    const annKey = await lib.setUpAccountKey(ann, 'ann synthetic passphrase', annId, iterations);
    const benKey = await lib.setUpAccountKey(ben, 'ben synthetic passphrase', benId, iterations);
    const calKey = await lib.setUpAccountKey(cal, 'cal synthetic passphrase', calId, iterations);

    // Key pairs: two devices setting up at once end with one pair; the private half is sealed.
    await refused(ann.rpc('init_share_key', { p_public_key: 'short', p_enc_private_key: envelope(200), p_expected_owner: annId }), 'INVALID_SHARE_KEY');
    await refused(ann.rpc('init_share_key', { p_public_key: 'A'.repeat(122) + '==', p_enc_private_key: envelope(200), p_expected_owner: benId }), 'ACCOUNT_CHANGED');
    const [annPair, annPhonePair] = await Promise.all([lib.ensureShareKeys(ann, annKey, annId), lib.ensureShareKeys(annPhone, annKey, annId)]);
    assert.equal(annPair.publicKey, annPhonePair.publicKey);
    assert.equal((await lib.ensureShareKeys(ann, annKey, annId)).publicKey, annPair.publicKey);
    const benPair = await lib.ensureShareKeys(ben, benKey, benId);
    const calPair = await lib.ensureShareKeys(cal, calKey, calId);
    assert.notEqual(benPair.publicKey, annPair.publicKey);
    const storedPair = town.inspect().shareKeys.get(annId);
    await rejects(lib.openShareKeys(benKey, annId, storedPair), 'DECRYPT_FAILED');
    await rejects(lib.openShareKeys(annKey, benId, storedPair), 'DECRYPT_FAILED');
    assert.match(await lib.shareFingerprint(annPair.publicKey), /^[0-9a-f]{4}( [0-9a-f]{4}){3}$/);
    assert.notEqual(await lib.shareFingerprint(annPair.publicKey), await lib.shareFingerprint(benPair.publicKey));

    // Looking someone up: an unknown address and an account without a pair answer the same.
    const benTarget = await lib.findShareTarget(ann, '  BEN@example.test ');
    assert.deepEqual(benTarget, { user_id: benId, public_key: benPair.publicKey });
    await rejects(lib.findShareTarget(ann, 'nobody@example.test'), 'NOT_FOUND');
    await rejects(lib.findShareTarget(ann, 'dee@example.test'), 'NOT_FOUND');
    const calTarget = await lib.findShareTarget(ann, 'cal@example.test');

    // Before sharing, the document does not exist for anyone else.
    const shared = await lib.prepareDoc(annKey, annId, '함께 보는 문서');
    await lib.createDoc(ann, shared, annId);
    const first = new Y.Doc();
    first.getText('body').insert(0, '처음 내용');
    await lib.appendDocUpdate(ann, shared.key, annId, shared.id, Y.encodeStateAsUpdate(first));
    await refused(ben.rpc('get_doc_updates', { p_id: shared.id, p_after_seq: 0 }), 'NOT_FOUND');
    await refused(ben.rpc('append_doc_update', { p_id: shared.id, p_enc_update: envelope() }), 'NOT_FOUND');
    await refused(ben.rpc('compact_doc', { p_id: shared.id, p_upto_seq: 1, p_enc_snapshot: envelope() }), 'NOT_FOUND');
    await refused(ben.rpc('list_doc_shares', { p_id: shared.id }), 'NOT_FOUND');
    await refused(ben.rpc('unshare_doc', { p_id: shared.id, p_member_id: benId }), 'NOT_FOUND');
    await refused(ben.rpc('share_doc', { p_id: shared.id, p_member_id: calId, p_enc_key: envelope(84), p_role: 'edit' }), 'NOT_FOUND');
    assert.deepEqual(await lib.listDocs(ben, benKey, benId, benPair), []);

    // Sharing: refusals first, then one member who may edit.
    await rejects(lib.shareDoc(ann, annKey, annPair, annId, shared.id, { user_id: annId, public_key: annPair.publicKey }, 'edit'), 'INVALID_SHARE');
    await refused(ann.rpc('share_doc', { p_id: shared.id, p_member_id: annId, p_enc_key: envelope(84), p_role: 'edit' }), 'INVALID_SHARE');
    await refused(ann.rpc('share_doc', { p_id: shared.id, p_member_id: benId, p_enc_key: envelope(84), p_role: 'own' }), 'INVALID_SHARE');
    await refused(ann.rpc('share_doc', { p_id: shared.id, p_member_id: benId, p_enc_key: 'x', p_role: 'edit' }), 'INVALID_ENVELOPE');
    await refused(ann.rpc('share_doc', { p_id: shared.id, p_member_id: randomUUID(), p_enc_key: envelope(84), p_role: 'edit' }), 'NOT_FOUND');
    await refused(ann.rpc('share_doc', { p_id: randomUUID(), p_member_id: benId, p_enc_key: envelope(84), p_role: 'edit' }), 'NOT_FOUND');
    town.loseNextResponse('share_doc');
    await rejects(lib.shareDoc(ann, annKey, annPair, annId, shared.id, benTarget, 'edit'), 'NETWORK_ERROR');
    await lib.shareDoc(ann, annKey, annPair, annId, shared.id, benTarget, 'edit');
    assert.deepEqual((await lib.listDocMembers(ann, shared.id)).map(member => [member.member_id, member.email, member.role, member.public_key]),
      [[benId, 'ben@example.test', 'edit', benPair.publicKey]]);

    // The member lists, opens and edits it; every envelope stays bound to the owner's id.
    const [listed] = await lib.listDocs(ben, benKey, benId, benPair);
    assert.deepEqual([listed.id, listed.title, listed.owner_id, listed.owner_email, listed.role, listed.unreadable],
      [shared.id, '함께 보는 문서', annId, 'ann@example.test', 'edit', false]);
    assert.equal((await lib.listDocs(ben, benKey, benId, null))[0].unreadable, true);
    const benView = await lib.openDoc(ben, benKey, benId, shared.id, benPair);
    assert.deepEqual([benView.owner_id, benView.role, benView.title], [annId, 'edit', '함께 보는 문서']);
    const benCopy = new Y.Doc();
    for (const row of benView.updates) Y.applyUpdate(benCopy, row.data);
    assert.equal(benCopy.getText('body').toString(), '처음 내용');
    benCopy.getText('body').insert(0, '벤이 쓴 줄\n');
    const seq = await lib.appendDocUpdate(ben, benView.key, annId, shared.id, Y.encodeStateAsUpdate(benCopy));
    const annCopy = new Y.Doc();
    for (const row of (await lib.openDoc(ann, annKey, annId, shared.id, annPair)).updates) Y.applyUpdate(annCopy, row.data);
    assert.equal(annCopy.getText('body').toString(), '벤이 쓴 줄\n처음 내용');
    await lib.compactDoc(ben, benView.key, annId, shared.id, seq, Y.encodeStateAsUpdate(benCopy));
    // Owner-only operations stay closed to a member, as if the document were not there.
    await refused(ben.rpc('rename_doc', { p_id: shared.id, p_enc_meta: envelope() }), 'NOT_FOUND');
    await refused(ben.rpc('delete_doc', { p_id: shared.id }), 'NOT_FOUND');
    await refused(ben.rpc('list_doc_shares', { p_id: shared.id }), 'NOT_FOUND');
    await refused(ben.rpc('share_doc', { p_id: shared.id, p_member_id: calId, p_enc_key: envelope(84), p_role: 'edit' }), 'NOT_FOUND');
    await refused(ben.rpc('unshare_doc', { p_id: shared.id, p_member_id: calId }), 'NOT_FOUND');
    // A third account still sees nothing, and what the server holds is not the key.
    await refused(cal.rpc('get_doc_updates', { p_id: shared.id, p_after_seq: 0 }), 'NOT_FOUND');
    const serverCopy = town.inspect().docs.find(doc => doc.id === shared.id);
    const wrappedForBen = serverCopy.shares.get(benId).enc_key;
    await rejects(lib.unwrapSharedDocKey(calPair, annPair.publicKey, wrappedForBen, annId, shared.id, benId), 'DECRYPT_FAILED');
    await rejects(lib.unwrapSharedDocKey(calPair, annPair.publicKey, wrappedForBen, annId, shared.id, calId), 'DECRYPT_FAILED');
    // The wrapped key works for this owner, document and member only, and not when altered.
    const other = await lib.prepareDoc(annKey, annId, '다른 문서');
    await lib.createDoc(ann, other, annId);
    await rejects(lib.unwrapSharedDocKey(benPair, annPair.publicKey, wrappedForBen, annId, other.id, benId), 'DECRYPT_FAILED');
    await rejects(lib.unwrapSharedDocKey(benPair, annPair.publicKey, wrappedForBen, benId, shared.id, benId), 'DECRYPT_FAILED');
    await rejects(lib.unwrapSharedDocKey(benPair, annPair.publicKey, wrappedForBen, annId, shared.id, calId), 'DECRYPT_FAILED');
    await rejects(lib.unwrapSharedDocKey(benPair, calPair.publicKey, wrappedForBen, annId, shared.id, benId), 'DECRYPT_FAILED');
    const altered = lib.fromBase64(wrappedForBen);
    altered[altered.length - 1] ^= 1;
    await rejects(lib.unwrapSharedDocKey(benPair, annPair.publicKey, lib.toBase64(altered), annId, shared.id, benId), 'DECRYPT_FAILED');
    await rejects(lib.unwrapSharedDocKey(benPair, 'not a key', wrappedForBen, annId, shared.id, benId), 'DECRYPT_FAILED');
    await lib.unwrapSharedDocKey(benPair, annPair.publicKey, wrappedForBen, annId, shared.id, benId);
    // The account key cannot open a member's copy, and the member's pair cannot open the owner's.
    assert.ok(![...ann.calls, ...ben.calls].some(call => JSON.stringify(call.args ?? {}).includes('처음 내용')));

    // Change signals and the live channel reach the member; a viewer listens but cannot send.
    const benSignals = [];
    const calSignals = [];
    const benWatch = ben.watch('doc_versions', 'doc_id', shared.id, row => benSignals.push(row.head_seq), () => undefined);
    const calWatch = cal.watch('doc_versions', 'doc_id', shared.id, row => calSignals.push(row.head_seq), () => undefined);
    const heard = { ann: [], ben: [], cal: [] };
    const status = {};
    const annLive = ann.relay(`doc:${shared.id}`, (event, payload) => heard.ann.push([event, payload.n]), connected => { status.ann = connected; });
    const benLive = ben.relay(`doc:${shared.id}`, (event, payload) => heard.ben.push([event, payload.n]), connected => { status.ben = connected; });
    const calLive = cal.relay(`doc:${shared.id}`, (event, payload) => heard.cal.push([event, payload.n]), connected => { status.cal = connected; });
    await until(() => status.ann === true && status.ben === true && status.cal === false, 'channels settled');
    await lib.appendDocUpdate(ann, shared.key, annId, shared.id, Y.encodeStateAsUpdate(first));
    await until(() => benSignals.length === 1, 'member receives the change signal');
    benLive.send('u', { n: 1 });
    annLive.send('u', { n: 2 });
    await until(() => heard.ann.length === 1 && heard.ben.length === 1, 'live frames between owner and member');
    assert.deepEqual([heard.ann, heard.ben, heard.cal, calSignals], [[['u', 1]], [['u', 2]], [], []]);

    // Reduced to viewing: reads continue, writes and live sending are refused.
    await lib.shareDoc(ann, annKey, annPair, annId, shared.id, benTarget, 'view');
    assert.equal((await lib.listDocMembers(ann, shared.id)).length, 1);
    const viewed = await lib.openDoc(ben, benKey, benId, shared.id, benPair);
    assert.equal(viewed.role, 'view');
    assert.equal((await lib.listDocs(ben, benKey, benId, benPair))[0].role, 'view');
    await rejects(lib.appendDocUpdate(ben, viewed.key, annId, shared.id, Y.encodeStateAsUpdate(benCopy)), 'READ_ONLY');
    await rejects(lib.compactDoc(ben, viewed.key, annId, shared.id, viewed.head_seq, Y.encodeStateAsUpdate(benCopy)), 'READ_ONLY');
    benLive.send('u', { n: 3 });
    annLive.send('u', { n: 4 });
    await until(() => heard.ben.length === 2, 'viewer still listens');
    await settle(10);
    assert.deepEqual(heard.ann, [['u', 1]]);

    // A document holds a bounded number of members.
    const crowded = await makeEnv({ docMembers: 1 });
    if (crowded.limitsApplied) {
      const hostId = crowded.createAccount('host@example.test', 'login-password-host');
      const guestIds = ['g1', 'g2'].map(name => crowded.createAccount(`${name}@example.test`, `login-password-${name}`));
      const host = spy(crowded.device());
      await host.signIn('host@example.test', 'login-password-host');
      const hostKey = await lib.setUpAccountKey(host, 'host synthetic passphrase', hostId, iterations);
      const hostPair = await lib.ensureShareKeys(host, hostKey, hostId);
      const targets = [];
      for (const [index, name] of ['g1', 'g2'].entries()) {
        const guest = spy(crowded.device());
        await guest.signIn(`${name}@example.test`, `login-password-${name}`);
        const guestKey = await lib.setUpAccountKey(guest, `${name} synthetic passphrase`, guestIds[index], iterations);
        await lib.ensureShareKeys(guest, guestKey, guestIds[index]);
        targets.push(await lib.findShareTarget(host, `${name}@example.test`));
      }
      const full = await lib.prepareDoc(hostKey, hostId, '정원이 찬 문서');
      await lib.createDoc(host, full, hostId);
      await lib.shareDoc(host, hostKey, hostPair, hostId, full.id, targets[0], 'edit');
      await rejects(lib.shareDoc(host, hostKey, hostPair, hostId, full.id, targets[1], 'edit'), 'QUOTA_EXCEEDED');
      await lib.shareDoc(host, hostKey, hostPair, hostId, full.id, targets[0], 'view');
    }

    // Leaving and removal: access ends at once, for reads, signals and the channel.
    await lib.shareDoc(ann, annKey, annPair, annId, shared.id, calTarget, 'edit');
    await until(() => status.cal === false, 'a channel opened before sharing stays closed until reopened');
    await lib.unshareDoc(cal, shared.id, calId);
    await refused(cal.rpc('get_doc_updates', { p_id: shared.id, p_after_seq: 0 }), 'NOT_FOUND');
    await rejects(lib.unshareDoc(cal, shared.id, calId), 'NOT_FOUND');
    await lib.unshareDoc(ann, shared.id, benId);
    await lib.unshareDoc(ann, shared.id, benId);
    await until(() => status.ben === false, 'removed member leaves the channel');
    await refused(ben.rpc('get_doc_updates', { p_id: shared.id, p_after_seq: 0 }), 'NOT_FOUND');
    await refused(ben.rpc('append_doc_update', { p_id: shared.id, p_enc_update: envelope() }), 'NOT_FOUND');
    assert.deepEqual(await lib.listDocs(ben, benKey, benId, benPair), []);
    const signalsBefore = benSignals.length;
    await lib.appendDocUpdate(ann, shared.key, annId, shared.id, Y.encodeStateAsUpdate(first));
    annLive.send('u', { n: 5 });
    await settle(10);
    assert.equal(benSignals.length, signalsBefore);
    assert.equal(heard.ben.length, 2);

    // Deleting a document ends its shares.
    await lib.shareDoc(ann, annKey, annPair, annId, shared.id, benTarget, 'edit');
    await lib.deleteDoc(ann, shared.id);
    await refused(ben.rpc('get_doc_updates', { p_id: shared.id, p_after_seq: 0 }), 'NOT_FOUND');
    assert.deepEqual(await lib.listDocs(ben, benKey, benId, benPair), []);
    assert.equal(town.inspect().docs.find(doc => doc.id === shared.id).shares.size, 0);
    for (const channel of [annLive, benLive, calLive, benWatch, calWatch]) channel.close();
    console.log('PASS sharing: a document opens only for its owner and the members it was wrapped for; viewers cannot write; removal and deletion end access');
  }

  const missing = ERROR_NAMES.filter(name => !seen.has(name));
  assert.deepEqual(missing, [], `error names never produced: ${missing.join(', ')}`);
  console.log(`PASS errors: all ${ERROR_NAMES.length} contract error names were produced by the server at least once`);
}

const dir = await mkdtemp(join(tmpdir(), 'dtsync-contract-'));
try {
  const root = process.cwd();
  const entry = join(dir, 'entry.ts');
  await writeFile(entry, [
    `export * from '${root}/packages/shared/src/inbox/crypto';`,
    `export * from '${root}/packages/shared/src/inbox/vault';`,
    `export * from '${root}/packages/shared/src/inbox/text';`,
    `export { sealFile, beginFile, finishFile, downloadFile } from '${root}/packages/shared/src/inbox/files';`,
    `export * from '${root}/packages/shared/src/inbox/docs';`,
    `export * from '${root}/packages/shared/src/inbox/invites';`,
    `export * from '${root}/packages/shared/src/inbox/sharing';`,
    `export * from '${root}/apps/web/src/files/upload';`,
    `export * from '${root}/apps/web/src/docs/docSession';`,
    `export * from '${root}/apps/web/src/backend/memory';`,
    `export * from '${root}/apps/web/src/docs/fromText';`,
    `export * as Y from 'yjs';`,
  ].join('\n'));
  const output = join(dir, 'bundle.mjs');
  await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', outfile: output, logLevel: 'silent', nodePaths: [join(root, 'node_modules')] });
  const lib = await import(pathToFileURL(output));

  // The in-memory implementation, with the operations only a server operator has.
  const makeEnv = limits => {
    const store = lib.createMemoryStore(limits ? { limits } : {});
    return {
      limitsApplied: true,
      stats: store.stats,
      device: () => lib.createMemoryBackend(store),
      createAccount: (email, password) => store.createAccount(email, password),
      makeAdmin: userId => store.makeAdmin(userId),
      advance: ms => store.advance(ms),
      loseNextResponse: operation => store.loseNextResponse(operation),
      interruptNextUpload: chunks => store.interruptNextUpload(chunks),
      setSignals: connected => store.setSignals(connected),
      expireItems: () => store.expireItems(),
      cleanDeletedFiles: () => store.cleanDeletedFiles(),
      inspect: () => store.inspect(),
    };
  };
  await runContract(lib, makeEnv);
} finally {
  await rm(dir, { recursive: true, force: true });
}
