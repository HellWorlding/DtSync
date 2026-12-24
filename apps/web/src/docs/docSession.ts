import * as Y from 'yjs';

export interface IncomingUpdate {
  seq: number;
  kind: 'update' | 'snapshot';
  data: Uint8Array<ArrayBuffer>;
}

// The network side of one document, already bound to its key and id.
export interface DocTransport {
  open(): Promise<{ title: string; updates: IncomingUpdate[] }>;
  fetch(afterSeq: number): Promise<{ updates: IncomingUpdate[] }>;
  append(update: Uint8Array<ArrayBuffer>): Promise<number>;
  compact(uptoSeq: number, snapshot: Uint8Array<ArrayBuffer>): Promise<void>;
}

export interface DocSessionState {
  status: 'loading' | 'ready' | 'error';
  title: string;
  saving: boolean;
  error: unknown;
}

export interface Stroke {
  id: string;
  color: string;
  width: number;
  // Flat x, y pairs in document pixels.
  points: number[];
}

const REMOTE = 'remote';

function isHighSurrogate(code: number) { return code >= 0xd800 && code <= 0xdbff; }
function isLowSurrogate(code: number) { return code >= 0xdc00 && code <= 0xdfff; }

// Turns "the field now reads `next`" into the smallest delete and insert. The
// range never splits a surrogate pair, which would corrupt an emoji in transit.
export function applyTextChange(text: Y.Text, next: string): void {
  const previous = text.toString();
  if (previous === next) return;
  let start = 0;
  const limit = Math.min(previous.length, next.length);
  while (start < limit && previous.charCodeAt(start) === next.charCodeAt(start)) start++;
  if (start > 0 && isHighSurrogate(previous.charCodeAt(start - 1))) start--;
  let endPrevious = previous.length;
  let endNext = next.length;
  while (endPrevious > start && endNext > start && previous.charCodeAt(endPrevious - 1) === next.charCodeAt(endNext - 1)) { endPrevious--; endNext--; }
  if (endPrevious < previous.length && isLowSurrogate(previous.charCodeAt(endPrevious))) { endPrevious++; endNext++; }
  const run = () => {
    if (endPrevious > start) text.delete(start, endPrevious - start);
    if (endNext > start) text.insert(start, next.slice(start, endNext));
  };
  if (text.doc) text.doc.transact(run); else run();
}

// Where a caret at `index` ends up after someone else's change.
export function shiftIndex(index: number, delta: Array<{ retain?: number; insert?: unknown; delete?: number }>): number {
  let position = 0;
  let result = index;
  for (const step of delta) {
    if (step.retain !== undefined) position += step.retain;
    else if (typeof step.insert === 'string') {
      if (position <= result) result += step.insert.length;
      position += step.insert.length;
    } else if (step.delete !== undefined && position < result) result -= Math.min(step.delete, result - position);
  }
  return result;
}

export function createDocSession(transport: DocTransport, onChange: (state: DocSessionState) => void,
  options: { flushMs?: number; compactAfter?: number; onLocalUpdate?: (update: Uint8Array<ArrayBuffer>) => void } = {}) {
  const flushMs = options.flushMs ?? 400;
  const compactAfter = options.compactAfter ?? 200;
  const doc = new Y.Doc();
  let state: DocSessionState = { status: 'loading', title: '', saving: false, error: null };
  let pending: Uint8Array[] = [];
  let seen = 0;
  let sinceSnapshot = 0;
  let held = false;
  let liveQueue: Uint8Array<ArrayBuffer>[] = [];
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let queue: Promise<void> = Promise.resolve();

  function update(patch: Partial<DocSessionState>) {
    state = { ...state, ...patch };
    if (!disposed) onChange(state);
  }

  function receive(updates: IncomingUpdate[]) {
    for (const incoming of updates) {
      Y.applyUpdate(doc, incoming.data, REMOTE);
      // Only contiguous reads advance this, so it is safe to compact up to it.
      seen = Math.max(seen, incoming.seq);
      sinceSnapshot = incoming.kind === 'snapshot' ? 0 : sinceSnapshot + 1;
    }
  }

  async function send(): Promise<void> {
    if (pending.length === 0) return;
    const batch = pending;
    pending = [];
    const merged = new Uint8Array(batch.length === 1 ? batch[0] : Y.mergeUpdates(batch));
    try {
      await transport.append(merged);
    } catch (reason) {
      const message = typeof reason === 'object' && reason !== null && 'message' in reason ? String(reason.message) : '';
      if (message.includes('COMPACTION_REQUIRED')) {
        // Fold everything already read into one snapshot, then try this change again.
        receive((await transport.fetch(seen)).updates);
        if (seen > 0) await transport.compact(seen, new Uint8Array(Y.encodeStateAsUpdate(doc)));
        sinceSnapshot = 0;
        await transport.append(merged);
        return;
      }
      // Keep the edit for the next attempt; it is still in the local document.
      pending = [merged, ...pending];
      throw reason;
    }
  }

  function sync(): Promise<void> {
    queue = queue.then(async () => {
      if (disposed || state.status === 'loading') return;
      update({ saving: pending.length > 0 });
      try {
        await send();
        // While text is being composed the field must not change underneath it.
        if (!held) {
          receive((await transport.fetch(seen)).updates);
          if (sinceSnapshot >= compactAfter && pending.length === 0 && seen > 0) {
            await transport.compact(seen, new Uint8Array(Y.encodeStateAsUpdate(doc)));
            sinceSnapshot = 0;
          }
        }
        update({ saving: pending.length > 0, error: null, status: 'ready' });
      } catch (reason) {
        update({ saving: pending.length > 0, error: reason });
      }
    });
    return queue;
  }

  doc.on('update', (change: Uint8Array, origin: unknown) => {
    if (origin === REMOTE || disposed) return;
    pending.push(change);
    options.onLocalUpdate?.(new Uint8Array(change));
    if (timer === undefined) timer = setTimeout(() => { timer = undefined; void sync(); }, flushMs);
  });

  queue = queue.then(async () => {
    try {
      const opened = await transport.open();
      if (disposed) return;
      receive(opened.updates);
      update({ status: 'ready', title: opened.title });
    } catch (reason) {
      update({ status: 'error', error: reason });
    }
  });

  return {
    doc,
    text: doc.getText('body'),
    strokes: doc.getArray<Stroke>('strokes'),
    getState: () => state,
    ready: () => queue,
    sync,
    // Stops incoming changes from being applied while an input method is composing.
    hold(value: boolean): void {
      held = value;
      if (value) return;
      for (const data of liveQueue.splice(0)) Y.applyUpdate(doc, data, REMOTE);
      void sync();
    },
    // A change relayed directly by another device. It is merged at once and will
    // arrive again through the stored path, which merging tolerates.
    applyLive(data: Uint8Array<ArrayBuffer>): void {
      if (disposed || state.status !== 'ready') return;
      if (held) liveQueue.push(data);
      else Y.applyUpdate(doc, data, REMOTE);
    },
    dispose(): void {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
      doc.destroy();
    },
  };
}

export type DocSession = ReturnType<typeof createDocSession>;
