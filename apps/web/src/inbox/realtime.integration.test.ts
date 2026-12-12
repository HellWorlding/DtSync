// 로컬 Supabase(CI의 `supabase start`) Realtime에 실제로 구독하는 통합 테스트.
// DTSYNC_IT_URL, DTSYNC_IT_PUBLISHABLE_KEY, DTSYNC_IT_SECRET_KEY가 없으면 건너뛴다.
// 원격 프로젝트에는 쓰지 않는다. 사용자·비밀번호·본문은 모두 실행 중 만든 가상 값이다.
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listItems, sendText } from '../../../../packages/shared/src/inbox/text';
import { supabaseLiveSource } from './live';

const nodeGlobal = globalThis as unknown as { process?: { env: Record<string, string | undefined> } };
const env = nodeGlobal.process?.env ?? {};
const url = env.DTSYNC_IT_URL ?? '';
const publishableKey = env.DTSYNC_IT_PUBLISHABLE_KEY ?? '';
const secretKey = env.DTSYNC_IT_SECRET_KEY ?? '';
const enabled = Boolean(url && publishableKey && secretKey && url.startsWith('http://127.0.0.1'));
if (env.DTSYNC_IT_REQUIRED === '1' && !enabled) {
  throw new Error('로컬 Supabase 연결 정보가 없어 통합 테스트를 실행할 수 없습니다.');
}

const evidence: string[] = [];

/** 구독 하나가 받은 신호를 모은다. ready가 될 때까지 기다릴 수 있다. */
function watch(source: ReturnType<typeof supabaseLiveSource>) {
  const changes: Array<{ revision: number | null; at: number }> = [];
  const statuses: string[] = [];
  let resolveReady: () => void;
  const ready = new Promise<void>(resolve => { resolveReady = resolve; });
  const handle = source.subscribe({
    onChange: revision => { changes.push({ revision, at: performance.now() }); },
    onStatus: status => { statuses.push(status); if (status === 'ready') resolveReady(); },
  });
  return { changes, statuses, ready, close: () => handle.close() };
}

async function waitFor(check: () => boolean, ms: number) {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    if (check()) return true;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return check();
}

describe.skipIf(!enabled)('실제 Realtime 구독 (로컬 Supabase)', () => {
  const admin = () => createClient(url, secretKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const userIds: string[] = [];
  const clients: SupabaseClient[] = [];

  async function login(email: string, password: string) {
    const client = createClient(url, publishableKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data, error } = await client.auth.signInWithPassword({ email, password });
    if (error) throw error;
    await client.realtime.setAuth(data.session.access_token);
    clients.push(client);
    return client;
  }

  async function account(label: string) {
    const email = `it-live-${label}-${crypto.randomUUID()}@example.test`;
    const password = `pw-${crypto.randomUUID()}`;
    const created = await admin().auth.admin.createUser({ email, password, email_confirm: true });
    if (created.error) throw created.error;
    userIds.push(created.data.user.id);
    return { id: created.data.user.id, email, password };
  }

  let aId = '';
  let bId = '';
  let aMac: SupabaseClient;
  let aWindows: SupabaseClient;
  let bClient: SupabaseClient;

  beforeAll(async () => {
    const a = await account('a');
    const b = await account('b');
    aId = a.id;
    bId = b.id;
    // 같은 계정으로 로그인한 두 기기(맥과 Windows 창)를 따로 로그인한 클라이언트로 흉내 낸다.
    aMac = await login(a.email, a.password);
    aWindows = await login(a.email, a.password);
    bClient = await login(b.email, b.password);
  }, 60_000);

  afterAll(async () => {
    for (const client of clients) await client.removeAllChannels();
    for (const id of userIds) await admin().auth.admin.deleteUser(id);
    if (evidence.length) console.log(`[live-evidence]\n${evidence.join('\n')}`);
  });

  it('같은 계정의 다른 창은 저장 직후 revision 신호를 받고, 다른 계정은 받지 못한다', async () => {
    const mine = watch(supabaseLiveSource(aWindows, aId));
    const theirs = watch(supabaseLiveSource(bClient, bId));
    // B가 A의 행을 걸러 구독해도 행 정책 때문에 아무것도 오지 않아야 한다.
    const snooping = watch(supabaseLiveSource(bClient, aId));
    await Promise.all([mine.ready, theirs.ready, snooping.ready]);

    const started = performance.now();
    await sendText(aMac, crypto.randomUUID(), '실시간 확인용 가상 메모', '맥북');
    const committed = performance.now();
    const arrived = await waitFor(() => mine.changes.length > 0, 10_000);
    evidence.push(`구독 상태: ${mine.statuses.join(',')}`);
    expect(arrived).toBe(true);
    const page = await listItems(aWindows);
    expect(mine.changes[0].revision).toBe(page.revision);
    evidence.push(`저장 요청→응답 ${Math.round(committed - started)}ms, 응답→다른 기기 신호 ${Math.round(mine.changes[0].at - committed)}ms, revision=${page.revision}`);

    await new Promise(resolve => setTimeout(resolve, 2_000));
    expect(theirs.changes).toEqual([]);
    expect(snooping.changes).toEqual([]);
    evidence.push(`다른 계정 신호: 자기 구독 ${theirs.changes.length}건, A 행 엿보기 ${snooping.changes.length}건`);
    mine.close(); theirs.close(); snooping.close();
  }, 60_000);
});
