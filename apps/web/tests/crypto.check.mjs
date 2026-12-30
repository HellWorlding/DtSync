// Run from repository root: node apps/web/tests/crypto.check.mjs
// Synthetic keys and content only. Checks the device-side encryption without a server.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const dir = await mkdtemp(join(tmpdir(), 'dtsync-crypto-'));
try {
  const entry = join(dir, 'entry.ts');
  const root = process.cwd();
  await writeFile(entry, ['crypto', 'text', 'files', 'vault'].map(name => `export * from '${root}/packages/shared/src/inbox/${name}';`).join('\n'));
  const output = join(dir, 'bundle.mjs');
  await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', outfile: output, logLevel: 'silent' });
  const lib = await import(pathToFileURL(output));
  const owner = '00000000-0000-4000-8000-000000000001';
  const other = '00000000-0000-4000-8000-000000000002';
  const passphrase = '가상 암호화 문구 synthetic';
  const fails = (promise, code) => assert.rejects(promise, error => error.message === code);

  // Account key: wrapped by the passphrase, opened only by the same passphrase and account.
  const { key, wrapped } = await lib.createAccountKey(passphrase, owner, lib.MIN_KDF_ITERATIONS);
  assert.equal(key.extractable, false);
  assert.match(wrapped.salt, /^[A-Za-z0-9+/]{22,44}={0,2}$/);
  assert.equal(wrapped.wrapped_key.length, 84);
  assert.ok(!JSON.stringify(wrapped).includes(passphrase));
  const reopened = await lib.openAccountKey(passphrase, owner, wrapped);
  await fails(lib.openAccountKey(passphrase + '!', owner, wrapped), 'WRONG_PASSPHRASE');
  await fails(lib.openAccountKey(passphrase, other, wrapped), 'WRONG_PASSPHRASE');
  await fails(lib.openAccountKey(passphrase, owner, { ...wrapped, iterations: 1000 }), 'INVALID_ACCOUNT_KEY');
  await fails(lib.createAccountKey('short', owner), 'PASSPHRASE_TOO_SHORT');
  // macOS may deliver decomposed Hangul; Windows composed. Both must open the same key.
  await lib.openAccountKey(passphrase.normalize('NFD'), owner, wrapped);

  // Changing the passphrase re-wraps the same key: old items stay readable, the old passphrase stops working.
  {
    const changeRequest = '10000000-0000-4000-8000-0000000000aa';
    const before = await lib.sealText(key, '문구를 바꾸기 전에 보낸 가상 메모', lib.itemContext(owner, changeRequest, 'body'));
    const nextPassphrase = '새로 정한 가상 문구 synthetic';
    const rewrapped = await lib.rewrapAccountKey(passphrase, nextPassphrase, owner, wrapped, lib.MIN_KDF_ITERATIONS);
    assert.notEqual(rewrapped.wrapped_key, wrapped.wrapped_key);
    assert.notEqual(rewrapped.salt, wrapped.salt);
    assert.equal(rewrapped.wrapped_key.length, 84);
    assert.match(rewrapped.salt, /^[A-Za-z0-9+/]{22,44}={0,2}$/);
    assert.ok(!JSON.stringify(rewrapped).includes(nextPassphrase) && !JSON.stringify(rewrapped).includes(passphrase));
    const afterChange = await lib.openAccountKey(nextPassphrase, owner, rewrapped);
    assert.equal(afterChange.extractable, false);
    assert.equal(await lib.openText(afterChange, before, lib.itemContext(owner, changeRequest, 'body')), '문구를 바꾸기 전에 보낸 가상 메모');
    await fails(lib.openAccountKey(passphrase, owner, rewrapped), 'WRONG_PASSPHRASE');
    await lib.openAccountKey(nextPassphrase.normalize('NFD'), owner, rewrapped);
    const fromDecomposed = await lib.rewrapAccountKey(passphrase.normalize('NFD'), nextPassphrase.normalize('NFD'), owner, wrapped, lib.MIN_KDF_ITERATIONS);
    await lib.openAccountKey(nextPassphrase.normalize('NFC'), owner, fromDecomposed);
    await fails(lib.rewrapAccountKey(passphrase + '!', nextPassphrase, owner, wrapped, lib.MIN_KDF_ITERATIONS), 'WRONG_PASSPHRASE');
    await fails(lib.rewrapAccountKey(passphrase, nextPassphrase, other, wrapped, lib.MIN_KDF_ITERATIONS), 'WRONG_PASSPHRASE');
    await fails(lib.rewrapAccountKey(passphrase, passphrase, owner, wrapped, lib.MIN_KDF_ITERATIONS), 'PASSPHRASE_UNCHANGED');
    await fails(lib.rewrapAccountKey(passphrase, passphrase.normalize('NFD'), owner, wrapped, lib.MIN_KDF_ITERATIONS), 'PASSPHRASE_UNCHANGED');
    await fails(lib.rewrapAccountKey(passphrase, 'short', owner, wrapped, lib.MIN_KDF_ITERATIONS), 'PASSPHRASE_TOO_SHORT');
    await fails(lib.rewrapAccountKey(passphrase, nextPassphrase, owner, wrapped, 1000), 'INVALID_ACCOUNT_KEY');
    // The server swaps the record only if it still holds the one this device read.
    let record = wrapped;
    const requests = [];
    const vaultClient = { rpc: async (name, args) => {
      if (name === 'get_account_key') return { data: record, error: null };
      requests.push(args);
      if (args.p_old_wrapped_key !== record.wrapped_key) return { data: null, error: { message: 'KEY_CHANGED_ELSEWHERE' } };
      record = { salt: args.p_salt, iterations: args.p_iterations, wrapped_key: args.p_wrapped_key };
      return { data: record, error: null };
    } };
    await lib.changePassphrase(vaultClient, passphrase, nextPassphrase, owner, lib.MIN_KDF_ITERATIONS);
    assert.deepEqual(Object.keys(requests[0]).sort(), ['p_expected_owner', 'p_iterations', 'p_old_wrapped_key', 'p_salt', 'p_wrapped_key']);
    assert.equal(requests[0].p_old_wrapped_key, wrapped.wrapped_key);
    assert.ok(!JSON.stringify(requests).includes(nextPassphrase) && !JSON.stringify(requests).includes(passphrase));
    await lib.openAccountKey(nextPassphrase, owner, record);
    await fails(lib.changePassphrase(vaultClient, passphrase, '또 다른 가상 문구 synthetic', owner, lib.MIN_KDF_ITERATIONS), 'WRONG_PASSPHRASE');
    assert.equal(requests.length, 1);
    // Another device changed it between this device's read and its swap.
    const racing = { rpc: async (name, args) => name === 'get_account_key' ? { data: wrapped, error: null } : vaultClient.rpc(name, args) };
    await assert.rejects(lib.changePassphrase(racing, passphrase, '또 다른 가상 문구 synthetic', owner, lib.MIN_KDF_ITERATIONS), error => error.message === 'KEY_CHANGED_ELSEWHERE');
    await lib.openAccountKey(nextPassphrase, owner, record);
    assert.match(lib.describeVaultError(new Error('KEY_CHANGED_ELSEWHERE')), /다른 기기/);
    assert.match(lib.describeVaultError(new Error('PASSPHRASE_UNCHANGED')), /같습니다/);
  }

  // Text items: the body survives exactly and every envelope is bound to its item and role.
  const request = '10000000-0000-4000-8000-000000000001';
  const body = '\n  한글 😀\n\n\tnpm run dev\n';
  const sealed = await lib.sealTextItem(key, owner, request, body, '맥북');
  assert.ok(!sealed.enc_meta.includes('npm') && !sealed.enc_body.includes('npm'));
  assert.equal(await lib.openText(reopened, sealed.enc_body, lib.itemContext(owner, request, 'body')), body);
  assert.deepEqual(await lib.openMeta(reopened, owner, request, sealed.enc_meta), { title: '  한글 😀', preview: body, source_label: '맥북' });
  // A typed title replaces the first line; a blank one falls back to it.
  const titled = await lib.sealTextItem(key, owner, request, body, '맥북', '  배포\n메모  ' + '가'.repeat(100));
  const titledMeta = await lib.openMeta(reopened, owner, request, titled.enc_meta);
  assert.equal(titledMeta.title, ('배포 메모 ' + '가'.repeat(100)).slice(0, 80));
  assert.equal(titledMeta.preview, body);
  assert.equal((await lib.openMeta(reopened, owner, request, (await lib.sealTextItem(key, owner, request, body, '맥북', '   ')).enc_meta)).title, '  한글 😀');
  await fails(lib.openText(key, sealed.enc_body, lib.itemContext(owner, request, 'meta')), 'DECRYPT_FAILED');
  await fails(lib.openText(key, sealed.enc_body, lib.itemContext(owner, '10000000-0000-4000-8000-000000000002', 'body')), 'DECRYPT_FAILED');
  await fails(lib.openText(key, sealed.enc_body, lib.itemContext(other, request, 'body')), 'DECRYPT_FAILED');
  const tampered = lib.fromBase64(sealed.enc_body);
  tampered[tampered.length - 1] ^= 1;
  await fails(lib.openText(key, lib.toBase64(tampered), lib.itemContext(owner, request, 'body')), 'DECRYPT_FAILED');
  await fails(lib.openText(key, 'not base64 !', lib.itemContext(owner, request, 'body')), 'DECRYPT_FAILED');
  const again = await lib.sealTextItem(key, owner, request, body, '맥북');
  assert.notEqual(again.enc_body, sealed.enc_body);
  const strangerKey = (await lib.createAccountKey(passphrase, owner, lib.MIN_KDF_ITERATIONS)).key;
  await fails(lib.openText(strangerKey, sealed.enc_body, lib.itemContext(owner, request, 'body')), 'DECRYPT_FAILED');

  // Sizes agree with the limits the database enforces.
  const envelope = /^[A-Za-z0-9+/]{38,}={0,2}$/;
  const largest = await lib.sealTextItem(key, owner, request, '한'.repeat(43690) + 'ab', '가'.repeat(80));
  assert.equal(largest.enc_body.length, 174804);
  assert.ok(envelope.test(largest.enc_body) && largest.enc_body.length % 4 === 0);
  const widest = await lib.sealTextItem(key, owner, request, '😀'.repeat(400), '😀'.repeat(80));
  assert.ok(widest.enc_meta.length <= 8192 && envelope.test(widest.enc_meta));
  const smallest = await lib.sealText(key, '', lib.itemContext(owner, request, 'body'));
  assert.ok(envelope.test(smallest) && smallest.length % 4 === 0);

  // Files: name, type and bytes are sealed; download restores all three.
  const file = new File([new Uint8Array(70000).map((_, index) => index % 251)], '한글 보고서.pdf', { type: 'application/pdf' });
  const fileRequest = '10000000-0000-4000-8000-000000000003';
  const sealedFile = await lib.sealFile(key, owner, fileRequest, file, null);
  assert.equal(sealedFile.blob.size, file.size + lib.ENVELOPE_OVERHEAD);
  assert.ok(lib.MAX_FILE_BYTES + lib.ENVELOPE_OVERHEAD <= 20971584);
  const widestName = await lib.sealFile(key, owner, fileRequest, new File(['x'], '😀'.repeat(255), { type: 'a'.repeat(255) }), '😀'.repeat(80));
  assert.ok(widestName.enc_meta.length <= 8192);
  // A stand-in for the infrastructure interface: only the members a download uses.
  const session = id => async () => ({ userId: id, email: null });
  const downloads = [];
  const item = { id: 'file-1', kind: 'file', request_id: fileRequest, enc_meta: sealedFile.enc_meta, object_key: `${owner}/file-1` };
  const client = { session: session(owner), rpc: async () => ({ data: item, error: null }),
    download: async objectKey => { downloads.push(objectKey); return sealedFile.blob; } };
  const downloaded = await lib.downloadFile(client, key, 'file-1');
  assert.deepEqual(downloads, [`${owner}/file-1`]);
  assert.equal(downloaded.filename, '한글 보고서.pdf');
  // Never the stored type: a shown blob must not render as HTML or SVG in this origin.
  assert.equal(downloaded.blob.type, 'application/octet-stream');
  assert.deepEqual(new Uint8Array(await downloaded.blob.arrayBuffer()), new Uint8Array(await file.arrayBuffer()));
  // A server that swaps in another item's bytes is detected.
  const swapped = { ...client, rpc: async () => ({ data: { ...item, request_id: request, enc_meta: sealed.enc_meta }, error: null }) };
  await fails(lib.downloadFile(swapped, key, 'file-1'), 'DECRYPT_FAILED');

  // File names from another device are data: nothing in them may steer the save path,
  // hide the real extension or break on the other operating system.
  const names = [
    ['../../etc/passwd', '_.._etc_passwd'],
    ['..\\..\\Windows\\system32\\x.dll', '_.._Windows_system32_x.dll'],
    ['invoice\u202Efdp.exe', 'invoicefdp.exe'],
    ['a\u0000b\r\n.txt', 'ab.txt'],
    ['.bashrc', 'bashrc'],
    ['report.pdf. . ', 'report.pdf'],
    ['CON', '_CON'],
    ['nul.txt', '_nul.txt'],
    ['a<b>:c|d?e*f".txt', 'a_b__c_d_e_f_.txt'],
    ['', '이름 없는 파일'],
    ['...', '이름 없는 파일'],
    [undefined, '이름 없는 파일'],
    ['한글 보고서.pdf'.normalize('NFD'), '한글 보고서.pdf'],
  ];
  for (const [input, expected] of names) assert.equal(lib.safeFileName(input), expected, JSON.stringify(input));
  const long = lib.safeFileName('가'.repeat(400) + '.pdf');
  assert.equal(Array.from(long).length, 200);
  assert.ok(long.endsWith('.pdf'));
  for (const risky of ['setup.EXE', 'page.html', 'drawing.svg', 'run.command', 'macro.docm', 'x.pdf.js']) assert.equal(lib.isRiskyFileName(risky), true, risky);
  for (const plain of ['report.pdf', 'archive.zip', 'photo.png', 'notes.txt', 'html']) assert.equal(lib.isRiskyFileName(plain), false, plain);
  const hostile = await lib.sealFile(key, owner, fileRequest, new File(['<script>alert(1)</script>'], '..\\evil\u202Egnp.html', { type: 'text/html' }), null);
  const hostileItem = { id: 'h', kind: 'file', request_id: fileRequest, enc_meta: hostile.enc_meta, object_key: `${owner}/h` };
  const hostileDownload = await lib.downloadFile({ session: session(owner), rpc: async () => ({ data: hostileItem, error: null }),
    download: async () => hostile.blob }, key, 'h');
  assert.equal(hostileDownload.filename, '_evilgnp.html');
  assert.equal(hostileDownload.blob.type, 'application/octet-stream');
  const listed = await lib.listItems({ rpc: async () => ({ data: { items: [{ ...hostileItem, ready_at: '2026-12-11T00:00:00Z', stored_bytes: 54 }], next_cursor: null, revision: 1 }, error: null }) }, key, owner);
  assert.equal(listed.items[0].title, '_evilgnp.html');
  assert.equal(listed.items[0].risky, true);

  // List and search run on decrypted data; the request carries no search text.
  const bodies = ['첫 번째 가상 메모', 'second line\nwith needle 100%_ inside', '세 번째'];
  const rows = await Promise.all(bodies.map(async (text, index) => {
    const requestId = `20000000-0000-4000-8000-00000000000${index}`;
    return { id: `row-${index}`, kind: 'text', request_id: requestId, ready_at: '2026-12-11T00:00:00Z', stored_bytes: null, ...await lib.sealTextItem(key, owner, requestId, text, null) };
  }));
  rows.push({ id: 'foreign', kind: 'text', request_id: '20000000-0000-4000-8000-000000000009', ready_at: '2026-12-11T00:00:00Z', stored_bytes: null,
    ...await lib.sealTextItem(strangerKey, owner, '20000000-0000-4000-8000-000000000009', '다른 키', null) });
  const calls = [];
  let revision = 4;
  const listClient = { rpc: async (name, args) => {
    calls.push({ name, args });
    return { data: { items: rows.map(row => args.p_with_body ? row : { ...row, enc_body: null }), next_cursor: null, revision }, error: null };
  } };
  // An item's lifetime reaches the server with its request and comes back on the row.
  const sentArgs = [];
  const sender = { rpc: async (name, args) => { sentArgs.push(args); return { data: { id: 'sent', state: 'ready', revision: 1 }, error: null }; } };
  await lib.sendText(sender, request, sealed, owner, 3600);
  await lib.sendText(sender, request, sealed, owner);
  assert.equal(sentArgs[0].p_expires_in_seconds, 3600);
  assert.ok(!('p_expires_in_seconds' in sentArgs[1]));
  const timed = await lib.listItems({ rpc: async () => ({ data: { items: [{ ...rows[0], expires_at: '2026-12-11T00:10:00Z' }, rows[1]], next_cursor: null, revision: 1 }, error: null }) }, key, owner);
  assert.deepEqual(timed.items.map(row => row.expires_at), ['2026-12-11T00:10:00Z', null]);
  const load = lib.createInboxLoader(listClient, key, owner);
  const page = await load('', null);
  assert.deepEqual(page.items.map(row => row.title), ['첫 번째 가상 메모', 'second line', '세 번째', '']);
  assert.deepEqual(page.items.map(row => row.unreadable), [false, false, false, true]);
  assert.deepEqual(calls[0].args, { p_cursor: null, p_limit: 30, p_with_body: false });
  const found = await load('NEEDLE 100%_', null);
  assert.deepEqual(found.items.map(row => row.id), ['row-1']);
  assert.equal(found.next_cursor, null);
  assert.ok(calls.every(call => !JSON.stringify(call.args).toLowerCase().includes('needle')));
  assert.deepEqual((await load('가상', null)).items.map(row => row.id), ['row-0']);
  assert.deepEqual((await load('없는 검색어', null)).items, []);
  // The decrypted inbox is reused until the revision changes.
  rows.pop();
  assert.equal((await load('번째', null)).items.length, 2);
  revision = 5;
  rows.shift();
  assert.deepEqual((await load('번째', null)).items.map(row => row.id), ['row-2']);

  console.log('PASS: account key opens only with the right passphrase and account; Unicode forms agree');
  console.log('PASS: text and file envelopes round-trip, reject tampering and swapping, and fit the database limits');
  console.log('PASS: hostile file names are neutralized, risky types are flagged and downloads never carry an active type');
  console.log('PASS: list and search work on decrypted data without sending the query');
} finally {
  await rm(dir, { recursive: true, force: true });
}
