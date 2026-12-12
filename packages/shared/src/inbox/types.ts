export interface InboxCursor {
  ready_at: string;
  id: string;
}

export interface InboxItemSummary {
  id: string;
  kind: 'text' | 'file';
  title: string | null;
  preview: string | null;
  source_label: string | null;
  ready_at: string;
  stored_bytes: number | null;
}

export interface InboxPage {
  items: InboxItemSummary[];
  next_cursor: InboxCursor | null;
  revision: number;
}

export interface InboxItemDetail {
  id: string;
  kind: 'text' | 'file';
  title: string | null;
  body: string | null;
  source_label: string | null;
  ready_at: string;
}

export interface DeletedItem {
  id: string;
  state: 'deleted';
}

export interface SentText {
  id: string;
  state: 'ready' | 'deleted';
  revision: number;
}

/** 서버 RPC가 오류 메시지로 돌려주는 코드와 클라이언트가 만드는 코드. */
export type InboxErrorCode =
  | 'UNAUTHENTICATED'
  | 'REQUEST_ID_REQUIRED'
  | 'EMPTY_BODY'
  | 'BODY_TOO_LARGE'
  | 'SOURCE_LABEL_TOO_LONG'
  | 'REQUEST_CONFLICT'
  | 'NOT_FOUND'
  | 'INVALID_CURSOR'
  | 'INVALID_LIMIT'
  // 클라이언트 전용: 삭제한 항목의 요청 키로 다시 보낸 경우
  | 'ITEM_DELETED'
  // 클라이언트 전용: 응답을 받지 못한 경우
  | 'NETWORK_ERROR';
