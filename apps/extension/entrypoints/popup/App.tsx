import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Session, SupabaseClient } from '@supabase/supabase-js';
import { describeError, getText, listItems, sendText, type InboxItem } from '../../../../packages/shared/src/inbox/text';
import { restoreSession, signOutExtension, type StorageArea } from '../../src/auth';
import { ActiveReminders } from '../../src/reminders/ActiveReminders';
import { DEFAULT_TARGET_NAME, describeRegisterError, MAX_TARGET_NAME, readRegistration, RegisterError, registerTarget,
  type ReminderRegistration, verifyRegistration } from '../../src/reminders/register';

export const RECENT_LIMIT = 10;
const MAX_TEXT_BYTES = 131072;
import { SOURCE_LABEL } from '../../src/selection';
export { SOURCE_LABEL };

export interface PopupProps {
  client: SupabaseClient;
  /**
   * 연결 탭을 연다. 웹 확인 창으로 포커스가 넘어가면 팝업이 닫히므로,
   * 로그인 흐름은 팝업이 아니라 닫히지 않는 확장 탭(connect.html)에서 끝낸다.
   */
  openConnect(): void;
  clipboard: Pick<Clipboard, 'writeText'>;
  webUrl: string;
  /** 마지막 우클릭 결과·단축키 안내처럼 열 때 한 번 보여 줄 문구. */
  loadNotices?(): Promise<string[]>;
  /** 알람 기능을 켠 빌드에서만 넘긴다. 이 설치의 알람 등록 기록을 둔다(chrome.storage.local). */
  reminderArea?: StorageArea;
  /** 알람 동작 뒤 백그라운드에 화면 정리를 요청한다. */
  requestReminderSync?(): Promise<unknown>;
}

export function Popup({ client, openConnect, clipboard, webUrl, loadNotices, reminderArea, requestReminderSync }: PopupProps) {
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notices, setNotices] = useState<string[]>([]);

  useEffect(() => {
    let active = true;
    loadNotices?.().then(next => { if (active) setNotices(next); }, () => undefined);
    return () => { active = false; };
  }, [loadNotices]);

  useEffect(() => {
    let active = true;
    const { data: { subscription } } = client.auth.onAuthStateChange((_event, next) => {
      if (active) setSession(next);
    });
    restoreSession(client).then(restored => {
      if (!active) return;
      setSession(restored);
      setLoading(false);
    });
    return () => { active = false; subscription.unsubscribe(); };
  }, [client]);

  async function signOut() {
    setError('');
    try {
      await signOutExtension(client);
    } catch {
      setError('이 브라우저의 로그인 정보를 지우지 못했습니다. 팝업을 다시 열어 로그아웃해 주세요.');
    } finally {
      // 저장소 정리가 실패해도 화면에는 이전 계정의 목록을 남기지 않는다.
      setSession(null);
    }
  }

  const noticeList = notices.length > 0 && <ul className="notices" aria-label="알림">
    {notices.map(text => <li key={text}>{text}</li>)}</ul>;

  if (loading) return <main><p role="status">계정을 확인하는 중입니다.</p></main>;
  if (!session) {
    return <main>
      <header><strong>DTSync</strong></header>
      {noticeList}
      <p className="description">웹에 로그인한 계정으로 이 확장을 연결합니다.</p>
      {error && <p role="alert" className="error">{error}</p>}
      <button type="button" onClick={openConnect}>웹에서 연결</button>
    </main>;
  }
  // 계정이 바뀌면 key가 바뀌어 이전 계정의 목록·초안·요청 ID를 모두 버린다.
  return <>{noticeList && <div className="notice-wrap">{noticeList}</div>}
    <RecentInbox key={session.user.id} client={client} email={session.user.email}
      clipboard={clipboard} webUrl={webUrl} onSignOut={signOut}
      reminders={reminderArea && <ReminderSetup client={client} area={reminderArea} userId={session.user.id} webUrl={webUrl}
        requestSync={requestReminderSync ?? (async () => undefined)} />} /></>;
}

function RecentInbox({ client, email, clipboard, webUrl, onSignOut, reminders }: {
  client: SupabaseClient;
  reminders?: ReactNode;
  email: string | undefined;
  clipboard: Pick<Clipboard, 'writeText'>;
  webUrl: string;
  onSignOut(): void;
}) {
  const [items, setItems] = useState<InboxItem[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [fallback, setFallback] = useState<string | null>(null);
  // 같은 내용을 다시 보내면 같은 요청 ID를 써서 중복 저장을 막는다(웹과 같은 계약).
  const request = useRef<{ id: string; body: string } | null>(null);
  const mounted = useRef(true);
  const loadSequence = useRef(0);

  async function refresh() {
    const sequence = ++loadSequence.current;
    try {
      const page = await listItems(client, { limit: RECENT_LIMIT });
      if (!mounted.current || sequence !== loadSequence.current) return;
      setItems(page.items);
      setLoaded(true);
    } catch (reason) {
      if (mounted.current && sequence === loadSequence.current) setError(describeError(reason));
    }
  }

  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => { mounted.current = false; loadSequence.current += 1; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client]);

  async function send() {
    if (sending) return;
    if (!draft.trim()) { setError('내용을 입력해 주세요.'); return; }
    if (new TextEncoder().encode(draft).length > MAX_TEXT_BYTES) { setError('텍스트는 128 KiB까지 보낼 수 있습니다.'); return; }
    if (!request.current || request.current.body !== draft) request.current = { id: crypto.randomUUID(), body: draft };
    const current = request.current;
    setSending(true);
    setError('');
    setNotice('');
    try {
      await sendText(client, current.id, current.body, SOURCE_LABEL);
      if (!mounted.current) return;
      request.current = null;
      setDraft('');
      setNotice('보냈습니다.');
      await refresh();
    } catch (reason) {
      if (mounted.current) setError(describeError(reason));
    } finally {
      if (mounted.current) setSending(false);
    }
  }

  async function copy(id: string) {
    setError('');
    setNotice('');
    setFallback(null);
    let body: string | null;
    try {
      body = (await getText(client, id)).body;
    } catch (reason) {
      if (mounted.current) setError(describeError(reason));
      return;
    }
    if (!mounted.current) return;
    if (body === null) { setError('파일은 웹에서 내려받아 주세요.'); return; }
    try {
      await clipboard.writeText(body);
      if (mounted.current) setNotice('복사했습니다.');
    } catch {
      if (mounted.current) setFallback(body);
    }
  }

  return <main>
    <header><strong>DTSync</strong><span className="account">{email}</span></header>
    <form onSubmit={event => { event.preventDefault(); void send(); }}>
      <label htmlFor="draft">보낼 텍스트</label>
      <textarea id="draft" rows={4} value={draft} disabled={sending}
        onChange={event => { request.current = null; setDraft(event.target.value); setNotice(''); }} />
      <button type="submit" disabled={sending}>{sending ? '보내는 중…' : '보내기'}</button>
    </form>
    {error && <p role="alert" className="error">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {fallback !== null && <div className="fallback">
      <p role="alert">클립보드에 쓰지 못했습니다. 아래 내용을 직접 복사해 주세요.</p>
      <textarea aria-label="복사할 내용" readOnly value={fallback} rows={4} onFocus={event => event.currentTarget.select()} />
    </div>}
    <section aria-labelledby="recent-heading">
      <div className="row"><h2 id="recent-heading">최근 항목</h2>
        <button type="button" className="link" onClick={() => void refresh()}>새로고침</button></div>
      {!loaded ? <p role="status">불러오는 중입니다.</p>
        : items.length === 0 ? <p className="description">아직 보낸 항목이 없습니다.</p>
        : <ul>{items.map(item => <li key={item.id}>
          <div><strong>{item.kind === 'file' ? `파일 · ${item.title ?? ''}` : item.title}</strong>
            <small>{item.source_label ?? ''}</small></div>
          {item.kind === 'text'
            ? <button type="button" onClick={() => void copy(item.id)} aria-label={`${item.title ?? ''} 복사`}>복사</button>
            : <a href={webUrl} target="_blank" rel="noreferrer">웹에서 열기</a>}
        </li>)}</ul>}
    </section>
    {reminders}
    <button type="button" className="secondary" onClick={onSignOut}>이 확장에서 로그아웃</button>
  </main>;
}

/**
 * 이 Chrome을 알람 받는 곳으로 등록한다. 열 때 저장소의 등록을 먼저 보이고, 서버에 해지 여부만 묻는다.
 * 이름 바꾸기·해제는 웹의 알람 화면에서 한다.
 */
function ReminderSetup({ client, area, userId, webUrl, requestSync }: {
  client: SupabaseClient; area: StorageArea; userId: string; webUrl: string; requestSync(): Promise<unknown>;
}) {
  const [record, setRecord] = useState<ReminderRegistration | null | undefined>(undefined);
  const [name, setName] = useState(DEFAULT_TARGET_NAME);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    readRegistration(area, userId).then(found => {
      if (!mounted.current) return;
      setRecord(found);
      if (found) setName(found.name);
      if (!found?.targetId) return;
      // 웹에서 해지한 설치면 기록을 지우고 다시 등록할 수 있게 한다.
      void verifyRegistration(client, area, userId).then(({ revoked }) => {
        if (!mounted.current || !revoked) return;
        setRecord(null);
        setError(describeRegisterError(new RegisterError('TARGET_UNAUTHORIZED')));
        // 이 설치에 떠 있던 알람도 백그라운드가 정리하게 한다.
        void requestSync().catch(() => undefined);
      }, () => undefined);
    }, () => { if (mounted.current) setRecord(null); });
    return () => { mounted.current = false; };
  }, [area, client, userId]);

  async function register() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const registered = await registerTarget(client, area, userId, name);
      if (mounted.current) setRecord(registered);
      void requestSync().catch(() => undefined);
    } catch (reason) {
      if (!mounted.current) return;
      setError(describeRegisterError(reason));
      setRecord(await readRegistration(area, userId).catch(() => null));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  if (record === undefined) return null;
  return <section aria-labelledby="reminder-heading" className="reminder-setup">
    <h2 id="reminder-heading">알람</h2>
    {record?.targetId
      ? <p className="description">알람 받는 중: <strong>{record.name}</strong>. 알람은{' '}
        <a href={webUrl} target="_blank" rel="noreferrer">웹</a>에서 만들고 고칩니다.</p>
      : <form onSubmit={event => { event.preventDefault(); void register(); }}>
        <label htmlFor="reminder-name">이 Chrome의 이름</label>
        <input id="reminder-name" value={name} maxLength={MAX_TARGET_NAME} disabled={busy}
          onChange={event => setName(event.target.value)} />
        <button type="submit" disabled={busy}>{busy ? '등록하는 중…' : '이 Chrome에서 알람 받기'}</button>
      </form>}
    {record?.targetId && <ActiveReminders client={client} area={area} userId={userId} requestSync={requestSync} />}
    {error && <p role="alert" className="error">{error}</p>}
  </section>;
}
