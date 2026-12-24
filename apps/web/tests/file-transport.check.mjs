// Run from repository root: node apps/web/tests/file-transport.check.mjs
// Synthetic key and bytes only; the storage side is simulated in memory.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const dir = await mkdtemp(join(tmpdir(), 'dtsync-files-'));
try {
  const root = process.cwd();
  const entry = join(dir, 'entry.ts');
  await writeFile(entry, [
    `export * from '${root}/apps/web/src/files/upload';`,
    `export * from '${root}/packages/shared/src/inbox/files';`,
    `export { createSupabaseBackend } from '${root}/apps/web/src/backend/supabase';`,
    `export { createAccountKey, MIN_KDF_ITERATIONS, ENVELOPE_OVERHEAD } from '${root}/packages/shared/src/inbox/crypto';`,
  ].join('\n'));
  const output = join(dir, 'bundle.mjs');
  await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', outfile: output, logLevel: 'silent' });
  const { createFileTransfer, downloadFile, createSupabaseBackend, createAccountKey, MIN_KDF_ITERATIONS, ENVELOPE_OVERHEAD } = await import(pathToFileURL(output));
  // The real adapter around a minimal provider client, so its upload code is what runs here.
  const config = { url: 'http://127.0.0.1:56321', publishableKey: 'synthetic-public-key' };
  const viaAdapter = fake => createSupabaseBackend(fake, config);
  const sentHeaders = [];
  const owner = '00000000-0000-4000-8000-000000000001';
  const { key } = await createAccountKey('synthetic passphrase', owner, MIN_KDF_ITERATIONS);
  const hash = value => createHash('sha256').update(value).digest('hex');
  const session = id => ({ getSession: async () => ({ data: { session: id ? { user: { id }, access_token: 'synthetic-token' } : null }, error: null }) });

  // Largest allowed file through the resumable path, with one lost response.
  const source = new File([new Uint8Array(20 * 1024 * 1024).map((_, i) => i % 251)], '가상.bin');
  const sealedSize = source.size + ENVELOPE_OVERHEAD;
  const remote = new Uint8Array(sealedSize);
  let offset = 0;
  let patchLost = false;
  let postCount = 0;
  let currentUser = owner;
  let reserved = null;
  const client = {
    auth: { getSession: () => session(currentUser).getSession() },
    rpc: async (name, args) => {
      if (name === 'begin_file') {
        reserved = args;
        return { data: { id: 'item', object_key: `${owner}/item`, state: 'pending' }, error: null };
      }
      return offset === sealedSize
        ? { data: { id: 'item', state: 'ready', revision: 1 }, error: null }
        : { data: null, error: { message: 'UPLOAD_INCOMPLETE' } };
    },
  };
  globalThis.fetch = async (url, init) => {
    sentHeaders.push({ url: String(url), authorization: init.headers.Authorization, apikey: init.headers.apikey });
    if (init.method === 'POST') {
      assert.equal(init.headers['Upload-Length'], String(sealedSize));
      postCount++;
      return new Response(null, { status: 201, headers: { Location: '/storage/v1/upload/resumable/session' } });
    }
    if (init.method === 'HEAD') return new Response(null, { status: 200, headers: { 'Upload-Offset': String(offset) } });
    assert.equal(Number(init.headers['Upload-Offset']), offset);
    const bytes = new Uint8Array(await init.body.arrayBuffer());
    remote.set(bytes, offset);
    offset += bytes.length;
    if (!patchLost) { patchLost = true; throw new Error('synthetic response loss'); }
    return new Response(null, { status: 204, headers: { 'Upload-Offset': String(offset) } });
  };
  const progress = [];
  const transfer = createFileTransfer(viaAdapter(client), { file: source, key, ownerId: owner, sourceLabel: 'test', requestId: '30000000-0000-4000-8000-000000000001',
    onProgress: (a, b) => progress.push([a, b]) });
  await assert.rejects(transfer.send(), /synthetic response loss/);
  assert.equal(offset, 6 * 1024 * 1024);
  assert.equal((await transfer.send()).revision, 1);
  assert.equal(postCount, 1);
  // Every storage request carries the session's token and the configured key, and goes to the configured origin.
  assert.ok(sentHeaders.length >= 5);
  for (const sent of sentHeaders) {
    assert.equal(sent.authorization, 'Bearer synthetic-token');
    assert.equal(sent.apikey, config.publishableKey);
    assert.ok(sent.url.startsWith(`${config.url}/storage/v1/upload/resumable`), sent.url);
  }
  assert.equal(progress.at(-1)[0], sealedSize);
  assert.equal(reserved.p_expected_bytes, sealedSize);
  assert.deepEqual(Object.keys(reserved).sort(), ['p_enc_meta', 'p_expected_bytes', 'p_expected_owner', 'p_request_id']);
  assert.ok(!JSON.stringify(reserved).includes('가상'));
  // What reached storage is ciphertext, and it opens to the original bytes.
  const plain = new Uint8Array(await source.arrayBuffer());
  assert.notEqual(hash(remote.subarray(ENVELOPE_OVERHEAD - 16, 4096)), hash(plain.subarray(0, 4096 - ENVELOPE_OVERHEAD + 16)));
  const stored = { id: 'item', kind: 'file', request_id: reserved.p_request_id, enc_meta: reserved.p_enc_meta, object_key: `${owner}/item` };
  const reader = {
    auth: session(owner),
    rpc: async () => ({ data: stored, error: null }),
    storage: { from: bucket => ({ download: async path => {
      assert.equal(bucket, 'inbox-files'); assert.equal(path, `${owner}/item`); return { data: new Blob([remote]), error: null };
    } }) },
  };
  const download = await downloadFile(viaAdapter(reader), key, 'item');
  assert.equal(download.filename, source.name);
  assert.equal(hash(new Uint8Array(await download.blob.arrayBuffer())), hash(plain));
  currentUser = '00000000-0000-4000-8000-000000000002';
  await assert.rejects(transfer.send(), /AUTH_REQUIRED/);
  transfer.cancel();

  // Small upload whose response is lost: recovered by confirming, not by sending again.
  const small = new File(['가상\ntext'], '가상.txt', { type: 'text/plain' });
  let storedSmall = false;
  let smallPosts = 0;
  const smallReservations = [];
  const smallClient = {
    auth: session(owner),
    rpc: async (name, args) => name === 'begin_file'
      ? (smallReservations.push(args), { data: { id: 'small', object_key: `${owner}/small`, state: 'pending' }, error: null })
      : storedSmall ? { data: { id: 'small', state: 'ready', revision: 1 }, error: null }
        : { data: null, error: { message: 'UPLOAD_INCOMPLETE' } },
  };
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), `${config.url}/storage/v1/object/inbox-files/${owner}/small`);
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.Authorization, 'Bearer synthetic-token');
    assert.equal(init.headers.apikey, config.publishableKey);
    assert.equal(init.headers['x-upsert'], 'false');
    assert.equal(init.headers['Content-Type'], 'application/octet-stream');
    assert.equal(init.body.size, small.size + ENVELOPE_OVERHEAD);
    smallPosts++; storedSmall = true; throw new Error('synthetic response loss');
  };
  const smallTransfer = createFileTransfer(viaAdapter(smallClient), { file: small, key, ownerId: owner, sourceLabel: null, lifetime: 600, requestId: '30000000-0000-4000-8000-000000000002' });
  await assert.rejects(smallTransfer.send(), /synthetic response loss/);
  assert.equal((await smallTransfer.send()).state, 'ready');
  assert.equal(smallPosts, 1);
  // The chosen lifetime travels with the reservation; without one the argument is absent.
  assert.equal(smallReservations.length, 1);
  assert.equal(smallReservations[0].p_expires_in_seconds, 600);
  assert.ok(!('p_expires_in_seconds' in reserved));

  console.log('PASS: encrypted 20 MiB upload resumes after a lost response and decrypts to the original SHA-256; account switch rejected');
  console.log('PASS: lost small upload response recovers without reupload; only ciphertext and sealed metadata leave the device');
} finally {
  await rm(dir, { recursive: true, force: true });
}
