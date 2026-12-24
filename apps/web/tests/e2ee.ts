// Test-side counterpart of the browser's encryption: builds what a server would
// hold for synthetic items and opens what the browser sends. Synthetic data only.
import type { Page } from '@playwright/test';

// Deliberately a separate implementation of the envelope format instead of an
// import of the app's module: the specs then prove both sides agree on the format.
// (Playwright also cannot load the shared sources as an ES module from here.)
export interface WrappedAccountKey { salt: string; iterations: number; wrapped_key: string }
type Bytes = Uint8Array<ArrayBuffer>;

export const PASSPHRASE = 'synthetic passphrase 0123';

export function toBase64(bytes: Uint8Array): string { return Buffer.from(bytes).toString('base64'); }
export function fromBase64(text: string): Bytes { return new Uint8Array(Buffer.from(text, 'base64')); }
const utf8 = (text: string): Bytes => new Uint8Array(Buffer.from(text, 'utf8'));

export function itemContext(ownerId: string, requestId: string, part: 'meta' | 'body' | 'file'): string {
  return `dtsync:v1:${ownerId}:${requestId}:${part}`;
}

// Envelope: version byte 1, 12-byte nonce, AES-256-GCM ciphertext with tag; context is the AAD.
export async function sealBytes(key: CryptoKey, data: Bytes, context: string): Promise<Bytes> {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: utf8(context) }, key, data));
  const envelope = new Uint8Array(13 + sealed.length);
  envelope[0] = 1;
  envelope.set(nonce, 1);
  envelope.set(sealed, 13);
  return envelope;
}

export async function openBytes(key: CryptoKey, envelope: Bytes, context: string): Promise<Bytes> {
  if (envelope[0] !== 1) throw new Error('unexpected envelope version');
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: envelope.subarray(1, 13), additionalData: utf8(context) }, key, envelope.subarray(13)));
}

export async function sealText(key: CryptoKey, text: string, context: string): Promise<string> {
  return toBase64(await sealBytes(key, utf8(text), context));
}

export async function openText(key: CryptoKey, envelope: string, context: string): Promise<string> {
  return Buffer.from(await openBytes(key, fromBase64(envelope), context)).toString('utf8');
}

async function wrappingKey(passphrase: string, salt: Bytes, iterations: number): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey('raw', utf8(passphrase.normalize('NFKC')), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export interface TestVault { key: CryptoKey; wrapped: WrappedAccountKey }

// What a first device would have stored. The minimum allowed derivation cost keeps tests fast.
export async function makeVault(ownerId: string, passphrase = PASSPHRASE, iterations = 100_000): Promise<TestVault> {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const wrapped = await sealBytes(await wrappingKey(passphrase, salt, iterations), raw, `dtsync:v1:${ownerId}:account-key`);
  return {
    key: await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']),
    wrapped: { salt: toBase64(salt), iterations, wrapped_key: toBase64(wrapped) },
  };
}

// Opens a record the browser created, as a second device with the passphrase would.
export async function openVault(ownerId: string, passphrase: string, wrapped: WrappedAccountKey): Promise<CryptoKey> {
  const raw = await openBytes(await wrappingKey(passphrase, fromBase64(wrapped.salt), wrapped.iterations), fromBase64(wrapped.wrapped_key), `dtsync:v1:${ownerId}:account-key`);
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

function head(text: string, count: number): string {
  return Array.from(text).slice(0, count).join('');
}

export interface SealedRow {
  // What list_items returns (enc_body only when the client asks for bodies).
  row: { id: string; kind: 'text' | 'file'; request_id: string; enc_meta: string; enc_body?: string | null; ready_at: string; stored_bytes: number | null };
  // What get_item returns.
  item: { id: string; kind: 'text' | 'file'; request_id: string; enc_meta: string; enc_body: string | null; object_key: string | null; ready_at: string; stored_bytes: number | null };
}

export async function sealTextRow(key: CryptoKey, ownerId: string, options: {
  id: string; requestId?: string; body: string; sourceLabel?: string | null; readyAt?: string;
}): Promise<SealedRow> {
  const requestId = options.requestId ?? crypto.randomUUID();
  const readyAt = options.readyAt ?? '2026-12-11T00:00:00Z';
  const firstLine = options.body.split('\n').find(line => line.trim() !== '') ?? '';
  const meta = { title: head(firstLine, 80), preview: head(options.body, 200), source_label: options.sourceLabel ?? null };
  const enc_meta = await sealText(key, JSON.stringify(meta), itemContext(ownerId, requestId, 'meta'));
  const enc_body = await sealText(key, options.body, itemContext(ownerId, requestId, 'body'));
  return {
    row: { id: options.id, kind: 'text', request_id: requestId, enc_meta, ready_at: readyAt, stored_bytes: null },
    item: { id: options.id, kind: 'text', request_id: requestId, enc_meta, enc_body, object_key: null, ready_at: readyAt, stored_bytes: null },
  };
}

export async function sealFileRow(key: CryptoKey, ownerId: string, options: {
  id: string; requestId?: string; name: string; bytes: Buffer; mediaType?: string | null; sourceLabel?: string | null; readyAt?: string;
}): Promise<SealedRow & { sealed: Buffer }> {
  const requestId = options.requestId ?? crypto.randomUUID();
  const readyAt = options.readyAt ?? '2026-12-11T00:00:00Z';
  const meta = { title: options.name, preview: null, source_label: options.sourceLabel ?? null, name: options.name, media_type: options.mediaType ?? null, size: options.bytes.length };
  const enc_meta = await sealText(key, JSON.stringify(meta), itemContext(ownerId, requestId, 'meta'));
  const sealed = Buffer.from(await sealBytes(key, new Uint8Array(options.bytes), itemContext(ownerId, requestId, 'file')));
  const object_key = `${ownerId}/${options.id}`;
  return {
    sealed,
    row: { id: options.id, kind: 'file', request_id: requestId, enc_meta, ready_at: readyAt, stored_bytes: sealed.length },
    item: { id: options.id, kind: 'file', request_id: requestId, enc_meta, enc_body: null, object_key, ready_at: readyAt, stored_bytes: sealed.length },
  };
}

// Opens a send_text or begin_file request body exactly as another device would.
export async function openSentMeta(key: CryptoKey, ownerId: string, payload: { p_request_id: string; p_enc_meta: string }) {
  return JSON.parse(await openText(key, payload.p_enc_meta, itemContext(ownerId, payload.p_request_id, 'meta'))) as
    { title: string; preview: string | null; source_label: string | null; name?: string; media_type?: string | null; size?: number };
}

export function openSentBody(key: CryptoKey, ownerId: string, payload: { p_request_id: string; p_enc_body: string }): Promise<string> {
  return openText(key, payload.p_enc_body, itemContext(ownerId, payload.p_request_id, 'body'));
}

export async function openSentFile(key: CryptoKey, ownerId: string, requestId: string, sealed: Buffer): Promise<Buffer> {
  return Buffer.from(await openBytes(key, new Uint8Array(sealed), itemContext(ownerId, requestId, 'file')));
}

// Answers get_account_key for one account. Register after any catch-all RPC route:
// the most recently added matching route wins.
export async function mockAccountKey(page: Page, wrapped: WrappedAccountKey | null | ((authorization: string) => WrappedAccountKey | null)) {
  await page.route('**/rest/v1/rpc/get_account_key', async route => {
    const value = typeof wrapped === 'function' ? wrapped((await route.request().headerValue('authorization')) ?? '') : wrapped;
    return route.fulfill({ json: value });
  });
}

export async function unlock(page: Page, passphrase = PASSPHRASE) {
  await page.getByLabel('암호화 문구', { exact: true }).fill(passphrase);
  await page.getByRole('button', { name: '잠금 해제', exact: true }).click();
}
