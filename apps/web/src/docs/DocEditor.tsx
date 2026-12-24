import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import * as Y from 'yjs';
import { appendDocUpdate, compactDoc, fetchDocUpdates, openDoc } from '../../../../packages/shared/src/inbox/docs';
import { applyTextChange, createDocSession, shiftIndex, type DocSession, type DocSessionState, type Stroke } from './docSession';

const POLL_MS = 5_000;
const MAX_POINTS = 4_000;
const MAX_PASTE_CHARS = 60_000;
const COLORS = [['#1d2420', '검정'], ['#c0392b', '빨강'], ['#1f6fb2', '파랑']] as const;
let subscriptions = 0;

type Tool = 'type' | 'pen' | 'erase';

function describe(error: unknown): string {
  const message = typeof error === 'object' && error !== null && 'message' in error ? String(error.message) : '';
  if (message.includes('DECRYPT_FAILED')) return '이 기기의 키로 열 수 없는 문서입니다.';
  if (message.includes('NOT_FOUND')) return '문서를 찾을 수 없습니다. 다른 기기에서 지웠을 수 있습니다.';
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
export function DocEditor({ client, accountKey, ownerId, docId, onClose }: {
  client: SupabaseClient; accountKey: CryptoKey; ownerId: string; docId: string; onClose: () => void;
}) {
  const [state, setState] = useState<DocSessionState>({ status: 'loading', title: '', saving: false, error: null });
  const [strokes, setStrokes] = useState<Stroke[]>([]);
  const [tool, setTool] = useState<Tool>('type');
  const [color, setColor] = useState<string>(COLORS[0][0]);
  const [inkVisible, setInkVisible] = useState(true);
  const [draft, setDraft] = useState<Stroke | null>(null);
  const [notice, setNotice] = useState('');
  const [size, setSize] = useState({ width: 0, height: 0 });
  const session = useRef<DocSession | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const drawing = useRef<{ pointer: number; stroke: Stroke; pressure: number; samples: number } | null>(null);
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
  }

  function fit() {
    const area = field.current;
    if (!area) return;
    // The field grows with its text so the pen layer can cover all of it.
    area.style.height = 'auto';
    area.style.width = 'auto';
    const width = Math.max(area.scrollWidth, surface.current?.clientWidth ?? 0);
    const height = Math.max(area.scrollHeight, 480);
    area.style.width = `${width}px`;
    area.style.height = `${height}px`;
    setSize(current => current.width === width && current.height === height ? current : { width, height });
  }

  useEffect(() => {
    let key: CryptoKey | null = null;
    const current = createDocSession({
      open: async () => { const opened = await openDoc(client, accountKey, ownerId, docId); key = opened.key; return opened; },
      fetch: after => fetchDocUpdates(client, key!, ownerId, docId, after),
      append: update => appendDocUpdate(client, key!, ownerId, docId, update),
      compact: (upto, snapshot) => compactDoc(client, key!, ownerId, docId, upto, snapshot),
    }, setState);
    session.current = current;
    let closed = false;
    let connected = false;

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
    const showStrokes = () => setStrokes(current.strokes.toArray());
    current.text.observe(showText);
    current.strokes.observe(showStrokes);
    void current.ready().then(() => { if (!closed) { showText(); showStrokes(); } });

    const wake = () => { if (!closed && document.visibilityState === 'visible') void current.sync(); };
    const channel = client.channel(`doc-versions:${docId}:${++subscriptions}`)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'doc_versions', filter: `doc_id=eq.${docId}` }, wake)
      .subscribe(status => { if (!closed) { connected = status === 'SUBSCRIBED'; if (connected) wake(); } });
    const timer = window.setInterval(() => { if (!connected) wake(); }, POLL_MS);
    window.addEventListener('focus', wake);
    window.addEventListener('online', wake);
    window.addEventListener('resize', fit);
    fit();

    return () => {
      closed = true;
      clearInterval(timer);
      window.removeEventListener('focus', wake);
      window.removeEventListener('online', wake);
      window.removeEventListener('resize', fit);
      // Last typed characters go out before the session is dropped.
      void current.sync().finally(() => current.dispose());
      session.current = null;
      void client.removeChannel(channel);
    };
  }, [client, accountKey, ownerId, docId]);

  function typed() {
    const area = field.current;
    const current = session.current;
    if (!area || !current || current.getState().status !== 'ready') return;
    const previous = current.text.toString();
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
    const box = surface.current!.getBoundingClientRect();
    return [Math.round((event.clientX - box.left + surface.current!.scrollLeft) * 10) / 10,
      Math.round((event.clientY - box.top + surface.current!.scrollTop) * 10) / 10];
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
    if (tool === 'type' || !inkVisible || state.status !== 'ready') return;
    if (event.pointerType === 'pen') pencilSeen.current = true;
    // Once a pencil has been used, a resting palm or finger must not draw.
    else if (event.pointerType === 'touch' && pencilSeen.current) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    if (tool === 'erase') { drawing.current = { pointer: event.pointerId, stroke: { id: '', color, width: 0, points: [] }, pressure: 0, samples: 0 }; erase(event); return; }
    const stroke: Stroke = { id: crypto.randomUUID(), color, width: 2.5, points: position(event) };
    drawing.current = { pointer: event.pointerId, stroke, pressure: event.pressure || 0.5, samples: 1 };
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
  }

  function up(event: ReactPointerEvent<HTMLDivElement>) {
    const active = drawing.current;
    if (!active || active.pointer !== event.pointerId) return;
    drawing.current = null;
    setDraft(null);
    if (tool === 'erase' || !session.current) return;
    // Apple Pencil pressure sets the line weight; mouse and finger report a constant.
    const pressure = active.pressure / active.samples;
    session.current.strokes.push([{ ...active.stroke, width: Math.round((1.2 + pressure * 3.6) * 10) / 10 }]);
  }

  const drawingMode = tool !== 'type' && inkVisible;
  return <section className="doc-editor">
    <div className="doc-toolbar">
      <button type="button" className="inbox-refresh" onClick={onClose}>목록으로</button>
      <strong className="doc-title">{state.title}</strong>
      <span className="hint" role="status">{state.status === 'loading' ? '불러오는 중…' : state.saving ? '저장 중…' : '저장됨'}</span>
    </div>
    <div className="doc-toolbar" role="toolbar" aria-label="편집 도구">
      <button type="button" className="inbox-refresh" aria-pressed={tool === 'type'} onClick={() => setTool('type')}>글</button>
      <button type="button" className="inbox-refresh" aria-pressed={tool === 'pen'} disabled={!inkVisible} onClick={() => setTool('pen')}>펜</button>
      <button type="button" className="inbox-refresh" aria-pressed={tool === 'erase'} disabled={!inkVisible} onClick={() => setTool('erase')}>지우개</button>
      {COLORS.map(([value, name]) => <button key={value} type="button" className="doc-color" aria-label={`펜 색 ${name}`} aria-pressed={color === value}
        disabled={!inkVisible} style={{ background: value }} onClick={() => { setColor(value); setTool('pen'); }} />)}
      <button type="button" className="inbox-refresh" aria-pressed={!inkVisible}
        onClick={() => { setInkVisible(!inkVisible); setTool('type'); }}>{inkVisible ? '펜 숨기기' : '펜 보이기'}</button>
    </div>
    {notice && <p className="error" role="alert">{notice}</p>}
    {state.error != null && <p className="error" role="alert">{describe(state.error)}</p>}
    <div ref={surface} className="doc-surface" data-drawing={drawingMode} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
      <textarea ref={field} className="doc-text" aria-label="문서 내용" spellCheck={false} disabled={state.status !== 'ready'} readOnly={drawingMode}
        placeholder="여기에 글을 쓰세요. 펜을 누르면 그 위에 필기할 수 있습니다." onInput={typed}
        onSelect={rememberCaret} onKeyUp={rememberCaret} onClick={rememberCaret} onFocus={rememberCaret}
        onCompositionStart={() => session.current?.hold(true)}
        onCompositionEnd={() => { typed(); session.current?.hold(false); }} />
      {inkVisible && <svg className="doc-ink" width={size.width} height={size.height} data-strokes={strokes.length} aria-label="펜 필기">
        {strokes.map(stroke => <path key={stroke.id} data-stroke={stroke.id} d={pathOf(stroke.points)} stroke={stroke.color} strokeWidth={stroke.width} />)}
        {draft && <path d={pathOf(draft.points)} stroke={draft.color} strokeWidth={draft.width} />}
      </svg>}
    </div>
  </section>;
}
