import type { SupabaseClient } from '@supabase/supabase-js';

export interface InboxItem {
  id: string;
  kind: 'text' | 'file';
  title: string;
  preview: string | null;
  source_label: string | null;
  ready_at: string;
  stored_bytes: number | null;
}

export interface TextItem {
  id: string;
  kind: 'text';
  body: string;
}

export interface InboxPage {
  items: InboxItem[];
  next_cursor: { ready_at: string; id: string } | null;
  revision: number;
}

export async function sendText(client: SupabaseClient, requestId: string, body: string, sourceLabel: string | null) {
  const { data, error } = await client.rpc('send_text', {
    p_request_id: requestId,
    p_body: body,
    p_source_label: sourceLabel,
  });
  if (error) throw error;
  if (!data || data.state !== 'ready') throw new Error('ITEM_DELETED');
}

export async function listItems(client: SupabaseClient): Promise<InboxPage> {
  const { data, error } = await client.rpc('list_items', { p_q: null, p_cursor: null, p_limit: 30 });
  if (error) throw error;
  return data as InboxPage;
}

export async function getText(client: SupabaseClient, id: string): Promise<TextItem> {
  const { data, error } = await client.rpc('get_item', { p_id: id });
  if (error) throw error;
  return data as TextItem;
}

export async function deleteItem(client: SupabaseClient, id: string): Promise<void> {
  const { error } = await client.rpc('delete_item', { p_id: id });
  if (error) throw error;
}

export function describeError(error: unknown): string {
  const message = typeof error === 'object' && error !== null && 'message' in error
    ? String(error.message) : '';
  if (message.includes('REQUEST_CONFLICT')) return '이 전송 요청이 다른 내용과 충돌했습니다. 내용을 수정한 뒤 다시 보내 주세요.';
  if (message.includes('NOT_FOUND')) return '항목을 찾을 수 없습니다. 목록을 새로고침해 주세요.';
  if (message.includes('JWT') || message.includes('AUTH_REQUIRED') || message.includes('UNAUTHENTICATED')) return '로그인이 만료되었습니다. 다시 로그인해 주세요.';
  if (message.includes('ITEM_DELETED')) return '이미 삭제된 전송입니다. 내용을 수정한 뒤 다시 보내 주세요.';
  if (message.includes('TOO_LARGE')) return '텍스트는 128 KiB까지 보낼 수 있습니다.';
  return '요청을 처리하지 못했습니다. 연결을 확인하고 다시 시도해 주세요.';
}
