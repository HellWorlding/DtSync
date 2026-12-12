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
  /** 파일 항목에만 있다. */
  original_name?: string;
  object_key?: string;
  media_type?: string | null;
  stored_bytes?: number;
}

/** begin_file 결과. 삭제된 요청 키면 object_key가 null이다. */
export interface FileReservation {
  id: string;
  object_key: string | null;
  state: 'pending' | 'ready' | 'deleted';
}

/** finish_file 결과. 객체가 아직 없으면 pending이고 revision은 null이다. */
export interface FinishedFile {
  id: string;
  state: 'pending' | 'ready' | 'deleted';
  revision: number | null;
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
  | 'EMPTY_FILE_NAME'
  | 'FILE_NAME_TOO_LONG'
  | 'INVALID_FILE_SIZE'
  | 'FILE_TOO_LARGE'
  | 'INVALID_MEDIA_TYPE'
  | 'FILE_SIZE_MISMATCH'
  | 'UPLOAD_OWNER_MISMATCH'
  // PR-23: 계정 저장 공간·하루 받기 한도
  | 'STORAGE_LIMIT'
  | 'DOWNLOAD_LIMIT'
  // PR-24: 계정 삭제
  | 'REAUTH_REQUIRED'
  | 'ACCOUNT_CLOSED'
  // 클라이언트 전용: 삭제한 항목의 요청 키로 다시 보낸 경우
  | 'ITEM_DELETED'
  // 클라이언트 전용: 응답을 받지 못한 경우
  | 'NETWORK_ERROR';
