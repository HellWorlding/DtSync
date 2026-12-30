import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { Backend } from '../../../../packages/shared/src/inbox/backend';
import { deleteItem, describeError, getText, sealTextItem, sendText, type ItemLifetime, type SealedText } from '../../../../packages/shared/src/inbox/text';
import { describeFileError, downloadFile } from '../../../../packages/shared/src/inbox/files';
import { prepareDocFromText, saveDocFromText, type SeededDoc } from '../docs/fromText';
import { FileComposer } from '../files/FileComposer';
import { useInbox } from './useInbox';
import './inbox.css';

const MAX_TEXT_BYTES = 128 * 1024;
const SEARCH_DELAY_MS = 250;
const LIFETIME_OPTIONS: Array<[ItemLifetime, string]> = [[null, '안 함'], [600, '10분 뒤'], [3600, '1시간 뒤'], [86400, '하루 뒤']];

function describeExpiry(expiresAt: string): string {
  const when = new Date(expiresAt);
  const sameDay = when.toDateString() === new Date().toDateString();
  const time = when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return `${sameDay ? time : `${when.toLocaleDateString()} ${time}`}에 자동 삭제`;
}

export function Inbox({ client, cryptoKey, sourceLabel, ownerId, onOpenDoc }: { client: Backend; cryptoKey: CryptoKey; sourceLabel: string | null; ownerId: string; onOpenDoc?: (docId: string) => void }) {
  const [body, setBody] = useState('');
  const [title, setTitle] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [notice, setNotice] = useState('');
  const [fallback, setFallback] = useState<{ id: string; body: string } | null>(null);
  const [lifetime, setLifetime] = useState<ItemLifetime>(null);
  const [now, setNow] = useState(() => Date.now());
  const request = useRef<{ id: string; body: string; title: string; lifetime: ItemLifetime; sealed: SealedText | null } | null>(null);
  const inFlight = useRef(false);
  const seeded = useRef(new Map<string, SeededDoc>());
  const [converting, setConverting] = useState<string | null>(null);
  const mounted = useRef(true);
  const pdfWindows = useRef(new Map<Window, { url?: string; timer?: number }>());

  const { state, live, refresh, loadMore, setQuery } = useInbox(client, ownerId, cryptoKey);
  // An item past its lifetime leaves the screen at once, even before the server erases it.
  const items = (state?.items ?? []).filter(item => !item.expires_at || Date.parse(item.expires_at) > now);
  const expiring = items.some(item => item.expires_at);
  const loading = state?.loading ?? true;
  const query = state?.query ?? '';
  const loadError = state?.error ? describeError(state.error) : '';

  useEffect(() => {
    const timer = window.setTimeout(() => void setQuery(search.trim()), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [search, setQuery]);

  useEffect(() => {
    if (!expiring) return;
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, [expiring]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      for (const [window, state] of pdfWindows.current) {
        if (state.timer !== undefined) clearInterval(state.timer);
        if (state.url) URL.revokeObjectURL(state.url);
        window.close();
      }
      pdfWindows.current.clear();
    };
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current) return;
    if (!body.trim()) { setError('내용을 입력해 주세요.'); return; }
    if (new TextEncoder().encode(body).length > MAX_TEXT_BYTES) {
      setError('텍스트는 128 KiB까지 보낼 수 있습니다.');
      return;
    }
    // The lifetime is fixed when the request is created; a retry sends the same one.
    if (!request.current || request.current.body !== body || request.current.title !== title || request.current.lifetime !== lifetime) {
      request.current = { id: crypto.randomUUID(), body, title, lifetime, sealed: null };
    }
    const current = request.current;
    inFlight.current = true;
    setSending(true);
    setError('');
    setNotice('');
    try {
      // A retry must send the same envelopes, so they are sealed once per request.
      current.sealed ??= await sealTextItem(cryptoKey, ownerId, current.id, current.body, sourceLabel, current.title);
      await sendText(client, current.id, current.sealed, ownerId, current.lifetime);
      if (!mounted.current) return;
      setBody('');
      setTitle('');
      request.current = null;
      setNotice('저장했습니다.');
      await refresh();
    } catch (reason) {
      if (mounted.current) setError(describeError(reason));
    } finally {
      inFlight.current = false;
      if (mounted.current) setSending(false);
    }
  }

  async function copy(id: string) {
    setError('');
    setFallback(null);
    const loaded = getText(client, cryptoKey, ownerId, id);
    loaded.catch(() => undefined);
    let copied = false;
    // Safari only accepts a clipboard write begun during the click itself, so the
    // write starts now and receives the text when the authenticated read completes.
    if (typeof ClipboardItem !== 'undefined' && typeof navigator.clipboard?.write === 'function') {
      try {
        await navigator.clipboard.write([new ClipboardItem({
          'text/plain': loaded.then(text => new Blob([text], { type: 'text/plain' })),
        })]);
        copied = true;
      } catch {
        // Unsupported or denied; the direct write below is tried next.
      }
    }
    try {
      const text = await loaded;
      if (!copied) {
        try {
          await navigator.clipboard.writeText(text);
          copied = true;
        } catch {
          // Shown as selectable text instead.
        }
      }
      if (!mounted.current) return;
      if (copied) setNotice('복사했습니다.');
      else setFallback({ id, body: text });
    } catch (reason) {
      if (mounted.current) setError(describeError(reason));
    }
  }

  // The item stays as it is; its text becomes the starting point of a document
  // that every device can edit at the same time.
  async function editAsDoc(id: string, title: string) {
    if (converting) return;
    setError('');
    setConverting(id);
    try {
      let ready = seeded.current.get(id);
      if (!ready) {
        ready = await prepareDocFromText(cryptoKey, ownerId, title, await getText(client, cryptoKey, ownerId, id));
        seeded.current.set(id, ready);
      }
      const docId = await saveDocFromText(client, ownerId, ready);
      seeded.current.delete(id);
      if (mounted.current) onOpenDoc?.(docId);
    } catch (reason) {
      if (mounted.current) setError(describeError(reason));
    } finally {
      if (mounted.current) setConverting(null);
    }
  }

  async function remove(id: string) {
    setError('');
    try {
      await deleteItem(client, id);
      if (!mounted.current) return;
      setFallback(null);
      setNotice('삭제했습니다.');
      await refresh();
    } catch (reason) {
      if (mounted.current) setError(describeError(reason));
    }
  }

  async function download(id: string) {
    setError('');
    try {
      const { blob, filename } = await downloadFile(client, cryptoKey, id);
      if (!mounted.current) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      link.click();
      // Slow devices may still be reading the blob when the click returns.
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (reason) {
      if (mounted.current) setError(describeFileError(reason));
    }
  }

  async function printPdf(id: string) {
    setError('');
    if (navigator.pdfViewerEnabled !== true) {
      setError('이 브라우저는 PDF를 바로 열 수 없습니다. PDF 미리보기가 켜진 브라우저를 사용해 주세요.');
      return;
    }
    // Open during the click, before the authenticated fetch, so popup blockers can allow it.
    const viewer = window.open('', '_blank');
    if (!viewer) {
      setError('인쇄 창이 차단되었습니다. 팝업을 허용하고 다시 시도해 주세요.');
      return;
    }
    const state: { url?: string; timer?: number } = {};
    pdfWindows.current.set(viewer, state);
    try {
      viewer.opener = null;
      viewer.document.title = 'PDF 준비 중';
      viewer.document.body.textContent = 'PDF를 불러오는 중입니다.';
      const { blob } = await downloadFile(client, cryptoKey, id);
      if (!mounted.current || viewer.closed || !pdfWindows.current.has(viewer)) {
        pdfWindows.current.delete(viewer);
        return;
      }
      state.url = URL.createObjectURL(new Blob([blob], { type: 'application/pdf' }));
      viewer.location.href = state.url;
      setNotice('새 창의 인쇄 버튼을 눌러 주세요.');
      state.timer = window.setInterval(() => {
        if (!viewer.closed) return;
        if (state.timer !== undefined) clearInterval(state.timer);
        if (state.url) URL.revokeObjectURL(state.url);
        pdfWindows.current.delete(viewer);
      }, 1000);
    } catch (reason) {
      viewer.close();
      if (state.url) URL.revokeObjectURL(state.url);
      pdfWindows.current.delete(viewer);
      if (mounted.current) setError(describeFileError(reason));
    }
  }

  return <section className="inbox">
    <div className="inbox-heading">
      <div><p className="eyebrow">내 인박스</p><h2>어디서든 이어서</h2></div>
      <button className="inbox-refresh" type="button" onClick={() => void refresh()} disabled={loading}>새로고침</button>
    </div>
    <div className="inbox-expiry">
      <label htmlFor="inbox-expiry">자동 삭제</label>
      <select id="inbox-expiry" value={lifetime ?? ''} disabled={sending}
        onChange={event => setLifetime(event.target.value ? Number(event.target.value) as ItemLifetime : null)}>
        {LIFETIME_OPTIONS.map(([value, name]) => <option key={name} value={value ?? ''}>{name}</option>)}
      </select>
      <p className="hint">비밀번호나 환경 설정처럼 오래 두면 안 되는 내용에 씁니다. 다음에 보내는 글이나 파일 하나에 적용됩니다.</p>
    </div>
    <FileComposer client={client} cryptoKey={cryptoKey} sourceLabel={sourceLabel} ownerId={ownerId} lifetime={lifetime} onSaved={refresh}><form className="inbox-composer" onSubmit={submit}>
      <label htmlFor="inbox-title">제목 (선택)</label>
      <input id="inbox-title" type="text" value={title} disabled={sending} maxLength={80} autoComplete="off" placeholder="비워 두면 첫 줄이 제목이 됩니다."
        onChange={event => { request.current = null; setTitle(event.target.value); setNotice(''); }} />
      <label htmlFor="inbox-text">텍스트 보내기</label>
      <textarea id="inbox-text" value={body} disabled={sending} placeholder="텍스트나 코드를 붙여넣으세요."
        onChange={event => { request.current = null; setBody(event.target.value); setNotice(''); }} />
      <button type="submit" disabled={sending}>{sending ? '보내는 중…' : '보내기'}</button>
    </form></FileComposer>
    {error && <p className="error" role="alert">{error}</p>}
    {loadError && <p className="error" role="alert">{loadError}</p>}
    {notice && <p className="success" role="status">{notice}</p>}
    <h3>최근 항목</h3>
    <div className="inbox-search">
      <label htmlFor="inbox-search">항목 검색</label>
      <input id="inbox-search" type="search" value={search} maxLength={200} placeholder="제목, 파일명, 본문"
        onChange={event => setSearch(event.target.value)} />
    </div>
    {live === 'offline' && <p className="hint">실시간 연결이 끊겨 15초마다 목록을 확인합니다.</p>}
    {loading && items.length === 0 && <p className="hint" role="status">불러오는 중…</p>}
    {!loading && items.length === 0 && <p className="hint">{query ? '검색 결과가 없습니다.' : '아직 보낸 항목이 없습니다.'}</p>}
    <ul className="inbox-list">
      {items.map(item => <li key={item.id}>
        <div className="item-meta"><span>{item.source_label || '기기'}</span><time dateTime={item.ready_at}>{new Date(item.ready_at).toLocaleString()}</time></div>
        <strong>{item.unreadable ? '이 기기의 키로 열 수 없는 항목' : item.title}</strong>
        {item.preview && <p className="item-preview">{item.preview}</p>}
        {item.unreadable && <div className="item-actions">
          <button type="button" onClick={() => void remove(item.id)}>삭제</button>
        </div>}
        {!item.unreadable && item.kind === 'text' && <div className="item-actions">
          <button type="button" onClick={() => void copy(item.id)}>복사</button>
          {onOpenDoc && <button type="button" disabled={converting !== null} onClick={() => void editAsDoc(item.id, item.title)}>{converting === item.id ? '문서 만드는 중…' : '문서로 편집'}</button>}
          <button type="button" onClick={() => void remove(item.id)}>삭제</button>
        </div>}
        {!item.unreadable && item.kind === 'file' && <div className="item-actions">
          <button type="button" onClick={() => void download(item.id)}>다운로드</button>
          {/\.pdf$/i.test(item.title ?? '') && <button type="button" onClick={() => void printPdf(item.id)}>PDF 인쇄</button>}
          <button type="button" onClick={() => void remove(item.id)}>삭제</button>
        </div>}
        {item.kind === 'file' && item.size != null && <p className="hint">{item.size.toLocaleString()} bytes</p>}
        {item.expires_at && <p className="hint item-expiry">{describeExpiry(item.expires_at)}</p>}
        {item.risky && <p className="hint">열면 프로그램이나 스크립트가 실행될 수 있는 형식입니다. 직접 보낸 파일이 맞는지 확인한 뒤 여세요.</p>}
        {fallback?.id === item.id && <div>
          <label htmlFor={`copy-${item.id}`}>직접 선택해서 복사해 주세요</label>
          <textarea id={`copy-${item.id}`} readOnly value={fallback.body} onFocus={event => event.target.select()} />
        </div>}
      </li>)}
    </ul>
    {state?.nextCursor && <button className="inbox-refresh" type="button" disabled={state.loadingMore || state.loading}
      onClick={() => void loadMore()}>{state.loadingMore ? '불러오는 중…' : '이전 항목 더 보기'}</button>}
  </section>;
}
