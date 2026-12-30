import * as Y from 'yjs';
import type { Backend } from '../../../../packages/shared/src/inbox/backend';
import { appendDocUpdate, createDoc, prepareDoc, type NewDoc } from '../../../../packages/shared/src/inbox/docs';

export interface SeededDoc {
  doc: NewDoc;
  update: Uint8Array<ArrayBuffer>;
}

// Built once and kept by the caller. A retry sends the same document and the same
// change, and a change applied twice leaves the text unchanged.
export async function prepareDocFromText(accountKey: CryptoKey, ownerId: string, title: string, body: string): Promise<SeededDoc> {
  const draft = new Y.Doc();
  draft.getText('body').insert(0, body);
  const update = new Uint8Array(Y.encodeStateAsUpdate(draft));
  draft.destroy();
  return { doc: await prepareDoc(accountKey, ownerId, title.trim() || '제목 없음'), update };
}

export async function saveDocFromText(client: Backend, ownerId: string, seeded: SeededDoc): Promise<string> {
  await createDoc(client, seeded.doc, ownerId);
  await appendDocUpdate(client, seeded.doc.key, ownerId, seeded.doc.id, seeded.update);
  return seeded.doc.id;
}
