import type { Backend } from './backend';
import { itemContext, openText, sealText } from './crypto';
import { isRiskyFileName, safeFileName } from './names';
import type { InboxCursor, InboxItemSummary, InboxPage, ItemLifetime, ItemMeta } from './types';

export type { InboxCursor, InboxPage, ItemLifetime, ItemMeta } from './types';
export { ITEM_LIFETIMES } from './types';
export type InboxItem = InboxItemSummary;

export const INBOX_PAGE_SIZE = 30;
const SEARCH_PAGE_SIZE = 100;
const SEARCH_MAX_PAGES = 50;

export interface SealedText {
  enc_meta: string;
  enc_body: string;
}

interface StoredRow {
  id: string;
  kind: 'text' | 'file';
  request_id: string;
  enc_meta: string;
  enc_body?: string | null;
  ready_at: string;
  stored_bytes: number | null;
  expires_at?: string | null;
}

function head(text: string, count: number): string {
  // Counted in code points so a Korean syllable or emoji is never cut in half.
  return Array.from(text).slice(0, count).join('');
}

// A title the sender typed wins; without one the first non-empty line stands in.
export function describeText(body: string, sourceLabel: string | null, title = ''): ItemMeta {
  const chosen = title.replace(/\s+/g, ' ').trim() || (body.split('\n').find(line => line.trim() !== '') ?? '');
  return { title: head(chosen, 80), preview: head(body, 200), source_label: sourceLabel };
}

// The envelopes are produced once per request and reused on retry, so the server
// sees identical bytes and can recognize the retry.
export async function sealTextItem(key: CryptoKey, ownerId: string, requestId: string, body: string, sourceLabel: string | null, title = ''): Promise<SealedText> {
  return {
    enc_meta: await sealText(key, JSON.stringify(describeText(body, sourceLabel, title)), itemContext(ownerId, requestId, 'meta')),
    enc_body: await sealText(key, body, itemContext(ownerId, requestId, 'body')),
  };
}

// The lifetime belongs to the request: a retry must pass the same value.
export async function sendText(client: Backend, requestId: string, sealed: SealedText, ownerId: string, lifetime: ItemLifetime = null) {
  const { data, error } = await client.rpc('send_text', {
    p_request_id: requestId,
    p_enc_meta: sealed.enc_meta,
    p_enc_body: sealed.enc_body,
    p_expected_owner: ownerId,
    ...(lifetime ? { p_expires_in_seconds: lifetime } : {}),
  });
  if (error) throw error;
  if (!data || data.state !== 'ready') throw new Error('ITEM_DELETED');
}

export async function openMeta(key: CryptoKey, ownerId: string, requestId: string, envelope: string): Promise<ItemMeta> {
  const meta = JSON.parse(await openText(key, envelope, itemContext(ownerId, requestId, 'meta'))) as ItemMeta;
  if (!meta || typeof meta.title !== 'string') throw new Error('DECRYPT_FAILED');
  return meta;
}

async function openRow(key: CryptoKey, ownerId: string, row: StoredRow): Promise<InboxItemSummary> {
  const base = { id: row.id, kind: row.kind, request_id: row.request_id, ready_at: row.ready_at,
    expires_at: typeof row.expires_at === 'string' ? row.expires_at : null };
  try {
    const meta = await openMeta(key, ownerId, row.request_id, row.enc_meta);
    const title = row.kind === 'file' ? safeFileName(meta.name ?? meta.title) : meta.title;
    return {
      ...base, title, risky: row.kind === 'file' && isRiskyFileName(title), preview: typeof meta.preview === 'string' ? meta.preview : null,
      source_label: typeof meta.source_label === 'string' ? meta.source_label : null,
      size: typeof meta.size === 'number' ? meta.size : null, unreadable: false,
    };
  } catch {
    return { ...base, title: '', preview: null, source_label: null, size: null, unreadable: true, risky: false };
  }
}

async function fetchRows(client: Backend, cursor: InboxCursor | null, limit: number, withBody: boolean) {
  const { data, error } = await client.rpc('list_items', { p_cursor: cursor, p_limit: limit, p_with_body: withBody });
  if (error) throw error;
  if (!data || !Array.isArray(data.items)) throw new Error('INVALID_LIST_RESPONSE');
  return data as { items: StoredRow[]; next_cursor: InboxCursor | null; revision: number };
}

export async function listItems(client: Backend, key: CryptoKey, ownerId: string, cursor: InboxCursor | null = null): Promise<InboxPage> {
  const page = await fetchRows(client, cursor, INBOX_PAGE_SIZE, false);
  return { items: await Promise.all(page.items.map(row => openRow(key, ownerId, row))), next_cursor: page.next_cursor, revision: page.revision };
}

// The server cannot search ciphertext. A search reads the whole inbox once per
// revision, decrypts it here and matches titles, file names and bodies locally.
// Bodies the server withholds as too large are matched by title and preview only.
export function createInboxLoader(client: Backend, key: CryptoKey, ownerId: string) {
  let corpus: { revision: number; entries: Array<{ item: InboxItemSummary; text: string }> } | null = null;

  async function readAll(): Promise<NonNullable<typeof corpus>> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const first = await fetchRows(client, null, SEARCH_PAGE_SIZE, true);
      if (corpus && corpus.revision === first.revision) return corpus;
      const rows = [...first.items];
      let cursor = first.next_cursor;
      let consistent = true;
      for (let pages = 1; cursor && pages < SEARCH_MAX_PAGES; pages++) {
        const next = await fetchRows(client, cursor, SEARCH_PAGE_SIZE, true);
        if (next.revision !== first.revision) { consistent = false; break; }
        rows.push(...next.items);
        cursor = next.next_cursor;
      }
      if (!consistent) continue;
      const entries = await Promise.all(rows.map(async row => {
        const item = await openRow(key, ownerId, row);
        let body = '';
        if (!item.unreadable && typeof row.enc_body === 'string') {
          try { body = await openText(key, row.enc_body, itemContext(ownerId, row.request_id, 'body')); } catch { body = ''; }
        }
        return { item, text: [item.title, item.preview ?? '', body].join('\n').toLowerCase() };
      }));
      corpus = { revision: first.revision, entries };
      return corpus;
    }
    throw new Error('INBOX_CHANGING');
  }

  return async (query: string, cursor: InboxCursor | null): Promise<InboxPage> => {
    if (!query) return listItems(client, key, ownerId, cursor);
    const all = await readAll();
    const needle = query.toLowerCase();
    return { items: all.entries.filter(entry => entry.text.includes(needle)).map(entry => entry.item), next_cursor: null, revision: all.revision };
  };
}

export async function getText(client: Backend, key: CryptoKey, ownerId: string, id: string): Promise<string> {
  const { data, error } = await client.rpc('get_item', { p_id: id });
  if (error) throw error;
  if (!data || data.kind !== 'text' || typeof data.enc_body !== 'string' || typeof data.request_id !== 'string') throw new Error('NOT_FOUND');
  return openText(key, data.enc_body, itemContext(ownerId, data.request_id, 'body'));
}

export async function deleteItem(client: Backend, id: string): Promise<void> {
  const { error } = await client.rpc('delete_item', { p_id: id });
  if (error) throw error;
}

export function describeError(error: unknown): string {
  const message = typeof error === 'object' && error !== null && 'message' in error
    ? String(error.message) : '';
  if (message.includes('REQUEST_CONFLICT')) return '이 전송 요청이 다른 내용과 충돌했습니다. 내용을 수정한 뒤 다시 보내 주세요.';
  if (message.includes('NOT_FOUND')) return '항목을 찾을 수 없습니다. 목록을 새로고침해 주세요.';
  if (message.includes('JWT') || message.includes('AUTH_REQUIRED') || message.includes('UNAUTHENTICATED') || message.includes('ACCOUNT_CHANGED')) return '로그인이 변경되었거나 만료되었습니다. 다시 확인해 주세요.';
  if (message.includes('ITEM_DELETED')) return '이미 삭제된 전송입니다. 내용을 수정한 뒤 다시 보내 주세요.';
  if (message.includes('QUOTA_EXCEEDED')) return '저장 한도에 도달했습니다. 필요 없는 항목을 지운 뒤 다시 보내 주세요.';
  if (message.includes('INVALID_EXPIRY')) return '선택한 자동 삭제 시간을 쓸 수 없습니다. 다시 선택해 주세요.';
  if (message.includes('TOO_LARGE')) return '텍스트는 128 KiB까지 보낼 수 있습니다.';
  if (message.includes('DECRYPT_FAILED')) return '이 기기의 암호화 키로 열 수 없는 항목입니다.';
  return '요청을 처리하지 못했습니다. 연결을 확인하고 다시 시도해 주세요.';
}
