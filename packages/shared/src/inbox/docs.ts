import type { SupabaseClient } from '@supabase/supabase-js';
import { fromBase64, openBytes, openText, sealBytes, sealText, toBase64 } from './crypto';

// Transport for documents edited on several devices at once. The change records
// are opaque here: any CRDT whose updates merge in any order and tolerate
// repeats (such as Yjs, for text and for pen strokes alike) can ride on it.
export const MAX_DOC_UPDATE_BYTES = 256 * 1024;
export const MAX_DOC_SNAPSHOT_BYTES = 2 * 1024 * 1024;

export interface DocMeta {
  title: string;
}

export interface DocSummary {
  id: string;
  title: string;
  head_seq: number;
  updated_at: string;
  unreadable: boolean;
}

export interface DocUpdate {
  seq: number;
  kind: 'update' | 'snapshot';
  data: Uint8Array<ArrayBuffer>;
}

export interface OpenedDoc {
  id: string;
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

export async function createDoc(client: SupabaseClient, doc: NewDoc, ownerId: string): Promise<void> {
  const { error } = await client.rpc('create_doc', { p_id: doc.id, p_enc_key: doc.enc_key, p_enc_meta: doc.enc_meta, p_expected_owner: ownerId });
  if (error) throw error;
}

export async function listDocs(client: SupabaseClient, accountKey: CryptoKey, ownerId: string): Promise<DocSummary[]> {
  const { data, error } = await client.rpc('list_docs');
  if (error) throw error;
  if (!Array.isArray(data)) throw new Error('INVALID_LIST_RESPONSE');
  return Promise.all(data.map(async (row: { id: string; enc_key: string; enc_meta: string; head_seq: number; updated_at: string }) => {
    const base = { id: row.id, head_seq: row.head_seq, updated_at: row.updated_at };
    try {
      const key = await openDocKey(accountKey, ownerId, row.id, row.enc_key);
      return { ...base, title: await openTitle(key, ownerId, row.id, row.enc_meta), unreadable: false };
    } catch {
      return { ...base, title: '', unreadable: true };
    }
  }));
}

async function readUpdates(client: SupabaseClient, id: string, afterSeq: number) {
  const { data, error } = await client.rpc('get_doc_updates', { p_id: id, p_after_seq: afterSeq });
  if (error) throw error;
  if (!data || !Array.isArray(data.updates) || typeof data.enc_key !== 'string') throw new Error('NOT_FOUND');
  return data as { id: string; enc_key: string; enc_meta: string; head_seq: number; updates: Array<{ seq: number; kind: 'update' | 'snapshot'; enc_update: string }> };
}

async function openUpdates(key: CryptoKey, ownerId: string, id: string, rows: Array<{ seq: number; kind: 'update' | 'snapshot'; enc_update: string }>): Promise<DocUpdate[]> {
  // One unreadable record must stop the load: applying the rest would silently lose edits.
  return Promise.all(rows.map(async row => ({
    seq: row.seq, kind: row.kind,
    data: await openBytes(key, fromBase64(row.enc_update), context(ownerId, id, 'doc-update')),
  })));
}

export async function openDoc(client: SupabaseClient, accountKey: CryptoKey, ownerId: string, id: string): Promise<OpenedDoc> {
  const stored = await readUpdates(client, id, 0);
  const key = await openDocKey(accountKey, ownerId, id, stored.enc_key);
  return {
    id, key, head_seq: stored.head_seq,
    title: await openTitle(key, ownerId, id, stored.enc_meta),
    updates: await openUpdates(key, ownerId, id, stored.updates),
  };
}

// Returns what arrived after afterSeq. A snapshot may be among them; it already
// contains earlier changes, which merging tolerates.
export async function fetchDocUpdates(client: SupabaseClient, key: CryptoKey, ownerId: string, id: string, afterSeq: number): Promise<{ head_seq: number; updates: DocUpdate[] }> {
  const stored = await readUpdates(client, id, afterSeq);
  return { head_seq: stored.head_seq, updates: await openUpdates(key, ownerId, id, stored.updates) };
}

export async function appendDocUpdate(client: SupabaseClient, key: CryptoKey, ownerId: string, id: string, update: Uint8Array<ArrayBuffer>): Promise<number> {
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
export async function compactDoc(client: SupabaseClient, key: CryptoKey, ownerId: string, id: string, uptoSeq: number, snapshot: Uint8Array<ArrayBuffer>): Promise<void> {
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

export async function renameDoc(client: SupabaseClient, key: CryptoKey, ownerId: string, id: string, title: string): Promise<void> {
  const { error } = await client.rpc('rename_doc', { p_id: id, p_enc_meta: await sealTitle(key, ownerId, id, title) });
  if (error) throw error;
}

export async function deleteDoc(client: SupabaseClient, id: string): Promise<void> {
  const { error } = await client.rpc('delete_doc', { p_id: id });
  if (error) throw error;
}
