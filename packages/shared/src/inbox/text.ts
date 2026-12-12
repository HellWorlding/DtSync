import type { SupabaseClient } from '@supabase/supabase-js';
import { formatResetTime, formatUsageBytes, limitDetailOf } from './usage';
import type { InboxCursor, InboxItemDetail, InboxItemSummary, InboxPage, SentText } from './types';

export type { InboxItemDetail, InboxPage } from './types';
/** 목록 한 줄. 이전 이름을 유지한다. */
export type InboxItem = InboxItemSummary;

export async function sendText(client: SupabaseClient, requestId: string, body: string, sourceLabel: string | null) {
  const { data, error } = await client.rpc('send_text', {
    p_request_id: requestId,
    p_body: body,
    p_source_label: sourceLabel,
  });
  if (error) throw error;
  const sent = data as SentText | null;
  if (!sent || sent.state !== 'ready') throw new Error('ITEM_DELETED');
  return sent;
}

export const PAGE_SIZE = 30;

/** 목록 한 쪽. q는 제목·파일 이름·본문의 부분 문자열(대소문자 무시), cursor는 앞 쪽의 next_cursor다. */
export async function listItems(client: SupabaseClient,
  options: { q?: string | null; cursor?: InboxCursor | null; limit?: number } = {}): Promise<InboxPage> {
  const q = options.q?.trim() ? options.q : null;
  const { data, error } = await client.rpc('list_items', { p_q: q, p_cursor: options.cursor ?? null, p_limit: options.limit ?? PAGE_SIZE });
  if (error) throw error;
  return data as InboxPage;
}

export async function getText(client: SupabaseClient, id: string): Promise<InboxItemDetail> {
  const { data, error } = await client.rpc('get_item', { p_id: id });
  if (error) throw error;
  return data as InboxItemDetail;
}

export async function deleteItem(client: SupabaseClient, id: string): Promise<void> {
  const { error } = await client.rpc('delete_item', { p_id: id });
  if (error) throw error;
}

export function describeError(error: unknown): string {
  const message = typeof error === 'object' && error !== null && 'message' in error
    ? String(error.message) : '';
  if (message.includes('STORAGE_LIMIT')) {
    const detail = limitDetailOf(error);
    const left = detail ? Math.max(detail.limit - detail.used, 0) : null;
    return left === null
      ? '저장 공간 한도를 넘습니다. 지난 항목을 지운 뒤 다시 보내 주세요.'
      : `저장 공간이 ${formatUsageBytes(left)}만 남아 보낼 수 없습니다. 지난 항목을 지운 뒤 다시 보내 주세요.`;
  }
  if (message.includes('DOWNLOAD_LIMIT')) {
    const resetsAt = limitDetailOf(error)?.resets_at;
    return resetsAt
      ? `오늘 받을 수 있는 양을 다 썼습니다. ${formatResetTime(resetsAt)}부터 다시 받을 수 있습니다.`
      : '오늘 받을 수 있는 양을 다 썼습니다. 내일 다시 받아 주세요.';
  }
  if (message.includes('REAUTH_REQUIRED')) return '계정을 지우려면 비밀번호를 다시 입력해 주세요.';
  if (message.includes('ACCOUNT_CLOSED')) return '이 계정은 이미 삭제되었습니다.';
  if (message.includes('REQUEST_CONFLICT')) return '이 전송 요청이 다른 내용과 충돌했습니다. 내용을 수정한 뒤 다시 보내 주세요.';
  if (message.includes('NOT_FOUND')) return '항목을 찾을 수 없습니다. 목록을 새로고침해 주세요.';
  if (message.includes('JWT') || message.includes('UNAUTHENTICATED')) return '로그인이 만료되었습니다. 다시 로그인해 주세요.';
  if (message.includes('ITEM_DELETED')) return '이미 삭제된 전송입니다. 내용을 수정한 뒤 다시 보내 주세요.';
  if (message.includes('BODY_TOO_LARGE')) return '텍스트는 128 KiB까지 보낼 수 있습니다.';
  if (message.includes('SOURCE_LABEL_TOO_LONG')) return '기기 이름은 80자까지 쓸 수 있습니다.';
  if (message.includes('FILE_TOO_LARGE')) return '파일은 20 MiB까지 보낼 수 있습니다.';
  if (message.includes('FILE_SIZE_MISMATCH')) return '업로드한 파일 크기가 예약과 다릅니다. 파일을 다시 보내 주세요.';
  if (message.includes('EMPTY_FILE_NAME') || message.includes('FILE_NAME_TOO_LONG')) return '파일 이름은 1~255자여야 합니다.';
  if (message.includes('EMPTY_BODY')) return '보낼 내용을 입력해 주세요.';
  return '요청을 처리하지 못했습니다. 연결을 확인하고 다시 시도해 주세요.';
}
