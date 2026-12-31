import { useEffect, useState, type FormEvent } from 'react';
import type { BackendSession } from '../../../packages/shared/src/inbox/backend';
import { backend, getDeviceName, setDeviceName } from './auth/session';
import { forgetKeys } from './auth/keyStore';
import { Vault } from './auth/Vault';
import { Invites } from './auth/Invites';
import { normalizeInviteCode } from '../../../packages/shared/src/inbox/invites';
import { Inbox } from './inbox/Inbox';
import { DocsPanel } from './docs/DocsPanel';
import { loadShareKeys } from './docs/shareKeys';

const MIN_PASSWORD_LENGTH = 12;

// An invite link carries its code after "#", which browsers do not send to any server.
// The code is read once and taken out of the address bar and the history entry.
function takeInviteFromAddress(): string {
  const code = normalizeInviteCode(window.location.hash);
  if (!code) return '';
  window.history.replaceState(null, '', window.location.pathname + window.location.search);
  return code;
}

function SignIn() {
  const [invite, setInvite] = useState(takeInviteFromAddress);
  const [joining, setJoining] = useState(() => invite !== '');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function signIn(event: FormEvent) {
    event.preventDefault();
    if (!backend || busy) return;
    setBusy(true);
    setError('');
    try {
      const accepted = await backend.signIn(email.trim(), password);
      if (!accepted) setError('로그인하지 못했습니다. 계정과 비밀번호를 확인해 주세요.');
    } catch {
      setError('연결하지 못했습니다. 잠시 후 다시 시도해 주세요.');
    } finally {
      setPassword('');
      setBusy(false);
    }
  }

  async function join(event: FormEvent) {
    event.preventDefault();
    if (!backend || busy) return;
    const code = normalizeInviteCode(invite);
    if (!code) { setError('초대 코드 형식이 올바르지 않습니다. 받은 코드나 링크를 그대로 붙여넣어 주세요.'); return; }
    if (password.length < MIN_PASSWORD_LENGTH) { setError(`비밀번호는 ${MIN_PASSWORD_LENGTH}자 이상으로 정해 주세요.`); return; }
    setBusy(true);
    setError('');
    try {
      const outcome = await backend.signUp(email.trim(), password, code);
      if (outcome === 'invite') setError('초대 코드를 사용할 수 없습니다. 이미 쓰였거나 기간이 지났을 수 있습니다.');
      else if (outcome === 'rejected') setError('가입하지 못했습니다. 이미 가입한 주소라면 로그인해 주세요. 아니라면 비밀번호를 더 길게 정해 보세요.');
    } catch {
      setError('연결하지 못했습니다. 잠시 후 다시 시도해 주세요.');
    } finally {
      setPassword('');
      setBusy(false);
    }
  }

  function switchMode() {
    setJoining(current => !current);
    setError('');
    setPassword('');
  }

  if (joining) return <section className="panel">
    <p className="eyebrow">초대받은 분</p>
    <h1>계정 만들기.</h1>
    <p className="description">초대 코드가 있어야 가입할 수 있습니다.</p>
    <form onSubmit={join}>
      <label htmlFor="join-email">이메일</label>
      <input id="join-email" type="email" autoComplete="username" value={email}
        onChange={event => setEmail(event.target.value)} required />
      <label htmlFor="join-password">새 비밀번호</label>
      <p className="hint">{MIN_PASSWORD_LENGTH}자 이상. 가입 뒤에 정하는 암호화 문구와는 다른 값으로 정해 주세요.</p>
      <input id="join-password" type="password" autoComplete="new-password" value={password}
        onChange={event => setPassword(event.target.value)} required />
      <label htmlFor="join-invite">초대 코드</label>
      <input id="join-invite" autoComplete="off" autoCapitalize="none" spellCheck={false} value={invite}
        onChange={event => setInvite(event.target.value)} required />
      {error && <p role="alert" className="error">{error}</p>}
      <button type="submit" disabled={busy}>{busy ? '만드는 중…' : '가입하기'}</button>
    </form>
    <button className="secondary" type="button" onClick={switchMode}>이미 계정이 있습니다</button>
  </section>;

  return <section className="panel">
    <p className="eyebrow">내 기기를 하나로</p>
    <h1>다시 이어서.</h1>
    <p className="description">어느 기기에서든 같은 공간에 접속하세요.</p>
    <form onSubmit={signIn}>
      <label htmlFor="email">이메일</label>
      <input id="email" type="email" autoComplete="username" value={email}
        onChange={event => setEmail(event.target.value)} required />
      <label htmlFor="password">비밀번호</label>
      <input id="password" type="password" autoComplete="current-password" value={password}
        onChange={event => setPassword(event.target.value)} required />
      {error && <p role="alert" className="error">{error}</p>}
      <button type="submit" disabled={busy}>{busy ? '로그인 중…' : '로그인'}</button>
    </form>
    <button className="secondary" type="button" onClick={switchMode}>초대 코드로 가입</button>
  </section>;
}

// Publishes this account's sharing key pair as soon as the inbox is unlocked, so that
// others can share a document with it. A failure only delays that; nothing waits on it.
function ShareKeySetup({ accountKey, ownerId }: { accountKey: CryptoKey; ownerId: string }) {
  useEffect(() => {
    void loadShareKeys(backend!, accountKey, ownerId).catch(() => undefined);
  }, [accountKey, ownerId]);
  return null;
}

interface Place {
  view: 'inbox' | 'docs';
  doc: string | null;
}

function readPlace(state: unknown): Place {
  const value = state as Partial<Place> | null;
  const view = value?.view === 'docs' ? 'docs' : 'inbox';
  const doc = view === 'docs' && typeof value?.doc === 'string' && /^[0-9a-f-]{36}$/i.test(value.doc) ? value.doc : null;
  return { view, doc };
}

function Account({ session }: { session: BackendSession }) {
  const [name, setName] = useState(() => getDeviceName(session.userId));
  const [sourceLabel, setSourceLabel] = useState(() => getDeviceName(session.userId));
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  // Which screen is showing lives in the browser history entry, so the back button
  // returns to the previous screen instead of leaving the app. Nothing is put in the
  // address itself: a document id never appears in a link or in server logs.
  const [place, setPlace] = useState<Place>(() => readPlace(window.history.state));
  const { view, doc: openDoc } = place;

  useEffect(() => {
    const onPop = (event: PopStateEvent) => setPlace(readPlace(event.state));
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  function go(next: Place) {
    if (next.view === place.view && next.doc === place.doc) return;
    window.history.pushState(next, '');
    setPlace(next);
  }

  // Leaving a document goes back to the entry it was opened from when there is one.
  function closeDoc() {
    if (window.history.state && (window.history.state as Place).doc) window.history.back();
    else setPlace({ view: 'docs', doc: null });
  }

  function save(event: FormEvent) {
    event.preventDefault();
    try {
      setDeviceName(session.userId, name.trim());
      setName(name.trim());
      setSourceLabel(name.trim());
      setSaved(true);
      setError('');
    } catch {
      setError('기기 이름을 저장하지 못했습니다.');
    }
  }

  async function signOut() {
    // The remembered key must not outlive the session on this device.
    await forgetKeys();
    if (!await backend!.signOut()) setError('로그아웃하지 못했습니다. 다시 시도해 주세요.');
  }

  // For a lost device or a session left open elsewhere: every session of the account
  // is revoked on the server, this one included.
  async function signOutEverywhere() {
    await forgetKeys();
    if (!await backend!.signOut(true)) setError('다른 기기의 연결을 끊지 못했습니다. 연결을 확인하고 다시 시도해 주세요.');
  }

  return <><Vault client={backend!} ownerId={session.userId}>{cryptoKey => <>
    <ShareKeySetup accountKey={cryptoKey} ownerId={session.userId} />
    <nav className="view-switch" aria-label="화면 선택">
      <button type="button" className="inbox-refresh" aria-pressed={view === 'inbox'} onClick={() => go({ view: 'inbox', doc: null })}>인박스</button>
      <button type="button" className="inbox-refresh" aria-pressed={view === 'docs'} onClick={() => go({ view: 'docs', doc: null })}>문서</button>
    </nav>
    {view === 'inbox'
      ? <Inbox client={backend!} cryptoKey={cryptoKey} sourceLabel={sourceLabel || null} ownerId={session.userId}
          onOpenDoc={id => go({ view: 'docs', doc: id })} />
      : <DocsPanel client={backend!} accountKey={cryptoKey} ownerId={session.userId}
          openId={openDoc} onOpen={id => go({ view: 'docs', doc: id })} onClose={closeDoc} deviceName={sourceLabel} />}
  </>}</Vault><section className="panel account-panel">
    <p className="eyebrow">내 계정</p>
    <h1>연결되었습니다.</h1>
    <p className="description">{session.email}</p>
    <form onSubmit={save}>
      <label htmlFor="device">기기 이름 <span className="optional">선택</span></label>
      <p className="hint">이 기기에서 보낸 항목의 출처로 표시됩니다.</p>
      <input id="device" maxLength={80} placeholder="예: 맥북" value={name}
        onChange={event => { setName(event.target.value); setSaved(false); }} />
      <button type="submit">저장</button>
      {saved && <p role="status" className="success">저장했습니다.</p>}
    </form>
    {error && <p role="alert" className="error">{error}</p>}
    <button className="secondary" type="button" onClick={signOut}>로그아웃</button>
    <button className="secondary" type="button" onClick={signOutEverywhere}>모든 기기 연결 끊기</button>
    <Invites client={backend!} />
  </section></>;
}

export default function App() {
  const [session, setSession] = useState<BackendSession | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!backend) { setLoading(false); return; }
    const subscription = backend.onSession(nextSession => {
      // Covers expiry and sign-out from another tab, not only the button here.
      if (!nextSession) void forgetKeys();
      // A token refresh of the same account is not a change the screens need to see.
      setSession(current => current?.userId === nextSession?.userId && current?.email === nextSession?.email ? current : nextSession);
      setLoading(false);
    });
    return () => subscription.close();
  }, []);

  return <main>
    <header><span className="mark">D</span><strong>DTSync</strong></header>
    {!backend ? <section className="panel"><h1>연결 설정이 필요합니다.</h1>
      <p className="description">서비스 주소와 공개 키를 설정한 뒤 다시 실행해 주세요.</p></section>
      : loading ? <p role="status">계정을 확인하는 중입니다.</p>
      : session ? <Account key={session.userId} session={session} /> : <SignIn />}
  </main>;
}
