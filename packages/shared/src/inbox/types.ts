export interface InboxCursor {
  ready_at: string;
  id: string;
}

// Encrypted on the device as one small envelope so the list can be shown
// without downloading every body.
export interface ItemMeta {
  title: string;
  preview: string | null;
  source_label: string | null;
  name?: string;
  media_type?: string | null;
  size?: number;
}

export interface InboxItemSummary {
  id: string;
  kind: 'text' | 'file';
  request_id: string;
  title: string;
  preview: string | null;
  source_label: string | null;
  ready_at: string;
  // When the server will erase the item, if the sender gave it a lifetime.
  expires_at: string | null;
  size: number | null;
  // True when this device's key cannot open the item.
  unreadable: boolean;
  // True for file types that can run code when opened on the receiving computer.
  risky: boolean;
}

// Lifetimes a sender may give an item, in seconds. Null keeps it until deleted.
export const ITEM_LIFETIMES = [600, 3600, 86400] as const;
export type ItemLifetime = (typeof ITEM_LIFETIMES)[number] | null;

export interface InboxPage {
  items: InboxItemSummary[];
  next_cursor: InboxCursor | null;
  revision: number;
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
  | 'DECRYPT_FAILED'
  | 'NETWORK_ERROR';
