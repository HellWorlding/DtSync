import type {
  Backend, BackendError, BackendResult, BackendSession, RelayChannel, Subscription, UploadOptions,
} from '../../../../packages/shared/src/inbox/backend';

// A complete second implementation of `Backend` that keeps everything in memory.
// It reproduces what a client can observe of the server described in
// DOCS/CONTRACTS.md (the Postgres functions in supabase/migrations), so the app
// and its tests can run without any infrastructure, and so the boundary is
// checked by something other than the adapter it was written for.
//
// Several backends created from one store behave like several browsers: each has
// its own session, and all of them see the same accounts, rows and objects.

const ENVELOPE = /^[A-Za-z0-9+/]{38,}={0,2}$/;
const SHARE_PUBLIC_KEY = /^[A-Za-z0-9+/]{122}==$/;
const SALT = /^[A-Za-z0-9+/]{22,44}={0,2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LIFETIMES = [600, 3600, 86400];
const RESUMABLE_THRESHOLD = 6 * 1024 * 1024;
const CHUNK_BYTES = 6 * 1024 * 1024;
const DAY_MS = 86_400_000;

export interface MemoryLimits {
  liveItems: number;
  allItemRows: number;
  pendingFiles: number;
  uncleanedFiles: number;
  fileBytes: number;
  activeDocs: number;
  allDocRows: number;
  docStoredChars: number;
  docMembers: number;
}

const DEFAULT_LIMITS: MemoryLimits = {
  liveItems: 5000,
  allItemRows: 20000,
  pendingFiles: 20,
  uncleanedFiles: 200,
  fileBytes: 2147483648,
  activeDocs: 500,
  allDocRows: 2000,
  docStoredChars: 11184812,
  docMembers: 20,
};

interface ItemRow {
  id: string;
  owner_id: string;
  request_id: string;
  request_hash: string;
  kind: 'text' | 'file';
  state: 'pending' | 'ready' | 'deleted';
  enc_meta: string | null;
  enc_body: string | null;
  object_key: string | null;
  expected_bytes: number | null;
  stored_bytes: number | null;
  created_at: number;
  ready_at: number | null;
  created_revision: number | null;
  expires_in_seconds: number | null;
  expires_at: number | null;
  deleted_at: number | null;
  cleanup_completed_at: number | null;
}

interface DocUpdateRow {
  seq: number;
  kind: 'update' | 'snapshot';
  enc_update: string;
}

interface DocRow {
  id: string;
  owner_id: string;
  enc_key: string | null;
  enc_meta: string | null;
  state: 'active' | 'deleted';
  head_seq: number;
  version: number;
  stored_chars: number;
  updated_at: number;
  deleted_at: number | null;
  updates: DocUpdateRow[];
  // member id -> the document key wrapped for that member, and what it may do.
  shares: Map<string, { enc_key: string; role: 'view' | 'edit'; created_at: number }>;
}

interface AccountKeyRow {
  salt: string;
  iterations: number;
  wrapped_key: string;
}

interface PartialUpload {
  objectKey: string;
  total: number;
  received: Uint8Array<ArrayBuffer>;
  offset: number;
}

interface Watcher {
  device: Device;
  table: 'inbox_versions' | 'doc_versions';
  column: string;
  value: string;
  onChange: (row: Record<string, unknown>) => void;
  onStatus: (connected: boolean) => void;
}

interface Relay {
  device: Device;
  topic: string;
  joined: boolean;
  onMessage: (event: string, payload: unknown) => void;
  onStatus: (connected: boolean) => void;
}

interface Device {
  userId: string | null;
  listeners: Set<(session: BackendSession | null) => void>;
}

class ServerError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
  }
}

const fail = (message: string, code: string): never => { throw new ServerError(message, code); };
const isEnvelope = (value: unknown, maxChars: number): value is string =>
  typeof value === 'string' && value.length <= maxChars && value.length % 4 === 0 && ENVELOPE.test(value);
const iso = (time: number | null): string | null => (time === null ? null : new Date(time).toISOString());
const later = (task: () => void): void => queueMicrotask(task);

export function createMemoryStore(options: { now?: number; limits?: Partial<MemoryLimits> } = {}) {
  const limits: MemoryLimits = { ...DEFAULT_LIMITS, ...options.limits };
  let now = options.now ?? Date.UTC(2026, 11, 11);
  const accounts = new Map<string, { email: string; password: string }>();
  const revisions = new Map<string, number>();
  const accountKeys = new Map<string, AccountKeyRow>();
  const shareKeys = new Map<string, { public_key: string; enc_private_key: string }>();
  const items: ItemRow[] = [];
  const objects = new Map<string, { bytes: Uint8Array<ArrayBuffer>; created_at: number }>();
  const partials = new Map<string, PartialUpload>();
  const docs = new Map<string, DocRow>();
  const admins = new Set<string>();
  const invites: Array<{ id: string; hash: string; created_by: string; email_rule: string | null; max_uses: number;
    used_count: number; expires_at: number; revoked_at: number | null; created_at: number }> = [];
  const devices = new Set<Device>();
  const watchers = new Set<Watcher>();
  const relays = new Set<Relay>();
  const lost: string[] = [];
  let interruptAfterChunks: number | null = null;
  let signalsConnected = true;
  const stats = { uploadsStarted: 0, bytesReceived: 0 };

  // --- Signals -----------------------------------------------------------------
  function notify(table: Watcher['table'], row: Record<string, unknown>, ownerId: string, members?: Iterable<string>) {
    if (!signalsConnected) return;
    const allowed = new Set([ownerId, ...(members ?? [])]);
    for (const watcher of [...watchers]) {
      // Row security: a subscriber only ever receives rows of the account it is signed in to,
      // and of documents shared with it.
      if (watcher.table !== table || !watcher.device.userId || !allowed.has(watcher.device.userId) || String(row[watcher.column]) !== watcher.value) continue;
      later(() => { if (watchers.has(watcher) && signalsConnected) watcher.onChange({ ...row }); });
    }
  }

  function bumpRevision(ownerId: string): number {
    const next = (revisions.get(ownerId) ?? 0) + 1;
    revisions.set(ownerId, next);
    notify('inbox_versions', { owner_id: ownerId, revision: next }, ownerId);
    return next;
  }

  function canUseDocChannel(userId: string | null, topic: string): boolean {
    if (!userId || !topic.startsWith('doc:')) return false;
    const doc = docs.get(topic.slice(4));
    return !!doc && doc.state === 'active' && (doc.owner_id === userId || doc.shares.has(userId));
  }

  // Sending on the live channel is editing: a member who may only view cannot.
  function canSendDocChannel(userId: string | null, topic: string): boolean {
    if (!userId || !canUseDocChannel(userId, topic)) return false;
    const doc = docs.get(topic.slice(4))!;
    return doc.owner_id === userId || doc.shares.get(userId)?.role === 'edit';
  }

  // --- Items -------------------------------------------------------------------
  const expired = (item: ItemRow) => item.expires_at !== null && item.expires_at <= now;

  function markDeleted(item: ItemRow) {
    item.state = 'deleted';
    item.deleted_at = now;
    item.enc_meta = null;
    item.enc_body = null;
  }

  function enforceItemQuota(ownerId: string, kind: 'text' | 'file', expectedBytes: number) {
    let all = 0, live = 0, pending = 0, uncleaned = 0, bytes = 0;
    for (const item of items) {
      if (item.owner_id !== ownerId) continue;
      all++;
      if (item.state !== 'deleted') live++;
      if (item.kind !== 'file') continue;
      if (item.state === 'pending') pending++;
      if (item.state === 'deleted' && item.cleanup_completed_at === null) uncleaned++;
      if (item.state !== 'deleted') bytes += item.expected_bytes ?? 0;
    }
    if (live >= limits.liveItems || all >= limits.allItemRows
        || (kind === 'file' && (pending >= limits.pendingFiles || uncleaned >= limits.uncleanedFiles
          || bytes + expectedBytes > limits.fileBytes))) {
      fail('QUOTA_EXCEEDED', 'P0001');
    }
  }

  const findRequest = (ownerId: string, requestId: string) =>
    items.find(item => item.owner_id === ownerId && item.request_id.toLowerCase() === requestId.toLowerCase());
  const ownItem = (ownerId: string, id: unknown) =>
    items.find(item => item.id === id && item.owner_id === ownerId);

  function requireUuid(value: unknown): string {
    if (typeof value !== 'string' || !UUID.test(value)) fail('invalid input syntax for type uuid', '22P02');
    return value as string;
  }

  function lifetimeOf(value: unknown): number | null {
    if (value === null || value === undefined) return null;
    if (typeof value !== 'number' || !LIFETIMES.includes(value)) fail('INVALID_EXPIRY', '22023');
    return value as number;
  }

  // --- Server functions --------------------------------------------------------
  type Args = Record<string, unknown>;
  const requireAdmin = (actor: string | null): string => {
    if (!actor) fail('AUTH_REQUIRED', '28000');
    if (!admins.has(actor!)) fail('FORBIDDEN', '42501');
    return actor!;
  };
  const EMAIL_RULE = /^[^@\s]*@[^@\s]+\.[^@\s]+$/;
  const functions: Record<string, (actor: string | null, args: Args) => unknown> = {
    is_admin(actor) {
      return actor !== null && admins.has(actor);
    },
    create_invite(actor, args) {
      const admin = requireAdmin(actor);
      const hash = args.p_code_hash, uses = args.p_max_uses, seconds = args.p_expires_in_seconds;
      const rule = typeof args.p_email_rule === 'string' && args.p_email_rule.trim() !== '' ? args.p_email_rule.trim().toLowerCase() : null;
      if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)
          || typeof uses !== 'number' || !Number.isInteger(uses) || uses < 1 || uses > 100
          || typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 600 || seconds > 7776000
          || (rule !== null && (rule.length < 4 || rule.length > 254 || !EMAIL_RULE.test(rule)))) {
        fail('INVALID_INVITE', '22023');
      }
      const existing = invites.find(invite => invite.hash === hash);
      if (existing) {
        if (existing.created_by !== admin || existing.max_uses !== uses || existing.email_rule !== rule) fail('INVALID_INVITE', '22023');
        return { id: existing.id, expires_at: iso(existing.expires_at) };
      }
      if (invites.length >= 500) fail('QUOTA_EXCEEDED', 'P0001');
      const invite = { id: crypto.randomUUID(), hash: hash as string, created_by: admin, email_rule: rule, max_uses: uses as number,
        used_count: 0, expires_at: now + (seconds as number) * 1000, revoked_at: null, created_at: now };
      invites.push(invite);
      return { id: invite.id, expires_at: iso(invite.expires_at) };
    },
    list_invites(actor) {
      requireAdmin(actor);
      return [...invites].sort((a, b) => b.created_at - a.created_at).slice(0, 200).map(invite => ({
        id: invite.id, email_rule: invite.email_rule, max_uses: invite.max_uses, used_count: invite.used_count,
        expires_at: iso(invite.expires_at), revoked_at: iso(invite.revoked_at), created_at: iso(invite.created_at) }));
    },
    revoke_invite(actor, args) {
      requireAdmin(actor);
      const invite = invites.find(candidate => candidate.id === requireUuid(args.p_id));
      if (!invite) fail('NOT_FOUND', 'P0002');
      invite!.revoked_at ??= now;
      return { id: invite!.id };
    },
    get_account_key(actor) {
      if (!actor) fail('AUTH_REQUIRED', '28000');
      const stored = accountKeys.get(actor!);
      return stored ? { ...stored } : null;
    },

    init_account_key(actor, args) {
      if (!actor) fail('AUTH_REQUIRED', '28000');
      if (args.p_expected_owner !== actor) fail('ACCOUNT_CHANGED', '28000');
      const iterations = args.p_iterations;
      if (typeof args.p_salt !== 'string' || !SALT.test(args.p_salt)
          || typeof iterations !== 'number' || !Number.isInteger(iterations) || iterations < 100000 || iterations > 10000000
          || !isEnvelope(args.p_wrapped_key, 128)) {
        fail('INVALID_ACCOUNT_KEY', '22023');
      }
      // Two devices may race; both then use whichever record was stored first.
      if (!accountKeys.has(actor!)) {
        accountKeys.set(actor!, { salt: args.p_salt as string, iterations: iterations as number, wrapped_key: args.p_wrapped_key as string });
      }
      return { ...accountKeys.get(actor!)! };
    },

    replace_account_key(actor, args) {
      if (!actor) fail('AUTH_REQUIRED', '28000');
      if (args.p_expected_owner !== actor) fail('ACCOUNT_CHANGED', '28000');
      const iterations = args.p_iterations;
      if (typeof args.p_salt !== 'string' || !SALT.test(args.p_salt)
          || typeof iterations !== 'number' || !Number.isInteger(iterations) || iterations < 100000 || iterations > 10000000
          || !isEnvelope(args.p_wrapped_key, 128) || !isEnvelope(args.p_old_wrapped_key, 128)) {
        fail('INVALID_ACCOUNT_KEY', '22023');
      }
      const stored = accountKeys.get(actor!);
      if (!stored) fail('NOT_FOUND', 'P0002');
      if (stored!.wrapped_key !== args.p_old_wrapped_key) fail('KEY_CHANGED_ELSEWHERE', 'P0001');
      accountKeys.set(actor!, { salt: args.p_salt as string, iterations: iterations as number, wrapped_key: args.p_wrapped_key as string });
      return { ...accountKeys.get(actor!)! };
    },

    send_text(actor, args) {
      if (!actor) fail('AUTH_REQUIRED', '28000');
      if (args.p_expected_owner !== actor) fail('ACCOUNT_CHANGED', '28000');
      if (args.p_request_id === null || args.p_request_id === undefined) fail('REQUEST_ID_REQUIRED', '22023');
      const requestId = requireUuid(args.p_request_id);
      const lifetime = lifetimeOf(args.p_expires_in_seconds);
      if (typeof args.p_enc_body === 'string' && args.p_enc_body.length > 174804) fail('BODY_TOO_LARGE', '22023');
      if (!isEnvelope(args.p_enc_meta, 8192) || !isEnvelope(args.p_enc_body, 174804)) fail('INVALID_ENVELOPE', '22023');
      const hash = ['text', args.p_enc_meta, args.p_enc_body, lifetime ?? ''].join('\u001f');
      const existing = findRequest(actor!, requestId);
      if (existing) {
        if (existing.request_hash !== hash) fail('REQUEST_CONFLICT', '23505');
        return { id: existing.id, state: existing.state, revision: existing.created_revision };
      }
      enforceItemQuota(actor!, 'text', 0);
      const item: ItemRow = {
        id: crypto.randomUUID(), owner_id: actor!, request_id: requestId, request_hash: hash, kind: 'text', state: 'ready',
        enc_meta: args.p_enc_meta as string, enc_body: args.p_enc_body as string, object_key: null, expected_bytes: null,
        stored_bytes: null, created_at: now, ready_at: now, created_revision: null, expires_in_seconds: lifetime,
        expires_at: lifetime === null ? null : now + lifetime * 1000, deleted_at: null, cleanup_completed_at: null,
      };
      items.push(item);
      item.created_revision = bumpRevision(actor!);
      return { id: item.id, state: item.state, revision: item.created_revision };
    },

    begin_file(actor, args) {
      if (!actor) fail('AUTH_REQUIRED', '28000');
      if (args.p_expected_owner !== actor) fail('ACCOUNT_CHANGED', '28000');
      const lifetime = lifetimeOf(args.p_expires_in_seconds);
      const bytes = args.p_expected_bytes;
      if (args.p_request_id === null || args.p_request_id === undefined || !isEnvelope(args.p_enc_meta, 8192)
          || typeof bytes !== 'number' || !Number.isInteger(bytes) || bytes < 29 || bytes > 20971584) {
        fail('INVALID_FILE', '22023');
      }
      const requestId = requireUuid(args.p_request_id);
      const hash = ['file', args.p_enc_meta, bytes, lifetime ?? ''].join('\u001f');
      let item = findRequest(actor!, requestId);
      if (item) {
        if (item.request_hash !== hash) fail('REQUEST_CONFLICT', '23505');
      } else {
        enforceItemQuota(actor!, 'file', bytes as number);
        const id = crypto.randomUUID();
        item = {
          id, owner_id: actor!, request_id: requestId, request_hash: hash, kind: 'file', state: 'pending',
          enc_meta: args.p_enc_meta as string, enc_body: null, object_key: `${actor}/${id}`, expected_bytes: bytes as number,
          stored_bytes: null, created_at: now, ready_at: null, created_revision: null, expires_in_seconds: lifetime,
          expires_at: null, deleted_at: null, cleanup_completed_at: null,
        };
        items.push(item);
      }
      return { id: item!.id, object_key: item!.object_key, state: item!.state };
    },

    finish_file(actor, args) {
      if (!actor) fail('AUTH_REQUIRED', '28000');
      const item = ownItem(actor!, args.p_id);
      if (!item || item.kind !== 'file' || item.state === 'deleted') fail('NOT_FOUND', 'P0002');
      if (item!.state === 'ready') return { id: item!.id, state: 'ready', revision: item!.created_revision };
      const object = objects.get(item!.object_key!);
      if (!object) fail('UPLOAD_INCOMPLETE', 'P0002');
      if (object!.bytes.length !== item!.expected_bytes) fail('SIZE_MISMATCH', '22023');
      item!.state = 'ready';
      item!.stored_bytes = object!.bytes.length;
      item!.ready_at = now;
      // The lifetime of a file starts when its upload is confirmed.
      item!.expires_at = item!.expires_in_seconds === null ? null : now + item!.expires_in_seconds * 1000;
      item!.created_revision = bumpRevision(actor!);
      return { id: item!.id, state: 'ready', revision: item!.created_revision };
    },

    list_items(actor, args) {
      if (!actor) fail('UNAUTHENTICATED', '28000');
      const limit = args.p_limit === null || args.p_limit === undefined ? 30 : args.p_limit;
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) fail('INVALID_LIMIT', '22023');
      let cursorTime: number | null = null;
      let cursorId = '';
      const cursor = args.p_cursor;
      if (cursor !== null && cursor !== undefined) {
        const shape = cursor as { ready_at?: unknown; id?: unknown };
        if (typeof cursor !== 'object' || Array.isArray(cursor) || typeof shape.ready_at !== 'string' || typeof shape.id !== 'string'
            || Number.isNaN(Date.parse(shape.ready_at)) || !UUID.test(shape.id)) {
          fail('INVALID_CURSOR', '22023');
        }
        cursorTime = Date.parse(shape.ready_at as string);
        cursorId = (shape.id as string).toLowerCase();
      }
      const matched = items
        .filter(item => item.owner_id === actor && item.state === 'ready' && !expired(item))
        .filter(item => cursorTime === null || item.ready_at! < cursorTime || (item.ready_at === cursorTime && item.id < cursorId))
        .sort((a, b) => (b.ready_at! - a.ready_at!) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
      const page = matched.slice(0, limit as number);
      const last = page[page.length - 1];
      return {
        items: page.map(item => ({
          id: item.id, kind: item.kind, request_id: item.request_id, enc_meta: item.enc_meta,
          // Only bodies small enough to scan on the device are included, and only on request.
          enc_body: args.p_with_body === true && item.enc_body !== null && item.enc_body.length <= 44000 ? item.enc_body : null,
          ready_at: iso(item.ready_at), stored_bytes: item.stored_bytes, expires_at: iso(item.expires_at),
        })),
        next_cursor: matched.length > (limit as number) && last ? { ready_at: iso(last.ready_at), id: last.id } : null,
        revision: revisions.get(actor!) ?? 0,
      };
    },

    get_item(actor, args) {
      if (!actor) fail('UNAUTHENTICATED', '28000');
      const item = ownItem(actor!, args.p_id);
      if (!item || item.state !== 'ready' || expired(item)) fail('NOT_FOUND', 'P0002');
      return {
        id: item!.id, kind: item!.kind, request_id: item!.request_id, enc_meta: item!.enc_meta, enc_body: item!.enc_body,
        ready_at: iso(item!.ready_at), object_key: item!.object_key, stored_bytes: item!.stored_bytes, expires_at: iso(item!.expires_at),
      };
    },

    delete_item(actor, args) {
      if (!actor) fail('UNAUTHENTICATED', '28000');
      const item = ownItem(actor!, args.p_id);
      if (!item) fail('NOT_FOUND', 'P0002');
      if (item!.state !== 'deleted') {
        const wasReady = item!.state === 'ready';
        markDeleted(item!);
        if (wasReady) bumpRevision(actor!);
      }
      return { id: item!.id, state: 'deleted' };
    },

    create_doc(actor, args) {
      if (!actor) fail('AUTH_REQUIRED', '28000');
      if (args.p_expected_owner !== actor) fail('ACCOUNT_CHANGED', '28000');
      if (args.p_id === null || args.p_id === undefined || !isEnvelope(args.p_enc_key, 128) || !isEnvelope(args.p_enc_meta, 8192)) {
        fail('INVALID_ENVELOPE', '22023');
      }
      const id = requireUuid(args.p_id).toLowerCase();
      const stored = docs.get(id);
      if (stored) {
        // A retry returns the stored document; anything else with this id is a conflict.
        if (stored.owner_id !== actor || stored.state !== 'active' || stored.enc_key !== args.p_enc_key) fail('REQUEST_CONFLICT', '23505');
        return { id: stored.id, head_seq: stored.head_seq };
      }
      const own = [...docs.values()].filter(doc => doc.owner_id === actor);
      if (own.filter(doc => doc.state === 'active').length >= limits.activeDocs) fail('QUOTA_EXCEEDED', 'P0001');
      for (const doc of own) {
        if (doc.state === 'deleted' && doc.deleted_at !== null && doc.deleted_at < now - 7 * DAY_MS) docs.delete(doc.id);
      }
      if ([...docs.values()].filter(doc => doc.owner_id === actor).length >= limits.allDocRows) fail('QUOTA_EXCEEDED', 'P0001');
      docs.set(id, {
        id, owner_id: actor!, enc_key: args.p_enc_key as string, enc_meta: args.p_enc_meta as string, state: 'active',
        head_seq: 0, version: 0, stored_chars: 0, updated_at: now, deleted_at: null, updates: [], shares: new Map(),
      });
      return { id, head_seq: 0 };
    },

    list_docs(actor) {
      if (!actor) fail('AUTH_REQUIRED', '28000');
      return [...docs.values()]
        .filter(doc => doc.state === 'active' && (doc.owner_id === actor || doc.shares.has(actor!)))
        .sort((a, b) => (b.updated_at - a.updated_at) || (a.id < b.id ? 1 : -1))
        .map(doc => {
          const share = doc.shares.get(actor!);
          const own = doc.owner_id === actor;
          return {
            id: doc.id, enc_key: own ? doc.enc_key : share!.enc_key, enc_meta: doc.enc_meta, head_seq: doc.head_seq,
            updated_at: iso(doc.updated_at), owner_id: doc.owner_id, owner_email: own ? null : accounts.get(doc.owner_id)?.email ?? null,
            role: own ? 'owner' : share!.role, owner_public_key: own ? null : shareKeys.get(doc.owner_id)?.public_key ?? null,
          };
        });
    },

    rename_doc(actor, args) {
      if (!actor) fail('AUTH_REQUIRED', '28000');
      if (!isEnvelope(args.p_enc_meta, 8192)) fail('INVALID_ENVELOPE', '22023');
      const doc = activeDoc(actor!, args.p_id);
      doc.enc_meta = args.p_enc_meta as string;
      doc.updated_at = now;
      return { id: doc.id };
    },

    append_doc_update(actor, args) {
      if (!actor) fail('AUTH_REQUIRED', '28000');
      const update = args.p_enc_update;
      if (typeof update === 'string' && update.length > 349528) fail('UPDATE_TOO_LARGE', '22023');
      if (!isEnvelope(update, 349528)) fail('INVALID_ENVELOPE', '22023');
      const doc = writableDoc(actor!, args.p_id);
      // Past this size a device must merge the history into a snapshot first.
      if (doc.stored_chars + (update as string).length > limits.docStoredChars) fail('COMPACTION_REQUIRED', 'P0001');
      doc.head_seq++;
      doc.updates.push({ seq: doc.head_seq, kind: 'update', enc_update: update as string });
      doc.stored_chars += (update as string).length;
      doc.updated_at = now;
      doc.version = doc.head_seq;
      notify('doc_versions', { doc_id: doc.id, owner_id: doc.owner_id, head_seq: doc.version }, doc.owner_id, doc.shares.keys());
      return { id: doc.id, seq: doc.head_seq };
    },

    get_doc_updates(actor, args) {
      if (!actor) fail('AUTH_REQUIRED', '28000');
      const doc = readableDoc(actor!, args.p_id);
      const after = typeof args.p_after_seq === 'number' ? args.p_after_seq : 0;
      const own = doc.owner_id === actor;
      return {
        id: doc.id, enc_key: own ? doc.enc_key : doc.shares.get(actor!)!.enc_key, enc_meta: doc.enc_meta, head_seq: doc.head_seq,
        owner_id: doc.owner_id, role: own ? 'owner' : doc.shares.get(actor!)!.role,
        owner_public_key: own ? null : shareKeys.get(doc.owner_id)?.public_key ?? null,
        updates: doc.updates.filter(row => row.seq > after).sort((a, b) => a.seq - b.seq).map(row => ({ ...row })),
      };
    },

    compact_doc(actor, args) {
      if (!actor) fail('AUTH_REQUIRED', '28000');
      const snapshot = args.p_enc_snapshot;
      if (typeof snapshot === 'string' && snapshot.length > 2796204) fail('UPDATE_TOO_LARGE', '22023');
      if (!isEnvelope(snapshot, 2796204)) fail('INVALID_ENVELOPE', '22023');
      const doc = writableDoc(actor!, args.p_id);
      const upto = args.p_upto_seq;
      // A snapshot below the newest one would only add stored bytes, so it is refused.
      if (typeof upto !== 'number' || !Number.isInteger(upto) || upto < 1 || upto > doc.head_seq
          || doc.updates.some(row => row.kind === 'snapshot' && row.seq > upto)) {
        fail('INVALID_SEQUENCE', '22023');
      }
      doc.updates = doc.updates.filter(row => row.seq > (upto as number));
      doc.updates.push({ seq: upto as number, kind: 'snapshot', enc_update: snapshot as string });
      doc.stored_chars = doc.updates.reduce((sum, row) => sum + row.enc_update.length, 0);
      return { id: doc.id, head_seq: doc.head_seq, stored_chars: doc.stored_chars };
    },

    delete_doc(actor, args) {
      if (!actor) fail('AUTH_REQUIRED', '28000');
      const doc = typeof args.p_id === 'string' ? docs.get(args.p_id.toLowerCase()) : undefined;
      if (!doc || doc.owner_id !== actor) fail('NOT_FOUND', 'P0002');
      if (doc!.state !== 'deleted') {
        // The key and every change are erased at once; only an empty marker remains.
        doc!.updates = [];
        doc!.state = 'deleted';
        doc!.enc_key = null;
        doc!.enc_meta = null;
        doc!.stored_chars = 0;
        doc!.deleted_at = now;
        doc!.updated_at = now;
        doc!.version++;
        doc!.shares.clear();
        notify('doc_versions', { doc_id: doc!.id, owner_id: doc!.owner_id, head_seq: doc!.version }, doc!.owner_id);
        for (const relay of relays) {
          if (relay.topic === `doc:${doc!.id}` && relay.joined) { relay.joined = false; later(() => relay.onStatus(false)); }
        }
      }
      return { id: doc!.id, state: 'deleted' };
    },

    get_share_key(actor) {
      if (!actor) fail('AUTH_REQUIRED', '28000');
      const stored = shareKeys.get(actor!);
      return stored ? { ...stored } : null;
    },

    init_share_key(actor, args) {
      if (!actor) fail('AUTH_REQUIRED', '28000');
      if (args.p_expected_owner !== actor) fail('ACCOUNT_CHANGED', '28000');
      if (typeof args.p_public_key !== 'string' || !SHARE_PUBLIC_KEY.test(args.p_public_key) || !isEnvelope(args.p_enc_private_key, 512)) {
        fail('INVALID_SHARE_KEY', '22023');
      }
      // Two devices may race; both then use whichever pair was stored first.
      if (!shareKeys.has(actor!)) shareKeys.set(actor!, { public_key: args.p_public_key as string, enc_private_key: args.p_enc_private_key as string });
      return { ...shareKeys.get(actor!)! };
    },

    find_share_key(actor, args) {
      if (!actor) fail('AUTH_REQUIRED', '28000');
      const address = typeof args.p_email === 'string' && args.p_email.length <= 254 ? args.p_email.trim().toLowerCase() : null;
      const found = address === null ? undefined : [...accounts].find(([, account]) => account.email.toLowerCase() === address);
      // An unknown address and an account without a key pair answer the same.
      const key = found ? shareKeys.get(found[0]) : undefined;
      if (!found || !key) fail('NOT_FOUND', 'P0002');
      return { user_id: found![0], public_key: key!.public_key };
    },

    share_doc(actor, args) {
      if (!actor) fail('AUTH_REQUIRED', '28000');
      const role = args.p_role;
      if ((role !== 'view' && role !== 'edit') || args.p_member_id === null || args.p_member_id === undefined) fail('INVALID_SHARE', '22023');
      const member = requireUuid(args.p_member_id).toLowerCase();
      if (member === actor) fail('INVALID_SHARE', '22023');
      if (!isEnvelope(args.p_enc_key, 128)) fail('INVALID_ENVELOPE', '22023');
      const doc = activeDoc(actor!, args.p_id);
      if (!shareKeys.has(member)) fail('NOT_FOUND', 'P0002');
      if (!doc.shares.has(member) && doc.shares.size >= limits.docMembers) fail('QUOTA_EXCEEDED', 'P0001');
      const previous = doc.shares.get(member);
      doc.shares.set(member, { enc_key: args.p_enc_key as string, role: role as 'view' | 'edit', created_at: previous?.created_at ?? now });
      // A member reduced to viewing keeps listening; nothing is closed here.
      return { id: doc.id, member_id: member, role };
    },

    unshare_doc(actor, args) {
      if (!actor) fail('AUTH_REQUIRED', '28000');
      const doc = typeof args.p_id === 'string' ? docs.get(args.p_id.toLowerCase()) : undefined;
      const member = typeof args.p_member_id === 'string' ? args.p_member_id.toLowerCase() : null;
      if (!doc || doc.state !== 'active' || member === null
          || (doc.owner_id !== actor && (member !== actor || !doc.shares.has(actor!)))) fail('NOT_FOUND', 'P0002');
      doc!.shares.delete(member!);
      for (const relay of relays) {
        if (relay.topic === `doc:${doc!.id}` && relay.joined && relay.device.userId === member) { relay.joined = false; later(() => relay.onStatus(false)); }
      }
      return { id: doc!.id, member_id: member };
    },

    list_doc_shares(actor, args) {
      if (!actor) fail('AUTH_REQUIRED', '28000');
      const doc = activeDoc(actor!, args.p_id);
      return [...doc.shares].sort((a, b) => (a[1].created_at - b[1].created_at) || (a[0] < b[0] ? -1 : 1)).map(([member, share]) => ({
        member_id: member, email: accounts.get(member)?.email ?? null, role: share.role, public_key: shareKeys.get(member)?.public_key ?? null }));
    },
  };

  // A document the caller may read: its own, or one shared with it.
  function readableDoc(actor: string, id: unknown): DocRow {
    const doc = typeof id === 'string' ? docs.get(id.toLowerCase()) : undefined;
    if (!doc || doc.state !== 'active' || (doc.owner_id !== actor && !doc.shares.has(actor))) fail('NOT_FOUND', 'P0002');
    return doc!;
  }

  function writableDoc(actor: string, id: unknown): DocRow {
    const doc = readableDoc(actor, id);
    if (doc.owner_id !== actor && doc.shares.get(actor)!.role !== 'edit') fail('READ_ONLY', '42501');
    return doc;
  }

  function activeDoc(actor: string, id: unknown): DocRow {
    const doc = typeof id === 'string' ? docs.get(id.toLowerCase()) : undefined;
    if (!doc || doc.owner_id !== actor || doc.state !== 'active') fail('NOT_FOUND', 'P0002');
    return doc!;
  }

  function takeLoss(operation: string): boolean {
    const index = lost.indexOf(operation);
    if (index < 0) return false;
    lost.splice(index, 1);
    return true;
  }

  // --- One browser ---------------------------------------------------------------
  function createBackend(): Backend {
    const device: Device = { userId: null, listeners: new Set() };
    devices.add(device);
    const sessionOf = (): BackendSession | null => {
      const account = device.userId ? accounts.get(device.userId) : undefined;
      return device.userId && account ? { userId: device.userId, email: account.email } : null;
    };
    const announce = (target: Device) => {
      const account = target.userId ? accounts.get(target.userId) : undefined;
      const session = target.userId && account ? { userId: target.userId, email: account.email } : null;
      for (const listener of [...target.listeners]) later(() => { if (target.listeners.has(listener)) listener(session); });
    };
    const leaveChannels = (target: Device) => {
      for (const relay of relays) {
        if (relay.device === target && relay.joined) { relay.joined = false; later(() => relay.onStatus(false)); }
      }
    };

    return {
      async rpc(name: string, args: Record<string, unknown> = {}): Promise<BackendResult> {
        const handler = functions[name];
        if (!handler) return { data: null, error: { message: `Could not find the function public.${name} in the schema cache`, code: 'PGRST202' } };
        try {
          const data = handler(device.userId, args);
          // The change is applied; only the answer never reaches the device.
          if (takeLoss(name)) return { data: null, error: { message: 'NETWORK_ERROR: the response was lost' } };
          return { data: data === undefined ? null : structuredClone(data), error: null };
        } catch (reason) {
          if (reason instanceof ServerError) {
            const error: BackendError = { message: reason.message, code: reason.code };
            return { data: null, error };
          }
          throw reason;
        }
      },

      async session() {
        return sessionOf();
      },

      async signIn(email: string, password: string) {
        const found = [...accounts].find(([, account]) => account.email === email && account.password === password);
        if (!found) return false;
        if (device.userId !== found[0]) leaveChannels(device);
        device.userId = found[0];
        announce(device);
        return true;
      },

      async signUp(email: string, password: string, inviteCode: string) {
        const address = email.trim().toLowerCase();
        // As the auth service does: an existing address is refused before any code is looked at.
        if ([...accounts.values()].some(account => account.email.toLowerCase() === address)) return 'rejected';
        if (!/^[A-Za-z0-9_-]{43}$/.test(inviteCode)) return 'invite';
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(inviteCode)));
        const hash = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
        // Checked and counted without yielding, so two sign-ups cannot share the last use.
        const invite = invites.find(candidate => candidate.hash === hash && candidate.revoked_at === null
          && candidate.expires_at > now && candidate.used_count < candidate.max_uses
          && (candidate.email_rule === null
            || (candidate.email_rule.startsWith('@') ? address.endsWith(candidate.email_rule) : address === candidate.email_rule)));
        if (!invite) return 'invite';
        if ([...accounts.values()].some(account => account.email.toLowerCase() === address)) return 'rejected';
        invite.used_count++;
        if (password.length < 12) return 'rejected';
        const id = crypto.randomUUID();
        accounts.set(id, { email, password });
        revisions.set(id, 0);
        leaveChannels(device);
        device.userId = id;
        announce(device);
        return 'ok';
      },

      async signOut(everywhere = false) {
        const userId = device.userId;
        for (const target of devices) {
          if (target === device || (everywhere && userId !== null && target.userId === userId)) {
            if (target.userId === null) continue;
            target.userId = null;
            leaveChannels(target);
            announce(target);
          }
        }
        return true;
      },

      onSession(listener): Subscription {
        device.listeners.add(listener);
        later(() => { if (device.listeners.has(listener)) listener(sessionOf()); });
        return { close: () => { device.listeners.delete(listener); } };
      },

      async upload(objectKey: string, data: Blob, uploadOptions: UploadOptions): Promise<void> {
        const check = () => {
          if (uploadOptions.signal.aborted) throw new Error('UPLOAD_CANCELLED');
          if (!device.userId || device.userId !== uploadOptions.expectedUserId) throw new Error('AUTH_REQUIRED');
        };
        // Only the caller's own reservation that is still waiting for its bytes may be written.
        const allowed = () => items.some(item => item.owner_id === device.userId && item.kind === 'file'
          && item.state === 'pending' && item.object_key === objectKey);
        const store = (bytes: Uint8Array<ArrayBuffer>) => {
          if (!allowed()) throw new Error('UPLOAD_HTTP_403');
          if (objects.has(objectKey)) throw new Error('UPLOAD_HTTP_409');
          objects.set(objectKey, { bytes, created_at: now });
        };
        check();
        if (data.size > 20971584) throw new Error('UPLOAD_HTTP_413');
        const total = data.size;

        if (total <= RESUMABLE_THRESHOLD) {
          stats.uploadsStarted++;
          const bytes = new Uint8Array(await data.arrayBuffer());
          check();
          store(bytes);
          stats.bytesReceived += bytes.length;
          if (takeLoss('upload')) throw new Error('NETWORK_ERROR: the response was lost');
          await uploadOptions.onProgress(total, total);
          return;
        }

        let partial = uploadOptions.state.uploadUrl ? partials.get(uploadOptions.state.uploadUrl) : undefined;
        if (!partial || partial.objectKey !== objectKey || partial.total !== total) {
          if (!allowed()) throw new Error('UPLOAD_HTTP_403');
          if (objects.has(objectKey)) throw new Error('UPLOAD_HTTP_409');
          stats.uploadsStarted++;
          const url = `memory://upload/${crypto.randomUUID()}`;
          partial = { objectKey, total, received: new Uint8Array(total), offset: 0 };
          partials.set(url, partial);
          uploadOptions.state.uploadUrl = url;
        }
        await uploadOptions.onProgress(partial.offset, total);
        let chunks = 0;
        while (partial.offset < total) {
          check();
          const end = Math.min(partial.offset + CHUNK_BYTES, total);
          const chunk = new Uint8Array(await data.slice(partial.offset, end).arrayBuffer());
          partial.received.set(chunk, partial.offset);
          partial.offset = end;
          stats.bytesReceived += chunk.length;
          chunks++;
          if (partial.offset === total) {
            store(partial.received);
            partials.delete(uploadOptions.state.uploadUrl!);
          }
          if (interruptAfterChunks !== null && chunks >= interruptAfterChunks) {
            interruptAfterChunks = null;
            throw new Error('NETWORK_ERROR: the connection dropped');
          }
          if (partial.offset === total && takeLoss('upload')) throw new Error('NETWORK_ERROR: the response was lost');
          await uploadOptions.onProgress(partial.offset, total);
        }
      },

      async download(objectKey: string): Promise<Blob> {
        const item = items.find(row => row.owner_id === device.userId && row.kind === 'file' && row.state === 'ready'
          && row.object_key === objectKey && !expired(row));
        const object = item ? objects.get(objectKey) : undefined;
        if (!object) throw new Error('OBJECT_NOT_FOUND');
        return new Blob([object.bytes.slice()], { type: 'application/octet-stream' });
      },

      watch(table, column, value, onChange, onStatus): Subscription {
        const watcher: Watcher = { device, table, column, value, onChange, onStatus };
        watchers.add(watcher);
        later(() => { if (watchers.has(watcher)) onStatus(signalsConnected); });
        return { close: () => { watchers.delete(watcher); } };
      },

      relay(topic, onMessage, onStatus): RelayChannel {
        const relay: Relay = { device, topic, joined: false, onMessage, onStatus };
        relays.add(relay);
        later(() => {
          if (!relays.has(relay)) return;
          relay.joined = signalsConnected && canUseDocChannel(device.userId, topic);
          onStatus(relay.joined);
        });
        return {
          send(event: string, payload: unknown) {
            if (!relay.joined || !signalsConnected || !canSendDocChannel(device.userId, topic)) return;
            const copy = structuredClone(payload);
            for (const other of [...relays]) {
              // Never back to the sender, and only to parties authorized for the topic.
              if (other === relay || other.device === device || other.topic !== topic || !other.joined) continue;
              later(() => { if (relays.has(other) && other.joined && signalsConnected) other.onMessage(event, structuredClone(copy)); });
            }
          },
          close() {
            relays.delete(relay);
          },
        };
      },
    };
  }

  // --- Test and administration handle ----------------------------------------------
  return {
    createBackend,
    limits,
    stats,
    createAccount(email: string, password: string): string {
      const id = crypto.randomUUID();
      accounts.set(id, { email, password });
      revisions.set(id, 0);
      return id;
    },
    // What an operator does once, directly in the database.
    makeAdmin(userId: string) { admins.add(userId); },
    now: () => now,
    setNow(time: number) { now = time; },
    advance(milliseconds: number) { now += milliseconds; },
    // The next call of this server function (or 'upload') takes effect, but its answer is lost.
    loseNextResponse(operation: string) { lost.push(operation); },
    // The next resumable upload stops after this many chunks, keeping what was received.
    interruptNextUpload(afterChunks = 1) { interruptAfterChunks = afterChunks; },
    setSignals(connected: boolean) {
      if (signalsConnected === connected) return;
      signalsConnected = connected;
      for (const watcher of [...watchers]) later(() => { if (watchers.has(watcher)) watcher.onStatus(connected); });
      for (const relay of [...relays]) {
        relay.joined = connected && canUseDocChannel(relay.device.userId, relay.topic);
        later(() => { if (relays.has(relay)) relay.onStatus(relay.joined); });
      }
    },
    // What the scheduled worker does with the service role.
    expireItems(limit = 200): number {
      const due = items.filter(item => item.state === 'ready' && expired(item)).sort((a, b) => a.expires_at! - b.expires_at!).slice(0, limit);
      for (const item of due) markDeleted(item);
      for (const owner of new Set(due.map(item => item.owner_id))) bumpRevision(owner);
      return due.length;
    },
    // Stands in for the storage cleanup worker: removes objects of deleted files.
    cleanDeletedFiles(): number {
      let cleaned = 0;
      for (const item of items) {
        if (item.kind !== 'file' || item.state !== 'deleted' || item.cleanup_completed_at !== null) continue;
        if (item.object_key) objects.delete(item.object_key);
        item.cleanup_completed_at = now;
        cleaned++;
      }
      return cleaned;
    },
    // Raw server-side state, as an operator of the server would see it.
    inspect() {
      return {
        items: items.map(item => ({ ...item })),
        docs: [...docs.values()].map(doc => ({ ...doc, updates: doc.updates.map(row => ({ ...row })), shares: new Map([...doc.shares].map(([member, share]) => [member, { ...share }])) })),
        shareKeys: new Map([...shareKeys].map(([owner, record]) => [owner, { ...record }])),
        accountKeys: new Map([...accountKeys].map(([owner, record]) => [owner, { ...record }])),
        objects: new Map([...objects].map(([name, object]) => [name, object.bytes.slice()])),
        revisions: new Map(revisions),
      };
    },
  };
}

export type MemoryStore = ReturnType<typeof createMemoryStore>;

export function createMemoryBackend(store: MemoryStore = createMemoryStore()): Backend {
  return store.createBackend();
}
