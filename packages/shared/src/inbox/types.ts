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

export type InboxErrorCode =
  | 'UNAUTHENTICATED'
  | 'NOT_FOUND'
  | 'INVALID_CURSOR'
  | 'INVALID_LIMIT'
  | 'REQUEST_CONFLICT'
  | 'NETWORK_ERROR';
