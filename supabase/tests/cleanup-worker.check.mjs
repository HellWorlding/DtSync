// Fully synthetic requests and keys; no local environment files or services.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import ts from 'typescript';

const source = await readFile(new URL('../functions/cleanup-storage/index.ts', import.meta.url), 'utf8');
const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
let handler;
const calls = [];
let removalStatus = 503;
let finishedClaim = true;
let expiryStatus = 200;
const fakeFetch = async (url, options) => {
  calls.push({ url, body: JSON.parse(options.body), headers: options.headers });
  if (url.endsWith('/expire_items')) return expiryStatus === 0 ? Promise.reject(new Error('synthetic network failure')) : new Response('0', { status: expiryStatus });
  if (url.endsWith('/claim_file_cleanup')) return Response.json([{ object_key: 'fake/item', claim_id: 'fake-claim' }]);
  if (url.endsWith('/object/inbox-files')) return new Response(null, { status: removalStatus });
  if (url.endsWith('/finish_file_cleanup')) return Response.json(finishedClaim);
  throw new Error('unexpected synthetic request');
};
const trigger = 'synthetic-trigger-secret-0123456789abcdef';
const env = { SUPABASE_URL: 'https://synthetic.invalid', SUPABASE_SERVICE_ROLE_KEY: 'synthetic-key', CLEANUP_TRIGGER_SECRET: trigger };
vm.runInNewContext(js, {
  Deno: { env: { get: name => env[name] }, serve: fn => { handler = fn; } },
  fetch: fakeFetch, Request, Response, AbortSignal, JSON, TextEncoder, Uint8Array, Promise, crypto: globalThis.crypto,
});
const call = authorization => handler(new Request('https://synthetic.invalid', { method: 'POST', headers: authorization ? { authorization } : {} }));
assert.equal((await call()).status, 401);
assert.equal((await call('Bearer wrong-secret')).status, 401);
// The service role key is not a trigger credential.
assert.equal((await call('Bearer synthetic-key')).status, 401);
env.CLEANUP_TRIGGER_SECRET = 'short';
assert.equal((await call('Bearer short')).status, 503);
env.CLEANUP_TRIGGER_SECRET = trigger;
assert.equal(calls.length, 0);
const result = await call(`Bearer ${trigger}`);
assert.equal(result.status, 503);
assert.equal(calls.length, 4);
// Expired items are erased before files are claimed, so their objects join the same run.
assert.ok(calls[0].url.endsWith('/expire_items'));
assert.deepEqual(calls[0].body, { p_limit: 200 });
assert.ok(calls[1].url.endsWith('/claim_file_cleanup'));
assert.equal(calls[3].body.p_success, false);
assert.equal(calls[3].body.p_claim_id, 'fake-claim');
calls.length = 0;
removalStatus = 200;
const success = await call(`Bearer ${trigger}`);
assert.equal(success.status, 200);
assert.equal(calls[3].body.p_success, true);
// A failed or unreachable expiry sweep is reported, yet file cleanup still completes.
for (const status of [500, 0]) {
  calls.length = 0;
  expiryStatus = status;
  const degraded = await call(`Bearer ${trigger}`);
  assert.equal(degraded.status, 503);
  assert.equal(calls.length, 4);
  assert.equal(calls[3].body.p_success, true);
}
expiryStatus = 200;
finishedClaim = false;
const stale = await call(`Bearer ${trigger}`);
assert.equal(stale.status, 503);
assert.ok(calls.every(entry => entry.headers.Authorization === 'Bearer synthetic-key'));
console.log('PASS: only the dedicated trigger secret is accepted; failed removals retry and stale claims report failure');
console.log('PASS: expired items are swept before cleanup, and a failed sweep is reported without stopping cleanup');
