import * as Y from 'yjs';
import type { Backend } from '../../../../packages/shared/src/inbox/backend';
import { appendDocUpdate, createDoc, openDoc, prepareDoc } from '../../../../packages/shared/src/inbox/docs';

// An inbox text has one document that every device edits together. Its id is derived
// from the item id, so every device arrives at the same document without asking
// anyone; pressing the button again opens that document instead of making another.
//
// If the document was deleted, its id stays taken for a while, so the next one in a
// short fixed series is used. Every device walks the same series.
const GENERATIONS = 6;
// The starting text is written as if by one fixed author. Two devices that both
// write it produce the same change, and applying it twice changes nothing.
const SEED_AUTHOR = 1;

// The account is part of the name, so two accounts never arrive at the same id.
export async function docIdForItem(ownerId: string, itemId: string, generation: number): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`dtsync:v1:doc-of-item:${ownerId.toLowerCase()}:${itemId.toLowerCase()}:${generation}`)));
  // Shaped as a name-based UUID (version 5, RFC 4122 variant).
  digest[6] = (digest[6] & 0x0f) | 0x50;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = Array.from(digest.subarray(0, 16), byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function seedUpdate(body: string): Uint8Array<ArrayBuffer> {
  const draft = new Y.Doc();
  draft.clientID = SEED_AUTHOR;
  draft.getText('body').insert(0, body);
  const update = new Uint8Array(Y.encodeStateAsUpdate(draft));
  draft.destroy();
  return update;
}

const says = (error: unknown, name: string): boolean =>
  typeof error === 'object' && error !== null && 'message' in error && String(error.message).includes(name);

// Returns the id of the item's document, creating it with the item's text the first
// time. `loadBody` is called only when the text has to be written.
export async function openDocForItem(client: Backend, accountKey: CryptoKey, ownerId: string, itemId: string,
  title: string, loadBody: () => Promise<string>): Promise<string> {
  // A document nobody has written to yet gets its starting text here. That also
  // repairs one whose creator stopped between creating it and writing the text.
  const seedIfEmpty = async (id: string, key: CryptoKey, headSeq: number) => {
    if (headSeq === 0) await appendDocUpdate(client, key, ownerId, id, seedUpdate(await loadBody()));
  };
  const existing = async (id: string): Promise<boolean> => {
    try {
      const opened = await openDoc(client, accountKey, ownerId, id);
      await seedIfEmpty(id, opened.key, opened.head_seq);
      return true;
    } catch (error) {
      if (says(error, 'NOT_FOUND')) return false;
      throw error;
    }
  };
  for (let generation = 0; generation < GENERATIONS; generation++) {
    const id = await docIdForItem(ownerId, itemId, generation);
    if (await existing(id)) return id;
    const doc = await prepareDoc(accountKey, ownerId, title.trim() || '제목 없음', id);
    try {
      await createDoc(client, doc, ownerId);
    } catch (error) {
      if (!says(error, 'REQUEST_CONFLICT')) throw error;
      // Another device made it a moment ago, or this id belongs to a deleted document.
      if (await existing(id)) return id;
      continue;
    }
    await seedIfEmpty(id, doc.key, 0);
    return id;
  }
  throw new Error('QUOTA_EXCEEDED');
}
