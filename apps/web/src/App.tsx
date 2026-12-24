import { useEffect, useState, type FormEvent } from 'react';
import type { Session } from '@supabase/supabase-js';
import { getDeviceName, setDeviceName, supabase } from './auth/session';
import { forgetKeys } from './auth/keyStore';
import { Vault } from './auth/Vault';
import { Inbox } from './inbox/Inbox';
import { DocsPanel } from './docs/DocsPanel';

function SignIn() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function signIn(event: FormEvent) {
    event.preventDefault();
    if (!supabase || busy) return;
    setBusy(true);
    setError('');
    try {
      const { error: authError } = await supabase.auth.signInWithPassword({
        email: email.trim(),
        password,
      });
      if (authError) setError('로그인하지 못했습니다. 계정과 비밀번호를 확인해 주세요.');
    } catch {
      setError('연결하지 못했습니다. 잠시 후 다시 시도해 주세요.');
    } finally {
      setPassword('');
      setBusy(false);
    }
  }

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
  </section>;
}

function Account({ session }: { session: Session }) {
  const [name, setName] = useState(() => getDeviceName(session.user.id));
  const [sourceLabel, setSourceLabel] = useState(() => getDeviceName(session.user.id));
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  const [view, setView] = useState<'inbox' | 'docs'>('inbox');

  function save(event: FormEvent) {
    event.preventDefault();
    try {
      setDeviceName(session.user.id, name.trim());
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
    const { error: signOutError } = await supabase!.auth.signOut({ scope: 'local' });
    if (signOutError) setError('로그아웃하지 못했습니다. 다시 시도해 주세요.');
  }

  // For a lost device or a session left open elsewhere: every session of the account
  // is revoked on the server, this one included.
  async function signOutEverywhere() {
    await forgetKeys();
    const { error: signOutError } = await supabase!.auth.signOut({ scope: 'global' });
    if (signOutError) setError('다른 기기의 연결을 끊지 못했습니다. 연결을 확인하고 다시 시도해 주세요.');
  }

  return <><Vault client={supabase!} ownerId={session.user.id}>{cryptoKey => <>
    <nav className="view-switch" aria-label="화면 선택">
      <button type="button" className="inbox-refresh" aria-pressed={view === 'inbox'} onClick={() => setView('inbox')}>인박스</button>
      <button type="button" className="inbox-refresh" aria-pressed={view === 'docs'} onClick={() => setView('docs')}>문서</button>
    </nav>
    {view === 'inbox'
      ? <Inbox client={supabase!} cryptoKey={cryptoKey} sourceLabel={sourceLabel || null} ownerId={session.user.id} />
      : <DocsPanel client={supabase!} accountKey={cryptoKey} ownerId={session.user.id} />}
  </>}</Vault><section className="panel account-panel">
    <p className="eyebrow">내 계정</p>
    <h1>연결되었습니다.</h1>
    <p className="description">{session.user.email}</p>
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
  </section></>;
}

export default function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!supabase) { setLoading(false); return; }
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, nextSession) => {
      // Covers expiry and sign-out from another tab, not only the button here.
      if (event === 'SIGNED_OUT' || !nextSession) void forgetKeys();
      setSession(nextSession);
      setLoading(false);
    });
    return () => subscription.unsubscribe();
  }, []);

  return <main>
    <header><span className="mark">D</span><strong>DTSync</strong></header>
    {!supabase ? <section className="panel"><h1>연결 설정이 필요합니다.</h1>
      <p className="description">서비스 주소와 공개 키를 설정한 뒤 다시 실행해 주세요.</p></section>
      : loading ? <p role="status">계정을 확인하는 중입니다.</p>
      : session ? <Account key={session.user.id} session={session} /> : <SignIn />}
  </main>;
}
