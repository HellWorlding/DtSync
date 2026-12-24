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

  // Text items: the body survives exactly and every envelope is bound to its item and role.
  const request = '10000000-0000-4000-8000-000000000001';
  const body = '\n  한글 😀\n\n\tnpm run dev\n';
  const sealed = await lib.sealTextItem(key, owner, request, body, '맥북');
  assert.ok(!sealed.enc_meta.includes('npm') && !sealed.enc_body.includes('npm'));
  assert.equal(await lib.openText(reopened, sealed.enc_body, lib.itemContext(owner, request, 'body')), body);
  assert.deepEqual(await lib.openMeta(reopened, owner, request, sealed.enc_meta), { title: '  한글 😀', preview: body, source_label: '맥북' });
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
  const storage = { from: () => ({ download: async () => ({ data: sealedFile.blob, error: null }) }) };
  const session = id => ({ getSession: async () => ({ data: { session: { user: { id } } }, error: null }) });
  const item = { id: 'file-1', kind: 'file', request_id: fileRequest, enc_meta: sealedFile.enc_meta, object_key: `${owner}/file-1` };
  const client = { auth: session(owner), rpc: async () => ({ data: item, error: null }), storage };
  const downloaded = await lib.downloadFile(client, key, 'file-1');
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
  const hostileDownload = await lib.downloadFile({ auth: session(owner), rpc: async () => ({ data: hostileItem, error: null }),
    storage: { from: () => ({ download: async () => ({ data: hostile.blob, error: null }) }) } }, key, 'h');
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
