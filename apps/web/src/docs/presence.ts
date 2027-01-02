import * as Y from 'yjs';

// Who else has this document open, and where their caret is. Devices tell each other
// over the document's live channel, in frames sealed with the document key; nothing
// is stored. Every frame comes from another client and is checked as untrusted input.
// This file has no DOM in it, so its rules can be tested on their own.

export const PRESENCE_EVENT = 'p';
export const PRESENCE_SEND_MS = 100;
export const PRESENCE_HEARTBEAT_MS = 5_000;
export const PRESENCE_EXPIRY_MS = 12_000;
export const PRESENCE_MAX_BYTES = 2_048;
export const PRESENCE_MAX_PEERS = 20;
export const PRESENCE_MAX_LABEL = 40;
export const PRESENCE_COLORS = ['#b3541e', '#1f6fb2', '#7a3fa0', '#0f7b6c', '#b0306a', '#6b6f12'] as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface PresenceFrame {
  // One per open editor, random; not an account or device identifier.
  session: string;
  account: string;
  // The device name its owner chose; may be empty.
  name: string;
  color: number;
  // Null when the device has the document open but no caret in the text.
  anchor: Y.RelativePosition | null;
  head: Y.RelativePosition | null;
  leaving: boolean;
}

export interface Peer extends PresenceFrame {
  seenAt: number;
}

function clip(text: string, count: number): string {
  // Counted in code points so a Korean syllable or emoji is never cut in half.
  return Array.from(text).slice(0, count).join('');
}

export function colorOf(session: string): number {
  let sum = 0;
  for (const char of session) sum = (sum * 31 + char.charCodeAt(0)) >>> 0;
  return sum % PRESENCE_COLORS.length;
}

export function encodePresence(frame: PresenceFrame): Uint8Array<ArrayBuffer> {
  return new Uint8Array(new TextEncoder().encode(JSON.stringify({
    s: frame.session, a: frame.account, n: clip(frame.name, PRESENCE_MAX_LABEL), c: frame.color,
    ...(frame.leaving ? { x: 1 } : {}),
    ...(frame.anchor && frame.head ? { p: Y.relativePositionToJSON(frame.anchor), q: Y.relativePositionToJSON(frame.head) } : {}),
  })));
}

function position(value: unknown): Y.RelativePosition | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  try {
    return Y.createRelativePositionFromJSON(value);
  } catch {
    return null;
  }
}

// Returns null for anything that is not a well-formed frame.
export function decodePresence(data: Uint8Array): PresenceFrame | null {
  if (data.length === 0 || data.length > PRESENCE_MAX_BYTES) return null;
  let value: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    value = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const { s, a, n, c, x, p, q } = value;
  if (typeof s !== 'string' || !UUID.test(s) || typeof a !== 'string' || !UUID.test(a)) return null;
  if (typeof n !== 'string' || Array.from(n).length > PRESENCE_MAX_LABEL) return null;
  if (typeof c !== 'number' || !Number.isInteger(c) || c < 0 || c >= PRESENCE_COLORS.length) return null;
  if (x !== undefined && x !== 1) return null;
  const anchor = p === undefined ? null : position(p);
  const head = q === undefined ? null : position(q);
  if ((p !== undefined || q !== undefined) && (!anchor || !head)) return null;
  // Control characters would let a name break out of its line.
  const name = n.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').trim();
  return { session: s.toLowerCase(), account: a.toLowerCase(), name, color: c, anchor, head, leaving: x === 1 };
}

// The other editors currently on the document, as told by their own frames.
export function createPeerTable(selfSession: string) {
  const peers = new Map<string, Peer>();
  const self = selfSession.toLowerCase();
  return {
    // True when the set of peers or anything shown about one may have changed.
    accept(frame: PresenceFrame, now: number): boolean {
      if (frame.session === self) return false;
      if (frame.leaving) return peers.delete(frame.session);
      if (!peers.has(frame.session) && peers.size >= PRESENCE_MAX_PEERS) return false;
      peers.set(frame.session, { ...frame, seenAt: now });
      return true;
    },
    // Drops peers that stopped sending. True when any was dropped.
    prune(now: number): boolean {
      let dropped = false;
      for (const [session, peer] of peers) {
        if (now - peer.seenAt >= PRESENCE_EXPIRY_MS) { peers.delete(session); dropped = true; }
      }
      return dropped;
    },
    clear(): boolean {
      const had = peers.size > 0;
      peers.clear();
      return had;
    },
    // Oldest session id first, so the order on screen does not jump around.
    list(): Peer[] {
      return [...peers.values()].sort((a, b) => a.session.localeCompare(b.session));
    },
  };
}

export type PeerTable = ReturnType<typeof createPeerTable>;

export function caretOf(text: Y.Text, start: number, end: number): { anchor: Y.RelativePosition; head: Y.RelativePosition } {
  const bound = (index: number) => Math.max(0, Math.min(text.length, Math.floor(index) || 0));
  // Bound to the character before it, like this device's own caret: what someone
  // else inserts at the same spot lands after it.
  return {
    anchor: Y.createRelativePositionFromTypeIndex(text, bound(Math.min(start, end)), -1),
    head: Y.createRelativePositionFromTypeIndex(text, bound(Math.max(start, end)), -1),
  };
}

// Where a peer's caret is in the text as it is now, or null when it has none or it
// points into something this device has not received yet.
export function rangeOf(peer: PresenceFrame, doc: Y.Doc, text: Y.Text): { start: number; end: number } | null {
  if (!peer.anchor || !peer.head) return null;
  let from: Y.AbsolutePosition | null;
  let to: Y.AbsolutePosition | null;
  try {
    from = Y.createAbsolutePositionFromRelativePosition(peer.anchor, doc);
    to = Y.createAbsolutePositionFromRelativePosition(peer.head, doc);
  } catch {
    return null;
  }
  if (!from || !to || from.type !== text || to.type !== text) return null;
  const start = Math.max(0, Math.min(text.length, Math.min(from.index, to.index)));
  const end = Math.max(start, Math.min(text.length, Math.max(from.index, to.index)));
  return { start, end };
}

// The name shown for a peer. Another device of the same account shows the device
// name its owner chose. For another account only what this editor already knows is
// used: the address of the document's owner; nobody's name is taken from the frame.
export function labelOf(peer: PresenceFrame, selfAccount: string, docOwner: string, ownerEmail: string | null): string {
  if (peer.account === selfAccount.toLowerCase()) return clip(peer.name, PRESENCE_MAX_LABEL) || '다른 기기';
  if (peer.account === docOwner.toLowerCase() && ownerEmail) return clip(ownerEmail.split('@')[0], PRESENCE_MAX_LABEL) || '참여자';
  return '참여자';
}

export interface PeerMark {
  session: string;
  label: string;
  color: string;
  start: number;
  end: number;
}

export interface OverlayPiece {
  from: number;
  to: number;
  // Colour of the selection covering this stretch of text, if any.
  highlight: string | null;
  // Carets that stand right before this stretch.
  carets: PeerMark[];
}

// Cuts the text into stretches at every caret and selection edge, so an overlay
// that repeats the text can place the marks without measuring anything.
// The last piece may be empty: it carries carets standing at the very end.
export function overlayPieces(length: number, marks: PeerMark[]): OverlayPiece[] {
  const within = marks.map(mark => ({ ...mark, start: Math.max(0, Math.min(length, mark.start)), end: Math.max(0, Math.min(length, mark.end)) }));
  const cuts = [...new Set([0, length, ...within.flatMap(mark => [mark.start, mark.end])])].sort((a, b) => a - b);
  const pieces: OverlayPiece[] = [];
  for (let index = 0; index < cuts.length; index++) {
    const from = cuts[index];
    const to = cuts[index + 1] ?? from;
    if (index === cuts.length - 1 && !within.some(mark => mark.end === from)) break;
    const cover = within.find(mark => mark.start < mark.end && mark.start <= from && to <= mark.end && from < to);
    pieces.push({ from, to, highlight: cover ? cover.color : null, carets: within.filter(mark => mark.end === from) });
  }
  return pieces;
}
