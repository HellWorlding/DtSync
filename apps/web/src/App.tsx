import { useEffect, useMemo, useState } from 'react';
import type { Session, SupabaseClient } from '@supabase/supabase-js';
import { forgetAccountHere, getDeviceName, signOutHere, supabase } from './auth/session';
import { SignIn } from './auth/SignIn';
import { EXTENSION_CONNECT_PATH, ExtensionConnect } from './auth/ExtensionConnect';
import { DeviceName } from './auth/DeviceName';
import { Inbox } from './inbox/Inbox';
import { supabaseLiveSource } from './inbox/live';
import { Devices } from './automation/Devices';
import { Jobs } from './automation/Jobs';
import { Reminders } from './reminders/Reminders';
import { createDevicesApi } from '../../../packages/shared/src/automation/devices';
import { createJobsApi } from '../../../packages/shared/src/automation/jobs';
import { createRemindersApi } from '../../../packages/shared/src/reminders/api';
import { Usage } from './account/Usage';
import { getUsage } from '../../../packages/shared/src/inbox/usage';
import { eraseMyAccount, type ErasureReceipt } from '../../../packages/shared/src/inbox/account';
import { DeleteAccount, type DeleteAccountApi } from './account/DeleteAccount';
import { Farewell } from './account/Farewell';

function Account({ client, session, onErased }: {
  client: SupabaseClient;
  session: Session;
  onErased(receipt: ErasureReceipt): void;
}) {
  const [sourceLabel, setSourceLabel] = useState(() => getDeviceName(session.user.id));
  const [error, setError] = useState('');
  const live = useMemo(() => supabaseLiveSource(client, session.user.id), [client, session.user.id]);
  // 예약 실행은 아직 만드는 중이라 플래그를 켠 배포에서만 보인다.
  const devices = useMemo(() => import.meta.env.VITE_AUTOMATION_ENABLED === 'true' ? createDevicesApi(client) : null, [client]);
  const jobs = useMemo(() => devices ? createJobsApi(client) : null, [client, devices]);
  const usageApi = useMemo(() => ({ getUsage: () => getUsage(client) }), [client]);
  const reminders = useMemo(() => import.meta.env.VITE_REMINDERS_ENABLED === 'true' ? createRemindersApi(client) : null, [client]);
  const email = session.user.email ?? '';
  const eraseApi = useMemo<DeleteAccountApi>(() => ({
    async reauthenticate(password) {
      // 서버는 10분 안에 비밀번호로 로그인한 세션만 계정 삭제를 받는다.
      const { error: signInError } = await client.auth.signInWithPassword({ email, password });
      if (signInError) throw signInError;
    },
    erase: () => eraseMyAccount(client),
  }), [client, email]);

  async function erased(receipt: ErasureReceipt) {
    onErased(receipt);
    forgetAccountHere(session.user.id);
    // 서버의 계정은 이미 없다. 이 기기의 세션과 실시간 구독만 정리한다.
    await signOutHere(client).catch(() => false);
  }

  async function signOut() {
    setError('');
    try {
      if (!await signOutHere(client)) setError('로그아웃하지 못했습니다. 다시 시도해 주세요.');
    } catch {
      setError('로그아웃하지 못했습니다. 다시 시도해 주세요.');
    }
  }

  return <><section className="panel account-panel">
    <p className="eyebrow">내 계정</p>
    <h1>연결되었습니다.</h1>
    <p className="description">{session.user.email}</p>
    <DeviceName userId={session.user.id} onSaved={setSourceLabel} />
    {error && <p role="alert" className="error">{error}</p>}
    <button className="secondary" type="button" onClick={signOut}>로그아웃</button>
    <Usage api={usageApi} showAi={import.meta.env.VITE_SUMMARY_ENABLED === 'true'} />
    <DeleteAccount email={email} api={eraseApi} onErased={erased} />
  </section><Inbox client={client} sourceLabel={sourceLabel || null} live={live} />
    {devices && <Devices api={devices} />}
    {devices && jobs && <Jobs api={jobs} devicesApi={devices} />}
    {reminders && <Reminders api={reminders} />}</>;
}

export default function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const [farewell, setFarewell] = useState<ErasureReceipt | null>(null);

  useEffect(() => {
    if (!supabase) { setLoading(false); return; }
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      setSession(nextSession);
      setLoading(false);
    });
    return () => subscription.unsubscribe();
  }, []);

  return <main>
    <header><span className="mark">D</span><strong>DTSync</strong></header>
    {!supabase ? <section className="panel"><h1>연결 설정이 필요합니다.</h1>
      <p className="description">서비스 주소와 공개 키를 설정한 뒤 다시 실행해 주세요.</p></section>
      : farewell ? <Farewell receipt={farewell} onDone={() => setFarewell(null)} />
      : loading ? <p role="status">계정을 확인하는 중입니다.</p>
      // 계정이 바뀌면 key가 바뀌어 이전 계정의 화면 상태와 별칭을 모두 버린다.
      : session && window.location.pathname === EXTENSION_CONNECT_PATH
        ? <ExtensionConnect client={supabase} email={session.user.email} search={window.location.search}
          navigate={url => window.location.assign(url)} />
      : session ? <Account key={session.user.id} client={supabase} session={session} onErased={setFarewell} />
      : <SignIn client={supabase} />}
  </main>;
}
