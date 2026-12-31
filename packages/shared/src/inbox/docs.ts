import type { Backend } from './backend';
import { fromBase64, openBytes, openText, sealBytes, sealText, toBase64 } from './crypto';
import { unwrapSharedDocKey, wrapDocKeyFor, type ShareKeys, type ShareRole, type ShareTarget } from './sharing';

// Transport for documents edited on several devices at once. The change records
// are opaque here: any CRDT whose updates merge in any order and tolerate
// repeats (such as Yjs, for text and for pen strokes alike) can ride on it.
export const MAX_DOC_UPDATE_BYTES = 256 * 1024;
export const MAX_DOC_SNAPSHOT_BYTES = 2 * 1024 * 1024;

export interface DocMeta {
  title: string;
}

export type DocRole = 'owner' | ShareRole;

export interface DocSummary {
  id: string;
  title: string;
  head_seq: number;
  updated_at: string;
  unreadable: boolean;
  // The account the document belongs to. Every envelope of a document is bound to
  // its owner's id, also when a member reads or writes it.
  owner_id: string;
  owner_email: string | null;
  role: DocRole;
}

export interface DocUpdate {
  seq: number;
  kind: 'update' | 'snapshot';
  data: Uint8Array<ArrayBuffer>;
}

export interface OpenedDoc {
  id: string;
  owner_id: string;
  role: DocRole;
  key: CryptoKey;
  title: string;
  head_seq: number;
  updates: DocUpdate[];
}

type DocPart = 'doc-key' | 'doc-meta' | 'doc-update' | 'doc-live';

function context(ownerId: string, docId: string, part: DocPart): string {
  return `dtsync:v1:${ownerId}:${docId}:${part}`;
}

async function openDocKey(accountKey: CryptoKey, ownerId: string, docId: string, envelope: string): Promise<CryptoKey> {
  const raw = await openBytes(accountKey, fromBase64(envelope), context(ownerId, docId, 'doc-key'));
  try {
    if (raw.length !== 32) throw new Error('DECRYPT_FAILED');
    return await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
  } finally {
    raw.fill(0);
  }
}

interface KeySource {
  enc_key: string;
  owner_id?: string | null;
  role?: string | null;
  owner_public_key?: string | null;
}

// An own document's key is wrapped by the account key; a shared one by the key the
// member derives with the owner. Rows from a server that predates sharing carry no
// owner or role and are the caller's own.
async function resolveDocKey(accountKey: CryptoKey, userId: string, docId: string, row: KeySource, shareKeys: ShareKeys | null | undefined):
  Promise<{ key: CryptoKey; ownerId: string; role: DocRole }> {
  const ownerId = typeof row.owner_id === 'string' ? row.owner_id : userId;
  if (ownerId === userId) return { key: await openDocKey(accountKey, userId, docId, row.enc_key), ownerId, role: 'owner' };
  if (!shareKeys || typeof row.owner_public_key !== 'string') throw new Error('DECRYPT_FAILED');
  return {
    key: await unwrapSharedDocKey(shareKeys, row.owner_public_key, row.enc_key, ownerId, docId, userId),
    ownerId, role: row.role === 'edit' ? 'edit' : 'view',
  };
}

async function openTitle(key: CryptoKey, ownerId: string, docId: string, envelope: string): Promise<string> {
  const meta = JSON.parse(await openText(key, envelope, context(ownerId, docId, 'doc-meta'))) as DocMeta;
  if (!meta || typeof meta.title !== 'string') throw new Error('DECRYPT_FAILED');
  return meta.title;
}

function sealTitle(key: CryptoKey, ownerId: string, docId: string, title: string): Promise<string> {
  return sealText(key, JSON.stringify({ title: Array.from(title).slice(0, 200).join('') } satisfies DocMeta), context(ownerId, docId, 'doc-meta'));
}

export interface NewDoc {
  id: string;
  key: CryptoKey;
  enc_key: string;
  enc_meta: string;
}

// Sealed once and kept by the caller, so a retried creation sends identical bytes.
export async function prepareDoc(accountKey: CryptoKey, ownerId: string, title: string): Promise<NewDoc> {
  const id = crypto.randomUUID();
  const raw = crypto.getRandomValues(new Uint8Array(32));
  try {
    const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
    return {
      id, key,
      enc_key: toBase64(await sealBytes(accountKey, raw, context(ownerId, id, 'doc-key'))),
      enc_meta: await sealTitle(key, ownerId, id, title),
    };
  } finally {
    raw.fill(0);
  }
}

export async function createDoc(client: Backend, doc: NewDoc, ownerId: string): Promise<void> {
  const { error } = await client.rpc('create_doc', { p_id: doc.id, p_enc_key: doc.enc_key, p_enc_meta: doc.enc_meta, p_expected_owner: ownerId });
  if (error) throw error;
}

// `ownerId` is the signed-in account. Shared documents are listed too; opening
// their keys needs this account's sharing keys.
export async function listDocs(client: Backend, accountKey: CryptoKey, ownerId: string, shareKeys?: ShareKeys | null): Promise<DocSummary[]> {
  const { data, error } = await client.rpc('list_docs');
  if (error) throw error;
  if (!Array.isArray(data)) throw new Error('INVALID_LIST_RESPONSE');
  return Promise.all(data.map(async (row: KeySource & { id: string; enc_meta: string; head_seq: number; updated_at: string; owner_email?: string | null }) => {
    const docOwner = typeof row.owner_id === 'string' ? row.owner_id : ownerId;
    const base = {
      id: row.id, head_seq: row.head_seq, updated_at: row.updated_at, owner_id: docOwner,
      owner_email: docOwner === ownerId ? null : row.owner_email ?? null,
      role: (docOwner === ownerId ? 'owner' : row.role === 'edit' ? 'edit' : 'view') as DocRole,
    };
    try {
      const { key } = await resolveDocKey(accountKey, ownerId, row.id, row, shareKeys);
      return { ...base, title: await openTitle(key, docOwner, row.id, row.enc_meta), unreadable: false };
    } catch {
      return { ...base, title: '', unreadable: true };
    }
  }));
}

async function readUpdates(client: Backend, id: string, afterSeq: number) {
  const { data, error } = await client.rpc('get_doc_updates', { p_id: id, p_after_seq: afterSeq });
  if (error) throw error;
  if (!data || !Array.isArray(data.updates) || typeof data.enc_key !== 'string') throw new Error('NOT_FOUND');
  return data as KeySource & { id: string; enc_meta: string; head_seq: number; updates: Array<{ seq: number; kind: 'update' | 'snapshot'; enc_update: string }> };
}

async function openUpdates(key: CryptoKey, ownerId: string, id: string, rows: Array<{ seq: number; kind: 'update' | 'snapshot'; enc_update: string }>): Promise<DocUpdate[]> {
  // One unreadable record must stop the load: applying the rest would silently lose edits.
  return Promise.all(rows.map(async row => ({
    seq: row.seq, kind: row.kind,
    data: await openBytes(key, fromBase64(row.enc_update), context(ownerId, id, 'doc-update')),
  })));
}

// `ownerId` is the signed-in account; the result names the document's owner, which
// every later call for this document must be given instead.
export async function openDoc(client: Backend, accountKey: CryptoKey, ownerId: string, id: string, shareKeys?: ShareKeys | null): Promise<OpenedDoc> {
  const stored = await readUpdates(client, id, 0);
  const { key, ownerId: docOwner, role } = await resolveDocKey(accountKey, ownerId, id, stored, shareKeys);
  return {
    id, key, owner_id: docOwner, role, head_seq: stored.head_seq,
    title: await openTitle(key, docOwner, id, stored.enc_meta),
    updates: await openUpdates(key, docOwner, id, stored.updates),
  };
}

// Returns what arrived after afterSeq. A snapshot may be among them; it already
// contains earlier changes, which merging tolerates.
export async function fetchDocUpdates(client: Backend, key: CryptoKey, ownerId: string, id: string, afterSeq: number): Promise<{ head_seq: number; updates: DocUpdate[] }> {
  const stored = await readUpdates(client, id, afterSeq);
  return { head_seq: stored.head_seq, updates: await openUpdates(key, ownerId, id, stored.updates) };
}

export async function appendDocUpdate(client: Backend, key: CryptoKey, ownerId: string, id: string, update: Uint8Array<ArrayBuffer>): Promise<number> {
  if (update.length > MAX_DOC_UPDATE_BYTES) throw new Error('UPDATE_TOO_LARGE');
  const { data, error } = await client.rpc('append_doc_update', {
    p_id: id, p_enc_update: toBase64(await sealBytes(key, update, context(ownerId, id, 'doc-update'))),
  });
  if (error) throw error;
  if (!data || typeof data.seq !== 'number') throw new Error('INVALID_DOC_RESPONSE');
  return data.seq;
}

// `snapshot` must be the merged state of every change this device has applied
// up to and including uptoSeq, with none missing. The server cannot check that.
export async function compactDoc(client: Backend, key: CryptoKey, ownerId: string, id: string, uptoSeq: number, snapshot: Uint8Array<ArrayBuffer>): Promise<void> {
  if (snapshot.length > MAX_DOC_SNAPSHOT_BYTES) throw new Error('UPDATE_TOO_LARGE');
  const { error } = await client.rpc('compact_doc', {
    p_id: id, p_upto_seq: uptoSeq, p_enc_snapshot: toBase64(await sealBytes(key, snapshot, context(ownerId, id, 'doc-update'))),
  });
  if (error) throw error;
}

// Frames relayed between devices while editing. They are never stored, and carry
// their own context so one cannot be replayed as a stored change.
export async function sealLiveFrame(key: CryptoKey, ownerId: string, id: string, data: Uint8Array<ArrayBuffer>): Promise<string> {
  return toBase64(await sealBytes(key, data, context(ownerId, id, 'doc-live')));
}

export async function openLiveFrame(key: CryptoKey, ownerId: string, id: string, envelope: string): Promise<Uint8Array<ArrayBuffer>> {
  return openBytes(key, fromBase64(envelope), context(ownerId, id, 'doc-live'));
}

export async function renameDoc(client: Backend, key: CryptoKey, ownerId: string, id: string, title: string): Promise<void> {
  const { error } = await client.rpc('rename_doc', { p_id: id, p_enc_meta: await sealTitle(key, ownerId, id, title) });
  if (error) throw error;
}

export async function deleteDoc(client: Backend, id: string): Promise<void> {
  const { error } = await client.rpc('delete_doc', { p_id: id });
  if (error) throw error;
}

// Gives one more account access to a document of this account. The document key is
// opened only inside this function and wrapped for that member alone. Calling it
// again for the same member replaces the role.
export async function shareDoc(client: Backend, accountKey: CryptoKey, shareKeys: ShareKeys, ownerId: string, id: string,
  member: ShareTarget, role: ShareRole): Promise<void> {
  if (member.user_id === ownerId) throw new Error('INVALID_SHARE');
  // Nothing after the newest change: only the wrapped key is wanted here.
  const stored = await readUpdates(client, id, Number.MAX_SAFE_INTEGER);
  if (typeof stored.owner_id === 'string' && stored.owner_id !== ownerId) throw new Error('NOT_FOUND');
  const raw = await openBytes(accountKey, fromBase64(stored.enc_key), context(ownerId, id, 'doc-key'));
  try {
    const { error } = await client.rpc('share_doc', {
      p_id: id, p_member_id: member.user_id, p_role: role,
      p_enc_key: await wrapDocKeyFor(shareKeys, member, raw, ownerId, id),
    });
    if (error) throw error;
  } finally {
    raw.fill(0);
  }
}
