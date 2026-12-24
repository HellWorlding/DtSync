// End-to-end encryption for inbox content. Everything here runs on the device;
// the server only ever stores the envelopes and the passphrase-wrapped account key.
const VERSION = 1;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export const ENVELOPE_OVERHEAD = 1 + NONCE_BYTES + TAG_BYTES;
export const KDF_ITERATIONS = 600_000;
export const MIN_KDF_ITERATIONS = 100_000;
export const MAX_KDF_ITERATIONS = 10_000_000;
export const MIN_PASSPHRASE_LENGTH = 12;

export interface WrappedAccountKey {
  salt: string;
  iterations: number;
  wrapped_key: string;
}

export type ItemPart = 'meta' | 'body' | 'file';

export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function utf8(text: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(new TextEncoder().encode(text));
}

// Binding each envelope to its account, request and role stops a server from
// presenting one item's ciphertext as another's.
export function itemContext(ownerId: string, requestId: string, part: ItemPart): string {
  return `dtsync:v${VERSION}:${ownerId}:${requestId}:${part}`;
}

export async function sealBytes(key: CryptoKey, data: Uint8Array<ArrayBuffer>, context: string): Promise<Uint8Array<ArrayBuffer>> {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: utf8(context) }, key, data));
  const envelope = new Uint8Array(1 + NONCE_BYTES + sealed.length);
  envelope[0] = VERSION;
  envelope.set(nonce, 1);
  envelope.set(sealed, 1 + NONCE_BYTES);
  return envelope;
}

export async function openBytes(key: CryptoKey, envelope: Uint8Array<ArrayBuffer>, context: string): Promise<Uint8Array<ArrayBuffer>> {
  if (envelope.length < ENVELOPE_OVERHEAD || envelope[0] !== VERSION) throw new Error('DECRYPT_FAILED');
  try {
    return new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: envelope.subarray(1, 1 + NONCE_BYTES), additionalData: utf8(context) },
      key, envelope.subarray(1 + NONCE_BYTES)));
  } catch {
    // Wrong key, wrong item or modified bytes all look the same on purpose.
    throw new Error('DECRYPT_FAILED');
  }
}

export async function sealText(key: CryptoKey, text: string, context: string): Promise<string> {
  return toBase64(await sealBytes(key, utf8(text), context));
}

export async function openText(key: CryptoKey, envelope: string, context: string): Promise<string> {
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = fromBase64(envelope);
  } catch {
    throw new Error('DECRYPT_FAILED');
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(await openBytes(key, bytes, context));
}

async function wrappingKey(passphrase: string, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<CryptoKey> {
  // The same phrase typed on macOS and Windows can differ in Unicode form.
  const material = await crypto.subtle.importKey('raw', utf8(passphrase.normalize('NFKC')), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, material,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

function importAccountKey(raw: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  // Not extractable: page scripts can use the key but never read its bytes back.
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function createAccountKey(passphrase: string, ownerId: string, iterations = KDF_ITERATIONS): Promise<{ key: CryptoKey; wrapped: WrappedAccountKey }> {
  if (passphrase.normalize('NFKC').length < MIN_PASSPHRASE_LENGTH) throw new Error('PASSPHRASE_TOO_SHORT');
  if (!Number.isInteger(iterations) || iterations < MIN_KDF_ITERATIONS || iterations > MAX_KDF_ITERATIONS) throw new Error('INVALID_ACCOUNT_KEY');
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  try {
    const wrapped = await sealBytes(await wrappingKey(passphrase, salt, iterations), raw, `dtsync:v${VERSION}:${ownerId}:account-key`);
    return { key: await importAccountKey(raw), wrapped: { salt: toBase64(salt), iterations, wrapped_key: toBase64(wrapped) } };
  } finally {
    raw.fill(0);
  }
}

// Opens the stored record to the raw key bytes. Callers must zero them when done.
async function unwrapAccountKey(passphrase: string, ownerId: string, wrapped: WrappedAccountKey): Promise<Uint8Array<ArrayBuffer>> {
  if (!wrapped || typeof wrapped.salt !== 'string' || typeof wrapped.wrapped_key !== 'string'
      || !Number.isInteger(wrapped.iterations) || wrapped.iterations < MIN_KDF_ITERATIONS || wrapped.iterations > MAX_KDF_ITERATIONS) {
    throw new Error('INVALID_ACCOUNT_KEY');
  }
  let salt: Uint8Array<ArrayBuffer>;
  let envelope: Uint8Array<ArrayBuffer>;
  try {
    salt = fromBase64(wrapped.salt);
    envelope = fromBase64(wrapped.wrapped_key);
  } catch {
    throw new Error('INVALID_ACCOUNT_KEY');
  }
  let raw: Uint8Array<ArrayBuffer>;
  try {
    raw = await openBytes(await wrappingKey(passphrase, salt, wrapped.iterations), envelope, `dtsync:v${VERSION}:${ownerId}:account-key`);
  } catch {
    throw new Error('WRONG_PASSPHRASE');
  }
  if (raw.length !== 32) {
    raw.fill(0);
    throw new Error('INVALID_ACCOUNT_KEY');
  }
  return raw;
}

export async function openAccountKey(passphrase: string, ownerId: string, wrapped: WrappedAccountKey): Promise<CryptoKey> {
  const raw = await unwrapAccountKey(passphrase, ownerId, wrapped);
  try {
    return await importAccountKey(raw);
  } finally {
    raw.fill(0);
  }
}

// Changes the passphrase without changing the account key: the same key is wrapped
// again under the new passphrase and a fresh salt. Existing items stay readable.
// The key bytes exist only inside this function and are never handed to the caller.
export async function rewrapAccountKey(currentPassphrase: string, newPassphrase: string, ownerId: string,
  wrapped: WrappedAccountKey, iterations = KDF_ITERATIONS): Promise<WrappedAccountKey> {
  if (newPassphrase.normalize('NFKC').length < MIN_PASSPHRASE_LENGTH) throw new Error('PASSPHRASE_TOO_SHORT');
  if (newPassphrase.normalize('NFKC') === currentPassphrase.normalize('NFKC')) throw new Error('PASSPHRASE_UNCHANGED');
  if (!Number.isInteger(iterations) || iterations < MIN_KDF_ITERATIONS || iterations > MAX_KDF_ITERATIONS) throw new Error('INVALID_ACCOUNT_KEY');
  const raw = await unwrapAccountKey(currentPassphrase, ownerId, wrapped);
  try {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const sealed = await sealBytes(await wrappingKey(newPassphrase, salt, iterations), raw, `dtsync:v${VERSION}:${ownerId}:account-key`);
    return { salt: toBase64(salt), iterations, wrapped_key: toBase64(sealed) };
  } finally {
    raw.fill(0);
  }
}
