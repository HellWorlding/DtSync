import type { Backend } from './backend';
import { fromBase64, openBytes, sealBytes, toBase64 } from './crypto';

// Sharing one document with another account without the server learning its key.
//
// Every account has a P-256 key pair. The public half is stored in the clear. The
// private half is sealed with the account key, so it travels to the account's other
// devices through the server, which cannot open it. A document's owner and a member
// derive the same secret from their pairs (ECDH), turn it into a wrapping key bound
// to this owner, document and member (HKDF), and the owner wraps the document key
// with it. The server stores that wrapped key and hands it to the member.
const CURVE = { name: 'ECDH', namedCurve: 'P-256' } as const;
const PUBLIC_KEY = /^[A-Za-z0-9+/]{122}==$/;

export interface ShareKeyRecord {
  public_key: string;
  enc_private_key: string;
}

export interface ShareKeys {
  publicKey: string;
  privateKey: CryptoKey;
}

export interface ShareTarget {
  user_id: string;
  public_key: string;
}

export type ShareRole = 'view' | 'edit';

export interface DocMember {
  member_id: string;
  email: string | null;
  role: ShareRole;
  public_key: string | null;
}

function utf8(text: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(new TextEncoder().encode(text));
}

function validRecord(data: unknown): data is ShareKeyRecord {
  const value = data as ShareKeyRecord | null;
  return !!value && typeof value.public_key === 'string' && PUBLIC_KEY.test(value.public_key) && typeof value.enc_private_key === 'string';
}

function importPublicKey(publicKey: string): Promise<CryptoKey> {
  if (!PUBLIC_KEY.test(publicKey)) throw new Error('INVALID_SHARE_KEY');
  return crypto.subtle.importKey('spki', fromBase64(publicKey), CURVE, false, []).catch(() => { throw new Error('INVALID_SHARE_KEY'); });
}

export async function createShareKeys(accountKey: CryptoKey, ownerId: string): Promise<{ keys: ShareKeys; record: ShareKeyRecord }> {
  // Extractable only long enough to seal the private half; the copy kept in memory is not.
  const pair = await crypto.subtle.generateKey(CURVE, true, ['deriveBits']);
  const exported = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  try {
    const record = {
      public_key: toBase64(new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey))),
      enc_private_key: toBase64(await sealBytes(accountKey, exported, `dtsync:v1:${ownerId}:share-key`)),
    };
    return { keys: await openShareKeys(accountKey, ownerId, record), record };
  } finally {
    exported.fill(0);
  }
}

export async function openShareKeys(accountKey: CryptoKey, ownerId: string, record: ShareKeyRecord): Promise<ShareKeys> {
  if (!validRecord(record)) throw new Error('INVALID_SHARE_KEY');
  let sealed: Uint8Array<ArrayBuffer>;
  try {
    sealed = fromBase64(record.enc_private_key);
  } catch {
    throw new Error('INVALID_SHARE_KEY');
  }
  const raw = await openBytes(accountKey, sealed, `dtsync:v1:${ownerId}:share-key`);
  try {
    const privateKey = await crypto.subtle.importKey('pkcs8', raw, CURVE, false, ['deriveBits']).catch(() => { throw new Error('INVALID_SHARE_KEY'); });
    return { publicKey: record.public_key, privateKey };
  } finally {
    raw.fill(0);
  }
}

// Returns this account's pair, creating it on first use. If another device stored
// its pair first, that one is opened instead and the fresh one is dropped.
export async function ensureShareKeys(client: Backend, accountKey: CryptoKey, ownerId: string): Promise<ShareKeys> {
  const stored = await client.rpc('get_share_key');
  if (stored.error) throw stored.error;
  if (stored.data !== null) return openShareKeys(accountKey, ownerId, stored.data);
  const created = await createShareKeys(accountKey, ownerId);
  const { data, error } = await client.rpc('init_share_key', {
    p_public_key: created.record.public_key, p_enc_private_key: created.record.enc_private_key, p_expected_owner: ownerId,
  });
  if (error) throw error;
  if (!validRecord(data)) throw new Error('INVALID_SHARE_KEY');
  return data.public_key === created.record.public_key ? created.keys : openShareKeys(accountKey, ownerId, data);
}

// A short form of a public key that two people can read to each other. It is the
// defence against a server that hands out a key of its own in place of a member's.
export async function shareFingerprint(publicKey: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', fromBase64(publicKey)));
  const hex = Array.from(digest.subarray(0, 8), byte => byte.toString(16).padStart(2, '0')).join('');
  return hex.match(/.{4}/g)!.join(' ');
}

function shareContext(docOwnerId: string, docId: string, memberId: string): string {
  return `dtsync:v1:${docOwnerId}:${docId}:${memberId}:doc-share`;
}

// Both sides arrive at the same key: the owner with its private key and the member's
// public key, the member the other way round. The key is bound to the three ids and
// to both public keys, so it wraps nothing else.
async function wrappingKey(own: ShareKeys, otherPublicKey: string, ownerPublicKey: string, memberPublicKey: string,
  docOwnerId: string, docId: string, memberId: string): Promise<CryptoKey> {
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: await importPublicKey(otherPublicKey) }, own.privateKey, 256));
  try {
    const material = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
    const info = utf8(`dtsync:v1:doc-share|${docOwnerId}|${docId}|${memberId}|${ownerPublicKey}|${memberPublicKey}`);
    return await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info }, material,
      { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  } finally {
    secret.fill(0);
  }
}

// `rawDocKey` is the 32 bytes of the document key. The caller zeroes it afterwards.
export async function wrapDocKeyFor(owner: ShareKeys, member: ShareTarget, rawDocKey: Uint8Array<ArrayBuffer>,
  docOwnerId: string, docId: string): Promise<string> {
  if (rawDocKey.length !== 32) throw new Error('DECRYPT_FAILED');
  const key = await wrappingKey(owner, member.public_key, owner.publicKey, member.public_key, docOwnerId, docId, member.user_id);
  return toBase64(await sealBytes(key, rawDocKey, shareContext(docOwnerId, docId, member.user_id)));
}

export async function unwrapSharedDocKey(member: ShareKeys, ownerPublicKey: string, envelope: string,
  docOwnerId: string, docId: string, memberId: string): Promise<CryptoKey> {
  let sealed: Uint8Array<ArrayBuffer>;
  let key: CryptoKey;
  try {
    sealed = fromBase64(envelope);
    key = await wrappingKey(member, ownerPublicKey, ownerPublicKey, member.publicKey, docOwnerId, docId, memberId);
  } catch {
    throw new Error('DECRYPT_FAILED');
  }
  const raw = await openBytes(key, sealed, shareContext(docOwnerId, docId, memberId));
  try {
    if (raw.length !== 32) throw new Error('DECRYPT_FAILED');
    return await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
  } finally {
    raw.fill(0);
  }
}

export async function findShareTarget(client: Backend, email: string): Promise<ShareTarget> {
  const { data, error } = await client.rpc('find_share_key', { p_email: email.trim() });
  if (error) throw error;
  if (!data || typeof data.user_id !== 'string' || typeof data.public_key !== 'string' || !PUBLIC_KEY.test(data.public_key)) throw new Error('NOT_FOUND');
  return { user_id: data.user_id, public_key: data.public_key };
}

export async function listDocMembers(client: Backend, docId: string): Promise<DocMember[]> {
  const { data, error } = await client.rpc('list_doc_shares', { p_id: docId });
  if (error) throw error;
  return Array.isArray(data) ? data : [];
}

export async function unshareDoc(client: Backend, docId: string, memberId: string): Promise<void> {
  const { error } = await client.rpc('unshare_doc', { p_id: docId, p_member_id: memberId });
  if (error) throw error;
}
