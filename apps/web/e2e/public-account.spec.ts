// PR-25: 공개 전 마지막 흐름 검사. 실제 로컬 Supabase에서 두 계정을 만들고
// 격리(목록·단건·Storage·Realtime), 저장 한도, 화면에서의 계정 삭제와 복구용 장부까지 확인한다.
// 사용자·비밀번호·본문·파일은 모두 실행 중 만든 가상 값이다. 실제 배포 주소나 실기기 검수를 대신하지 않는다.
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { expect, test, type Browser, type Page } from '@playwright/test';

const env = process.env;
const url = env.DTSYNC_IT_URL ?? '';
const publishableKey = env.DTSYNC_IT_PUBLISHABLE_KEY ?? '';
const secretKey = env.DTSYNC_IT_SECRET_KEY ?? '';
const dbUrl = env.DB_URL ?? '';
const localDb = (value: string) => { try { return new URL(value).hostname === '127.0.0.1'; } catch { return false; } };
const enabled = Boolean(url.startsWith('http://127.0.0.1') && publishableKey && secretKey && localDb(dbUrl));
if (env.DTSYNC_IT_REQUIRED === '1' && !enabled) throw new Error('로컬 Supabase 연결 정보가 없어 공개 준비 검사를 실행할 수 없습니다.');

const options = { auth: { persistSession: false, autoRefreshToken: false } };
const admin = () => createClient(url, secretKey, options);
const created: string[] = [];
const evidence: string[] = [];

interface Person { id: string; email: string; password: string }

async function account(label: string): Promise<Person> {
  const email = `e2e-public-${label}-${randomUUID()}@example.test`;
  const password = `pw-${randomUUID()}`;
  const { data, error } = await admin().auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw error;
  created.push(data.user.id);
  return { id: data.user.id, email, password };
}

async function signedIn(who: Person): Promise<SupabaseClient> {
  const client = createClient(url, publishableKey, options);
  const { error } = await client.auth.signInWithPassword({ email: who.email, password: who.password });
  if (error) throw error;
  return client;
}

async function device(browser: Browser, who: Person, name: string) {
  const page = await (await browser.newContext()).newPage();
  await page.goto('/');
  await page.getByLabel('이메일').fill(who.email);
  await page.getByLabel('비밀번호', { exact: true }).fill(who.password);
  await page.getByRole('button', { name: '로그인', exact: true }).click();
  await page.getByLabel(/기기 이름/).fill(name);
  await page.getByRole('button', { name: '저장', exact: true }).click();
  return page;
}

const inbox = (page: Page) => page.locator('section.inbox');
const row = (page: Page, title: string) => inbox(page).getByRole('listitem').filter({ has: page.locator('strong', { hasText: title }) });

async function sendText(page: Page, body: string) {
  await inbox(page).getByLabel('텍스트 보내기').fill(body);
  await inbox(page).getByRole('button', { name: '보내기', exact: true }).click();
  await expect(inbox(page).getByText('저장했습니다.')).toBeVisible();
}

/** 지정한 계정의 inbox_versions 변화를 듣는다. 구독이 끝난 뒤에 돌려준다. */
async function listen(client: SupabaseClient, ownerId: string) {
  const events: unknown[] = [];
  const channel = client.channel(`e2e-${ownerId}-${randomUUID()}`, { config: { postgres_changes_options: { wait: true } } })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'inbox_versions', filter: `owner_id=eq.${ownerId}` }, payload => events.push(payload));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Realtime 구독 시간 초과')), 20_000);
    channel.subscribe(status => {
      if (status === 'SUBSCRIBED') { clearTimeout(timer); resolve(); }
      if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') { clearTimeout(timer); reject(new Error(`Realtime ${status}`)); }
    });
  });
  return { events, close: () => client.removeChannel(channel) };
}

test.skip(!enabled, '로컬 Supabase 연결 정보 없음');

test.afterAll(async () => {
  for (const id of created) await admin().auth.admin.deleteUser(id);
  if (evidence.length) console.log(`[e2e-evidence]\n${evidence.join('\n')}`);
});

test('두 계정은 서로 보지 못하고, 저장 한도를 지키며, 화면에서 계정을 지우면 장부에 남는다', async ({ browser }) => {
  const a = await account('a');
  const b = await account('b');
  const pageA = await device(browser, a, '가 계정 노트북');
  const pageB = await device(browser, b, '나 계정 PC');
  const clientA = await signedIn(a);
  const clientB = await signedIn(b);

  // B는 자기 계정과 A 계정의 변화를 동시에 듣는다. 자기 것만 와야 한다.
  const ownB = await listen(clientB, b.id);
  const peekA = await listen(clientB, a.id);

  // 1. 각자 텍스트를 보내고, A는 파일도 보낸다.
  const titleA = `가 계정 메모 ${randomUUID().slice(0, 8)}`;
  const titleB = `나 계정 메모 ${randomUUID().slice(0, 8)}`;
  await sendText(pageA, titleA);
  await sendText(pageB, titleB);
  const fileName = '가상 견적서.pdf';
  await inbox(pageA).getByLabel('파일 선택').setInputFiles({ name: fileName, mimeType: 'application/pdf', buffer: Buffer.alloc(2048, 7) });
  await inbox(pageA).getByRole('button', { name: '파일 전송' }).click();
  await expect(inbox(pageA).getByText('저장했습니다.')).toBeVisible({ timeout: 30_000 });
  await expect(row(pageA, fileName)).toBeVisible();

  // 2. 격리: B의 목록·단건·Storage·Realtime 어디에도 A의 것이 없다.
  const listA = await clientA.rpc('list_items', { p_q: null, p_cursor: null, p_limit: 50 });
  expect(listA.error).toBeNull();
  const fileRow = (listA.data.items as { id: string; kind: string }[]).find(item => item.kind === 'file')!;
  const detail = await clientA.rpc('get_item', { p_id: fileRow.id });
  expect(detail.error).toBeNull();
  const objectKey = detail.data.object_key as string;

  const listB = await clientB.rpc('list_items', { p_q: null, p_cursor: null, p_limit: 50 });
  expect((listB.data.items as { title: string }[]).map(item => item.title)).toEqual([titleB]);
  const peek = await clientB.rpc('get_item', { p_id: fileRow.id });
  expect(peek.error?.message).toContain('NOT_FOUND');
  const stolen = await clientB.storage.from('inbox-files').download(objectKey);
  expect(stolen.data).toBeNull();
  const direct = await clientB.from('items').select('id').eq('owner_id', a.id);
  expect(direct.data ?? []).toEqual([]);
  await expect.poll(() => ownB.events.length, { timeout: 15_000 }).toBeGreaterThan(0);
  expect(peekA.events).toEqual([]);
  evidence.push(`격리: 목록·단건(NOT_FOUND)·Storage·직접 조회 차단, Realtime 자기 이벤트 ${ownB.events.length}건 / 남의 이벤트 ${peekA.events.length}건`);
  await ownB.close();
  await peekA.close();

  // 3. 저장 한도: A의 한도를 0으로 내리면 새 파일은 서버가 거절하고 화면이 이유를 말한다. B는 그대로 보낸다.
  execFileSync('psql', [dbUrl, '-v', 'ON_ERROR_STOP=1', '-q', '-c',
    `insert into private.usage_limits (owner_id, storage_bytes) values ('${a.id}', 0)
     on conflict (owner_id) do update set storage_bytes = excluded.storage_bytes`]);
  await inbox(pageA).getByLabel('파일 선택').setInputFiles({ name: '한도 초과.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(512, 1) });
  await inbox(pageA).getByRole('button', { name: '파일 전송' }).click();
  await expect(pageA.getByText(/저장 공간.*(보낼 수 없습니다|한도를 넘습니다)/).first()).toBeVisible({ timeout: 15_000 });
  await expect(row(pageA, '한도 초과.bin')).toHaveCount(0);
  evidence.push('저장 한도: 0바이트 한도 계정의 업로드를 서버가 STORAGE_LIMIT으로 거절');

  // 4. 화면에서 A를 지운다. 비밀번호를 다시 입력해야 한다.
  await pageA.getByRole('button', { name: '계정 삭제', exact: true }).click();
  await pageA.getByLabel('비밀번호 다시 입력').fill(a.password);
  await pageA.getByRole('button', { name: '계정 영구 삭제' }).click();
  await expect(pageA.getByRole('heading', { name: '계정을 삭제했습니다.' })).toBeVisible({ timeout: 15_000 });

  const again = await createClient(url, publishableKey, options).auth.signInWithPassword({ email: a.email, password: a.password });
  expect(again.error).not.toBeNull();
  await pageB.reload();
  await expect(row(pageB, titleB)).toBeVisible();

  // 5. 복구 대비 장부에는 A의 ID가 아닌 해시만 남는다.
  const subject = createHash('sha256').update(`dtsync-erasure:${a.id}`).digest('hex');
  const ledger = await admin().rpc('export_erasure_ledger', {});
  expect(ledger.error).toBeNull();
  const hashes = (ledger.data as { subject_hash: string }[]).map(entry => entry.subject_hash);
  expect(hashes).toContain(subject);
  expect(JSON.stringify(ledger.data)).not.toContain(a.id);
  const userB = await admin().auth.admin.getUserById(b.id);
  expect(userB.data.user?.id).toBe(b.id);
  evidence.push('삭제: 작별 화면, 재로그인 거절, B 유지, 장부에 해시만 기록');
});
