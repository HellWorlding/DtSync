import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { deleteItem, describeError, getText, listItems, sendText, type InboxItem } from '../../../../packages/shared/src/inbox/text';
import './inbox.css';

const MAX_TEXT_BYTES = 128 * 1024;

export function Inbox({ client, sourceLabel }: { client: SupabaseClient; sourceLabel: string | null }) {
  const [body, setBody] = useState('');
  const [items, setItems] = useState<InboxItem[]>([]);
  const [sending, setSending] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [notice, setNotice] = useState('');
  const [fallback, setFallback] = useState<{ id: string; body: string } | null>(null);
  const request = useRef<{ id: string; body: string; sourceLabel: string | null } | null>(null);
  const inFlight = useRef(false);
  const loadSequence = useRef(0);
  const mounted = useRef(true);

  const refresh = useCallback(async () => {
    const sequence = ++loadSequence.current;
    setLoading(true);
    try {
      const page = await listItems(client);
      if (mounted.current && sequence === loadSequence.current) {
        setItems(page.items);
        setLoadError('');
      }
    } catch (reason) {
      if (mounted.current && sequence === loadSequence.current) setLoadError(describeError(reason));
    } finally {
      if (mounted.current && sequence === loadSequence.current) setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => { mounted.current = false; loadSequence.current++; };
  }, [refresh]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current) return;
    if (!body.trim()) { setError('내용을 입력해 주세요.'); return; }
    if (new TextEncoder().encode(body).length > MAX_TEXT_BYTES) {
      setError('텍스트는 128 KiB까지 보낼 수 있습니다.');
      return;
    }
    if (!request.current || request.current.body !== body) {
      request.current = { id: crypto.randomUUID(), body, sourceLabel };
    }
    const current = request.current;
    inFlight.current = true;
    setSending(true);
    setError('');
    setNotice('');
    try {
      await sendText(client, current.id, current.body, current.sourceLabel);
      if (!mounted.current) return;
      setBody('');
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
    try {
      const { body } = await getText(client, id);
      if (!mounted.current) return;
      // 파일 항목은 본문이 없다. 파일 받기는 PR-07에서 붙인다.
      if (body === null) throw new Error('NOT_FOUND');
      try {
        await navigator.clipboard.writeText(body);
        if (mounted.current) setNotice('복사했습니다.');
      } catch {
        if (mounted.current) setFallback({ id, body });
      }
    } catch (reason) {
      if (mounted.current) setError(describeError(reason));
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

  return <section className="inbox">
    <div className="inbox-heading">
      <div><p className="eyebrow">내 인박스</p><h2>어디서든 이어서</h2></div>
      <button className="inbox-refresh" type="button" onClick={() => void refresh()} disabled={loading}>새로고침</button>
    </div>
    <form className="inbox-composer" onSubmit={submit}>
      <label htmlFor="inbox-text">텍스트 보내기</label>
      <textarea id="inbox-text" value={body} disabled={sending} placeholder="텍스트나 코드를 붙여넣으세요."
        onChange={event => { request.current = null; setBody(event.target.value); setNotice(''); }} />
      <button type="submit" disabled={sending}>{sending ? '보내는 중…' : '보내기'}</button>
    </form>
    {error && <p className="error" role="alert">{error}</p>}
    {loadError && <p className="error" role="alert">{loadError}</p>}
    {notice && <p className="success" role="status">{notice}</p>}
    <h3>최근 항목</h3>
    {loading && <p className="hint" role="status">불러오는 중…</p>}
    {!loading && items.length === 0 && <p className="hint">아직 보낸 항목이 없습니다.</p>}
    <ul className="inbox-list">
      {items.map(item => <li key={item.id}>
        <div className="item-meta"><span>{item.source_label || '기기'}</span><time dateTime={item.ready_at}>{new Date(item.ready_at).toLocaleString()}</time></div>
        <strong>{item.title}</strong>
        {item.preview && <p className="item-preview">{item.preview}</p>}
        {item.kind === 'text' && <div className="item-actions">
          <button type="button" onClick={() => void copy(item.id)}>복사</button>
          <button type="button" onClick={() => void remove(item.id)}>삭제</button>
        </div>}
        {fallback?.id === item.id && <div>
          <label htmlFor={`copy-${item.id}`}>직접 선택해서 복사해 주세요</label>
          <textarea id={`copy-${item.id}`} readOnly value={fallback.body} onFocus={event => event.target.select()} />
        </div>}
      </li>)}
    </ul>
  </section>;
}
