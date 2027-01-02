import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { Backend, RelayChannel } from '../../../../packages/shared/src/inbox/backend';
import * as Y from 'yjs';
import { appendDocUpdate, compactDoc, fetchDocUpdates, openDoc, openLiveFrame, sealLiveFrame, type DocRole } from '../../../../packages/shared/src/inbox/docs';
import type { ShareKeys } from '../../../../packages/shared/src/inbox/sharing';
import { DEFAULT_ZOOM, ZOOM_STEPS, pageSize, stepZoom, toDocumentPoint } from './geometry';
import { applyTextChange, createDocSession, shiftIndex, type DocSession, type DocSessionState, type Stroke } from './docSession';
import { PRESENCE_COLORS, PRESENCE_EVENT, PRESENCE_HEARTBEAT_MS, PRESENCE_SEND_MS, caretOf, colorOf, createPeerTable, decodePresence, encodePresence,
  labelOf, overlayPieces, rangeOf, type PeerMark } from './presence';

const POLL_MS = 5_000;
// How often typing and pen movement are relayed while they happen.
const LIVE_MS = 70;
const MAX_LIVE_BYTES = 150_000;
const DRAFT_TTL_MS = 5_000;
const PRESENCE_PRUNE_MS = 2_000;
const MAX_POINTS = 4_000;
const MAX_PASTE_CHARS = 60_000;
const COLORS = [['#1d2420', '검정'], ['#c0392b', '빨강'], ['#1f6fb2', '파랑']] as const;

type Tool = 'type' | 'pen' | 'erase';

// A stroke still being drawn on another device: `from` is where these points belong.
interface InkFrame { id: string; color: string; width: number; from: number; points: number[]; done?: boolean }

function describe(error: unknown): string {
  const message = typeof error === 'object' && error !== null && 'message' in error ? String(error.message) : '';
  if (message.includes('DECRYPT_FAILED')) return '이 기기의 키로 열 수 없는 문서입니다.';
  if (message.includes('NOT_FOUND')) return '문서를 찾을 수 없습니다. 지워졌거나 공유가 해제되었을 수 있습니다.';
  if (message.includes('READ_ONLY')) return '이 문서는 볼 수만 있습니다. 변경은 저장되지 않습니다.';
  if (message.includes('UPDATE_TOO_LARGE')) return '한 번에 넣은 내용이 너무 큽니다. 나눠서 넣어 주세요.';
  if (message.includes('AUTH_REQUIRED') || message.includes('JWT')) return '로그인이 만료되었습니다. 다시 로그인해 주세요.';
  return '변경을 저장하지 못했습니다. 연결되면 다시 보냅니다.';
}

function pathOf(points: number[]): string {
  if (points.length < 4) return points.length === 2 ? `M${points[0]} ${points[1]}l0.01 0` : '';
  let path = `M${points[0]} ${points[1]}`;
  // Curves through midpoints hide the corners between sampled positions.
  for (let index = 2; index < points.length - 2; index += 2) {
    path += `Q${points[index]} ${points[index + 1]} ${(points[index] + points[index + 2]) / 2} ${(points[index + 1] + points[index + 3]) / 2}`;
  }
  return `${path}L${points[points.length - 2]} ${points[points.length - 1]}`;
}

// One document: typed text and a pen layer over it, both merged across devices.
// `ownerId` is the signed-in account. A shared document belongs to someone else, and
// everything encrypted for it is bound to that owner's id, learned when it is opened.
// `deviceName` is what this device's owner called it; other devices of the account
// show it next to this device's caret. `ownerEmail` is known only for a shared document.
export function DocEditor({ client, accountKey, ownerId, docId, shareKeys = null, deviceName = '', ownerEmail = null, onClose }: {
  client: Backend; accountKey: CryptoKey; ownerId: string; docId: string; shareKeys?: ShareKeys | null;
  deviceName?: string; ownerEmail?: string | null; onClose: () => void;
}) {
  const [role, setRole] = useState<DocRole>('owner');
  const [state, setState] = useState<DocSessionState>({ status: 'loading', title: '', saving: false, error: null });
  const [strokes, setStrokes] = useState<Stroke[]>([]);
  const [tool, setTool] = useState<Tool>('type');
  const [color, setColor] = useState<string>(COLORS[0][0]);
  const [inkVisible, setInkVisible] = useState(true);
  // View settings of this device only; neither is shared with other devices.
  const [viewChosen, setViewOnly] = useState(false);
  // A member who may only view cannot leave this mode.
  const readOnly = role === 'view';
  const viewOnly = viewChosen || readOnly;
  const [zoom, setZoom] = useState<number>(DEFAULT_ZOOM);
  const scale = useRef(1);
  const [draft, setDraft] = useState<Stroke | null>(null);
  const [remoteDrafts, setRemoteDrafts] = useState<Record<string, Stroke & { at: number }>>({});
  const [live, setLive] = useState(false);
  const [notice, setNotice] = useState('');
  // Other editors on this document right now, and the text their carets are placed in.
  const [peers, setPeers] = useState<{ marks: Array<PeerMark & { placed: boolean }>; text: string }>({ marks: [], text: '' });
  const announce = useRef<() => void>(() => undefined);
  const labels = useRef({ deviceName, ownerEmail });
  labels.current = { deviceName, ownerEmail };
  const [size, setSize] = useState({ width: 0, height: 0 });
  const session = useRef<DocSession | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const drawing = useRef<{ pointer: number; stroke: Stroke; pressure: number; samples: number; sent: number; timer?: number } | null>(null);
  const sendInk = useRef<(frame: InkFrame) => void>(() => undefined);
  const pencilSeen = useRef(false);
  const caret = useRef<{ start: Y.RelativePosition; end: Y.RelativePosition } | null>(null);

  // The caret is remembered relative to the character before it. Text another device
  // inserts at the same spot then lands after the caret, and this device's own typing stays in one piece.
  function rememberCaret() {
    const area = field.current;
    const current = session.current;
    if (!area || !current) return;
    caret.current = {
      start: Y.createRelativePositionFromTypeIndex(current.text, area.selectionStart, -1),
      end: Y.createRelativePositionFromTypeIndex(current.text, area.selectionEnd, -1),
    };
    announce.current();
  }

  function fit() {
    const area = field.current;
    if (!area) return;
    // The field grows with its text so the pen layer can cover all of it.
    // Measured without the previous size holding it open, and in unscaled pixels:
    // the zoom transform does not affect scrollWidth or scrollHeight.
    area.style.height = 'auto';
    area.style.width = 'auto';
    area.style.minWidth = '0';
    const { width, height } = pageSize(area.scrollWidth, area.scrollHeight, surface.current?.clientWidth ?? 0, 480, scale.current);
    area.style.minWidth = '';
    area.style.width = `${width}px`;
    area.style.height = `${height}px`;
    setSize(current => current.width === width && current.height === height ? current : { width, height });
  }

  useEffect(() => {
    let key: CryptoKey | null = null;
    let docOwner = ownerId;
    let canWrite = true;
    const current = createDocSession({
      open: async () => {
        const opened = await openDoc(client, accountKey, ownerId, docId, shareKeys);
        key = opened.key;
        docOwner = opened.owner_id;
        canWrite = opened.role !== 'view';
        setRole(opened.role);
        return opened;
      },
      fetch: after => fetchDocUpdates(client, key!, docOwner, docId, after),
      append: update => appendDocUpdate(client, key!, docOwner, docId, update),
      compact: (upto, snapshot) => compactDoc(client, key!, docOwner, docId, upto, snapshot),
    }, setState, { onLocalUpdate: update => relay(update) });
    session.current = current;
    let closed = false;
    let connected = false;
    let liveChannel: RelayChannel | null = null;
    let liveReady = false;
    let outbox: Uint8Array[] = [];
    let outTimer: number | undefined;
    // Presence: this editor's own id is random and lives only as long as the editor.
    const selfSession = crypto.randomUUID();
    const table = createPeerTable(selfSession);
    let presenceTimer: number | undefined;
    let farewell: string | null = null;
    let shownPeers = '';

    // Fast path: the same encrypted changes go straight to the other devices over the
    // socket. Nothing here is stored; a lost frame is made up by the saved path.
    async function flushRelay() {
      outTimer = undefined;
      const batch = outbox;
      outbox = [];
      if (!liveReady || !key || !liveChannel || batch.length === 0) return;
      const merged = new Uint8Array(batch.length === 1 ? batch[0] : Y.mergeUpdates(batch));
      if (merged.length > MAX_LIVE_BYTES) return;
      try {
        const d = await sealLiveFrame(key, docOwner, docId, merged);
        if (!closed && liveReady) liveChannel.send('u', { d });
      } catch {
        // The saved path still delivers this change.
      }
    }
    function relay(update: Uint8Array) {
      if (!liveReady || !canWrite) return;
      outbox.push(update);
      outTimer ??= window.setTimeout(() => void flushRelay(), LIVE_MS);
    }
    sendInk.current = frame => {
      if (!liveReady || !key || !liveChannel || !canWrite) return;
      const channel = liveChannel;
      void sealLiveFrame(key, docOwner, docId, new Uint8Array(new TextEncoder().encode(JSON.stringify(frame))))
        .then(d => { if (!closed && liveReady) channel.send('ink', { d }); })
        .catch(() => undefined);
    };
    const receiveInk = (frame: InkFrame) => {
      // Frames are decrypted with the document key, yet still treated as untrusted input.
      if (typeof frame?.id !== 'string' || frame.id.length > 64 || !Array.isArray(frame.points) || frame.points.length > 16_000
          || !Number.isInteger(frame.from) || frame.from < 0 || frame.from > 16_000 || frame.from % 2 !== 0
          || (!frame.done && !/^#[0-9a-f]{6}$/i.test(String(frame.color)))) return;
      setRemoteDrafts(drafts => {
        if (frame.done) { const { [frame.id]: _finished, ...rest } = drafts; return rest; }
        const points = drafts[frame.id]?.points.slice() ?? [];
        // A frame that overtook an earlier one leaves a gap; bridge it from the last known point.
        while (points.length < frame.from) points.push(points[points.length - 2] ?? frame.points[0], points[points.length - 1] ?? frame.points[1]);
        frame.points.forEach((value, index) => { points[frame.from + index] = Number(value) || 0; });
        return { ...drafts, [frame.id]: { id: frame.id, color: String(frame.color), width: Number(frame.width) || 2.5, points, at: Date.now() } };
      });
    };

    // Places every peer's caret in the text as it is now and hands the result to the screen.
    const showPeers = () => {
      const text = current.text.toString();
      const marks = table.list().map(peer => {
        const range = rangeOf(peer, current.doc, current.text);
        return {
          session: peer.session, color: PRESENCE_COLORS[peer.color],
          label: labelOf(peer, ownerId, docOwner, labels.current.ownerEmail),
          start: range?.start ?? 0, end: range?.end ?? 0, placed: range !== null,
        };
      });
      const placed = marks.some(mark => mark.placed);
      // The text is repeated in the overlay only while a caret has to be shown in it.
      const signature = JSON.stringify([marks, placed ? text.length : 0, placed ? text : '']);
      if (signature === shownPeers) return;
      shownPeers = signature;
      setPeers({ marks, text: placed ? text : '' });
    };
    const presenceFrame = (leaving: boolean) => {
      const area = field.current;
      const focused = !leaving && !!area && document.activeElement === area && current.getState().status === 'ready';
      const position = focused ? caretOf(current.text, area.selectionStart, area.selectionEnd) : null;
      return encodePresence({
        session: selfSession, account: ownerId, name: labels.current.deviceName, color: colorOf(selfSession),
        anchor: position?.anchor ?? null, head: position?.head ?? null, leaving,
      });
    };
    // A viewer may not send on the channel, so it is not shown to the others.
    const sendPresence = () => {
      presenceTimer = undefined;
      if (closed || !liveReady || !key || !liveChannel || !canWrite) return;
      const channel = liveChannel;
      void sealLiveFrame(key, docOwner, docId, presenceFrame(false))
        .then(d => { if (!closed && liveReady) channel.send(PRESENCE_EVENT, { d }); })
        .catch(() => undefined);
    };
    announce.current = () => { presenceTimer ??= window.setTimeout(sendPresence, PRESENCE_SEND_MS); };
    // Sealed ahead of time: when the editor closes there is no time left to seal anything.
    const sayGoodbye = () => {
      if (farewell && liveReady && liveChannel && canWrite) {
        try { liveChannel.send(PRESENCE_EVENT, { d: farewell }); } catch { /* The others drop this editor after a short silence. */ }
      }
    };
    const receivePresence = (data: Uint8Array) => {
      const frame = decodePresence(data);
      if (!frame) return;
      const known = table.list().some(peer => peer.session === frame.session);
      if (!table.accept(frame, Date.now())) return;
      showPeers();
      // A newcomer learns about this editor at once instead of at the next heartbeat.
      if (!known && !frame.leaving) announce.current();
    };

    const showText = (event?: Y.YTextEvent) => {
      const area = field.current;
      if (!area) return;
      const next = current.text.toString();
      if (area.value === next) return;
      const resolve = (position: Y.RelativePosition | undefined, fallback: number) =>
        (position && Y.createAbsolutePositionFromRelativePosition(position, current.doc)?.index)
        ?? (event ? shiftIndex(fallback, event.delta) : fallback);
      const start = resolve(caret.current?.start, area.selectionStart);
      const end = resolve(caret.current?.end, area.selectionEnd);
      area.value = next;
      if (document.activeElement === area) area.setSelectionRange(start, end);
      fit();
    };
    // Carets of the others move with the text, whoever changed it.
    const movePeers = () => showPeers();
    const showStrokes = () => {
      // Stored strokes are data from another device: only well-formed ones are drawn.
      const all = current.strokes.toArray().filter(stroke => typeof stroke?.id === 'string' && /^#[0-9a-f]{6}$/i.test(String(stroke.color))
        && Array.isArray(stroke.points) && stroke.points.length <= 16_000 && stroke.points.every(Number.isFinite)
        && Number.isFinite(stroke.width) && stroke.width > 0 && stroke.width <= 20);
      setStrokes(all);
      // The finished stroke replaces the copy that was shown while it was being drawn.
      setRemoteDrafts(drafts => {
        const kept = Object.fromEntries(Object.entries(drafts).filter(([id]) => !all.some(stroke => stroke.id === id)));
        return Object.keys(kept).length === Object.keys(drafts).length ? drafts : kept;
      });
    };
    current.text.observe(showText);
    current.text.observe(movePeers);
    current.strokes.observe(showStrokes);
    void current.ready().then(async () => {
      if (closed) return;
      showText();
      showStrokes();
      if (!key) return;
      const open = async (payload: unknown) => openLiveFrame(key!, docOwner, docId, String((payload as { d?: unknown } | null)?.d));
      liveChannel = client.relay(`doc:${docId}`, (event, payload) => {
        if (event === 'u') void open(payload).then(data => { if (!closed) current.applyLive(data); }).catch(() => undefined);
        if (event === 'ink') {
          void open(payload).then(data => { if (!closed) receiveInk(JSON.parse(new TextDecoder().decode(data)) as InkFrame); }).catch(() => undefined);
        }
        if (event === PRESENCE_EVENT) void open(payload).then(data => { if (!closed) receivePresence(data); }).catch(() => undefined);
      }, isConnected => {
        if (closed) return;
        liveReady = isConnected;
        setLive(isConnected);
        if (isConnected) announce.current();
        // Without the channel nothing is known about the others any more.
        else if (table.clear()) showPeers();
      });
      if (canWrite) void sealLiveFrame(key, docOwner, docId, presenceFrame(true)).then(d => { farewell = d; }).catch(() => undefined);
    });
    const heartbeat = window.setInterval(sendPresence, PRESENCE_HEARTBEAT_MS);
    const pruner = window.setInterval(() => { if (table.prune(Date.now())) showPeers(); }, PRESENCE_PRUNE_MS);
    window.addEventListener('pagehide', sayGoodbye);

    const wake = () => { if (!closed && document.visibilityState === 'visible') void current.sync(); };
    const signal = client.watch('doc_versions', 'doc_id', docId, () => wake(),
      isConnected => { if (!closed) { connected = isConnected; if (connected) wake(); } });
    const timer = window.setInterval(() => {
      if (!connected) wake();
      // A device that stopped mid-stroke must not leave its unfinished line on screen.
      setRemoteDrafts(drafts => {
        const kept = Object.fromEntries(Object.entries(drafts).filter(([, stroke]) => Date.now() - stroke.at < DRAFT_TTL_MS));
        return Object.keys(kept).length === Object.keys(drafts).length ? drafts : kept;
      });
    }, POLL_MS);
    window.addEventListener('focus', wake);
    window.addEventListener('online', wake);
    window.addEventListener('resize', fit);
    fit();

    return () => {
      sayGoodbye();
      closed = true;
      liveReady = false;
      sendInk.current = () => undefined;
      announce.current = () => undefined;
      if (outTimer !== undefined) clearTimeout(outTimer);
      if (presenceTimer !== undefined) clearTimeout(presenceTimer);
      clearInterval(heartbeat);
      clearInterval(pruner);
      window.removeEventListener('pagehide', sayGoodbye);
      liveChannel?.close();
      clearInterval(timer);
      window.removeEventListener('focus', wake);
      window.removeEventListener('online', wake);
      window.removeEventListener('resize', fit);
      // Last typed characters go out before the session is dropped.
      void current.sync().finally(() => current.dispose());
      session.current = null;
      signal.close();
    };
  }, [client, accountKey, ownerId, docId, shareKeys]);

  useEffect(() => {
    scale.current = zoom / 100;
    fit();
  }, [zoom]);

  useEffect(() => {
    const leave = (event: KeyboardEvent) => { if (event.key === 'Escape') setTool('type'); };
    window.addEventListener('keydown', leave);
    return () => window.removeEventListener('keydown', leave);
  }, []);

  function typed() {
    const area = field.current;
    const current = session.current;
    if (!area || !current || current.getState().status !== 'ready') return;
    const previous = current.text.toString();
    if (readOnly) { area.value = previous; return; }
    if (area.value.length - previous.length > MAX_PASTE_CHARS) {
      area.value = previous;
      setNotice('한 번에 붙여넣기에는 너무 깁니다. 나눠서 붙여넣어 주세요.');
      return;
    }
    setNotice('');
    applyTextChange(current.text, area.value);
    rememberCaret();
    fit();
  }

  function position(event: ReactPointerEvent): [number, number] {
    const area = surface.current!;
    return toDocumentPoint(event.clientX, event.clientY, area.getBoundingClientRect(), area.scrollLeft, area.scrollTop, scale.current);
  }

  function erase(event: ReactPointerEvent) {
    const target = document.elementFromPoint(event.clientX, event.clientY);
    const id = target instanceof SVGElement ? target.getAttribute('data-stroke') : null;
    const current = session.current;
    if (!id || !current) return;
    const index = current.strokes.toArray().findIndex(stroke => stroke.id === id);
    if (index >= 0) current.strokes.delete(index, 1);
  }

  function down(event: ReactPointerEvent<HTMLDivElement>) {
    if (tool === 'type' || !inkVisible || viewOnly || state.status !== 'ready') return;
    if (event.pointerType === 'pen') pencilSeen.current = true;
    // Once a pencil has been used, a resting palm or finger must not draw.
    else if (event.pointerType === 'touch' && pencilSeen.current) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    if (tool === 'erase') { drawing.current = { pointer: event.pointerId, stroke: { id: '', color, width: 0, points: [] }, pressure: 0, samples: 0, sent: 0 }; erase(event); return; }
    const stroke: Stroke = { id: crypto.randomUUID(), color, width: 2.5, points: position(event) };
    drawing.current = { pointer: event.pointerId, stroke, pressure: event.pressure || 0.5, samples: 1, sent: 0 };
    setDraft({ ...stroke });
  }

  function move(event: ReactPointerEvent<HTMLDivElement>) {
    const active = drawing.current;
    if (!active || active.pointer !== event.pointerId) return;
    event.preventDefault();
    if (tool === 'erase') { erase(event); return; }
    // Coalesced events carry the positions the browser merged into this frame.
    const samples = event.nativeEvent.getCoalescedEvents?.() ?? [];
    for (const sample of samples.length ? samples : [event.nativeEvent]) {
      if (active.stroke.points.length >= MAX_POINTS * 2) break;
      const [x, y] = position(sample as unknown as ReactPointerEvent);
      const points = active.stroke.points;
      if (Math.hypot(x - points[points.length - 2], y - points[points.length - 1]) < 1.2) continue;
      points.push(x, y);
      active.pressure += sample.pressure || 0.5;
      active.samples++;
    }
    setDraft({ ...active.stroke, points: [...active.stroke.points] });
    // Other devices watch the line grow; only the points added since the last frame are sent.
    active.timer ??= window.setTimeout(() => {
      active.timer = undefined;
      if (drawing.current !== active) return;
      const { id, color: ink, width, points } = active.stroke;
      sendInk.current({ id, color: ink, width, from: active.sent, points: points.slice(active.sent) });
      active.sent = points.length;
    }, LIVE_MS);
  }

  function up(event: ReactPointerEvent<HTMLDivElement>) {
    const active = drawing.current;
    if (!active || active.pointer !== event.pointerId) return;
    drawing.current = null;
    if (active.timer !== undefined) clearTimeout(active.timer);
    setDraft(null);
    if (tool === 'erase' || !session.current) return;
    // Apple Pencil pressure sets the line weight; mouse and finger report a constant.
    const pressure = active.pressure / active.samples;
    session.current.strokes.push([{ ...active.stroke, width: Math.round((1.2 + pressure * 3.6) * 10) / 10 }]);
    sendInk.current({ id: active.stroke.id, color: active.stroke.color, width: active.stroke.width, from: 0, points: [], done: true });
  }

  const drawingMode = tool !== 'type' && inkVisible && !viewOnly;
  const penLocked = !inkVisible || viewOnly;
  const factor = zoom / 100;
  const placedMarks = peers.marks.filter(mark => mark.placed);
  return <section className="doc-editor">
    <div className="doc-toolbar">
      <button type="button" className="inbox-refresh" onClick={onClose}>목록으로</button>
      <strong className="doc-title">{state.title}</strong>
      <span className="hint" role="status" data-live={live}>{state.status === 'loading' ? '불러오는 중…' : state.saving ? '저장 중…' : '저장됨'}{state.status === 'ready' && (live ? ' · 실시간' : ' · 실시간 연결 중')}</span>
      {peers.marks.length > 0 && <span className="doc-peers" data-peers={peers.marks.length} aria-label="함께 보고 있는 기기">
        {peers.marks.map(mark => <span key={mark.session} className="doc-peer" data-peer={mark.session}>
          <span className="doc-peer-dot" style={{ background: mark.color }} />{mark.label}</span>)}
      </span>}
    </div>
    <div className="doc-toolbar" role="toolbar" aria-label="편집 도구">
      <button type="button" className="inbox-refresh" aria-pressed={tool === 'type' || viewOnly} onClick={() => setTool('type')}>글</button>
      <button type="button" className="inbox-refresh" aria-pressed={tool === 'pen' && !viewOnly} disabled={penLocked} onClick={() => setTool('pen')}>펜</button>
      <button type="button" className="inbox-refresh" aria-pressed={tool === 'erase' && !viewOnly} disabled={penLocked} onClick={() => setTool('erase')}>지우개</button>
      {COLORS.map(([value, name]) => <button key={value} type="button" className="doc-color" aria-label={`펜 색 ${name}`} aria-pressed={color === value}
        disabled={penLocked} style={{ background: value }} onClick={() => { setColor(value); setTool('pen'); }} />)}
      <button type="button" className="inbox-refresh" aria-pressed={!inkVisible}
        onClick={() => { setInkVisible(!inkVisible); setTool('type'); }}>{inkVisible ? '펜 숨기기' : '펜 보이기'}</button>
    </div>
    <div className="doc-toolbar" role="toolbar" aria-label="보기 설정">
      <button type="button" className="inbox-refresh" aria-pressed={viewOnly} disabled={readOnly}
        onClick={() => { setViewOnly(!viewChosen); setTool('type'); }}>보기 전용</button>
      {readOnly && <span className="hint">보기 권한으로 공유받은 문서입니다.</span>}
      <button type="button" className="inbox-refresh" disabled={zoom === ZOOM_STEPS[0]} onClick={() => setZoom(stepZoom(zoom, -1))}>축소</button>
      <span className="doc-zoom" aria-label="확대 비율">{zoom}%</span>
      <button type="button" className="inbox-refresh" disabled={zoom === ZOOM_STEPS[ZOOM_STEPS.length - 1]} onClick={() => setZoom(stepZoom(zoom, 1))}>확대</button>
    </div>
    {notice && <p className="error" role="alert">{notice}</p>}
    {state.error != null && <p className="error" role="alert">{describe(state.error)}</p>}
    <div ref={surface} className="doc-surface" data-drawing={drawingMode} data-view-only={viewOnly} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
      {/* The sizer gives the scroll area the scaled extent; the page inside is laid out unscaled and enlarged as a whole, so text and ink stay together. */}
      <div className="doc-sizer" style={{ width: size.width * factor, height: size.height * factor }}>
      <div className="doc-page" style={{ width: size.width || undefined, transform: factor === 1 ? undefined : `scale(${factor})` }}>
      <textarea ref={field} className="doc-text" aria-label="문서 내용" spellCheck={false} disabled={state.status !== 'ready'} readOnly={drawingMode || viewOnly}
        placeholder="여기에 글을 쓰세요. 펜을 누르면 그 위에 필기할 수 있습니다." onInput={typed}
        onSelect={rememberCaret} onKeyUp={rememberCaret} onClick={rememberCaret} onFocus={rememberCaret} onBlur={() => announce.current()}
        onCompositionStart={() => session.current?.hold(true)}
        onCompositionEnd={() => { typed(); session.current?.hold(false); }} />
      {placedMarks.length > 0 && <div className="doc-presence" aria-hidden="true">
        {overlayPieces(peers.text.length, placedMarks).map(piece => <span key={piece.from}>
          {piece.carets.map(mark => <span key={mark.session} className="doc-caret" data-peer-caret={mark.session} style={{ color: mark.color }}>
            <span className="doc-caret-tag" style={{ background: mark.color }}>{mark.label}</span></span>)}
          <span style={piece.highlight ? { background: `${piece.highlight}33` } : undefined}>{peers.text.slice(piece.from, piece.to)}</span>
        </span>)}
      </div>}
      {inkVisible && <svg className="doc-ink" width={size.width} height={size.height} data-strokes={strokes.length} aria-label="펜 필기">
        {strokes.map(stroke => <path key={stroke.id} data-stroke={stroke.id} d={pathOf(stroke.points)} stroke={stroke.color} strokeWidth={stroke.width} />)}
        {Object.values(remoteDrafts).map(stroke => <path key={stroke.id} data-live d={pathOf(stroke.points)} stroke={stroke.color} strokeWidth={stroke.width} />)}
        {draft && <path d={pathOf(draft.points)} stroke={draft.color} strokeWidth={draft.width} />}
      </svg>}
      </div>
      </div>
    </div>
  </section>;
}
