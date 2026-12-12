// 두 기기(같은 계정의 두 브라우저 세션)와 다른 계정 하나로 실제 로컬 Supabase에서 왕복을 확인한다.
// 사용자·비밀번호·본문·파일은 모두 실행 중 만든 가상 값이다. 실기기·실제 배포 주소 검수를 대신하지 않는다.
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createClient } from '@supabase/supabase-js';
import { expect, test, type Browser, type Page } from '@playwright/test';

const env = process.env;
const url = env.DTSYNC_IT_URL ?? '';
const secretKey = env.DTSYNC_IT_SECRET_KEY ?? '';
const enabled = Boolean(url.startsWith('http://127.0.0.1') && env.DTSYNC_IT_PUBLISHABLE_KEY && secretKey);
if (env.DTSYNC_IT_REQUIRED === '1' && !enabled) throw new Error('로컬 Supabase 연결 정보가 없어 두 기기 검사를 실행할 수 없습니다.');

const admin = () => createClient(url, secretKey, { auth: { persistSession: false, autoRefreshToken: false } });
const created: string[] = [];
const evidence: string[] = [];

async function account(label: string) {
  const email = `e2e-${label}-${randomUUID()}@example.test`;
  const password = `pw-${randomUUID()}`;
  const { data, error } = await admin().auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw error;
  created.push(data.user.id);
  return { email, password };
}

async function device(browser: Browser, who: { email: string; password: string }, name: string) {
  const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'], acceptDownloads: true });
  const page = await context.newPage();
  await page.goto('/');
  await page.getByLabel('이메일').fill(who.email);
  await page.getByLabel('비밀번호').fill(who.password);
  await page.getByRole('button', { name: '로그인', exact: true }).click();
  await page.getByLabel(/기기 이름/).fill(name);
  await page.getByRole('button', { name: '저장', exact: true }).click();
  return page;
}

const inbox = (page: Page) => page.locator('section.inbox');
const row = (page: Page, title: string) => inbox(page).getByRole('listitem').filter({ has: page.locator('strong', { hasText: title }) });

test.skip(!enabled, '로컬 Supabase 연결 정보 없음');

test.afterAll(async () => {
  for (const id of created) await admin().auth.admin.deleteUser(id);
  if (evidence.length) console.log(`[e2e-evidence]\n${evidence.join('\n')}`);
});

test('같은 계정 두 기기가 텍스트·파일을 새로고침 없이 주고받고, 다른 계정에는 보이지 않는다', async ({ browser }) => {
  const me = await account('me');
  const stranger = await account('other');
  const mac = await device(browser, me, '맥북');
  const windows = await device(browser, me, '회사 PC');
  const other = await device(browser, stranger, '남의 기기');

  // 1. 맥 → Windows 텍스트. 들여쓰기·빈 줄·한글을 그대로 복사한다.
  const original = `회의 메모 ${randomUUID().slice(0, 8)}\n    npm run dev\n\n끝`;
  const title = original.split('\n')[0];
  await inbox(mac).getByLabel('텍스트 보내기').fill(original);
  await inbox(mac).getByRole('button', { name: '보내기', exact: true }).click();
  await expect(inbox(mac).getByText('저장했습니다.')).toBeVisible();
  const savedAt = Date.now();
  await expect(row(windows, title)).toBeVisible({ timeout: 15_000 });
  evidence.push(`텍스트 저장 알림 → 다른 기기 표시 ${Date.now() - savedAt}ms(폴링 간격 이하로 짧으면 실시간 신호)`);
  await row(windows, title).getByRole('button', { name: '복사', exact: true }).click();
  await expect(inbox(windows).getByText('복사했습니다.')).toBeVisible();
  expect(await windows.evaluate(() => navigator.clipboard.readText())).toBe(original);

  // 2. Windows → 맥 파일. 한글·공백 이름과 SHA-256이 그대로다.
  const bytes = Buffer.alloc(1024 * 1024 + 17, 0);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 31 + 7) % 251;
  const fileName = '분기 보고서 최종 v2.zip';
  const sentHash = createHash('sha256').update(bytes).digest('hex');
  await inbox(windows).getByLabel('파일 선택').setInputFiles({ name: fileName, mimeType: 'application/zip', buffer: bytes });
  const uploadStarted = Date.now();
  await inbox(windows).getByRole('button', { name: '파일 전송' }).click();
  await expect(inbox(windows).getByText('저장했습니다.')).toBeVisible({ timeout: 30_000 });
  const fileSavedAt = Date.now();
  await expect(row(mac, fileName)).toBeVisible({ timeout: 15_000 });
  evidence.push(`파일 업로드 ${fileSavedAt - uploadStarted}ms, 저장 알림 → 다른 기기 표시 ${Date.now() - fileSavedAt}ms`);
  const [download] = await Promise.all([
    mac.waitForEvent('download'),
    row(mac, fileName).getByRole('button', { name: '내려받기' }).click(),
  ]);
  expect(download.suggestedFilename()).toBe(fileName);
  const received = await readFile((await download.path())!);
  expect(createHash('sha256').update(received).digest('hex')).toBe(sentHash);
  evidence.push(`파일 이름 일치, SHA-256 일치(${received.length}B)`);

  // 3. 검색으로 파일 이름을 찾는다.
  await inbox(mac).getByLabel('검색').fill('보고서 최종');
  await expect(inbox(mac).getByRole('heading', { name: '검색 결과' })).toBeVisible();
  await expect(row(mac, fileName)).toBeVisible();
  await expect(row(mac, title)).toHaveCount(0);
  await inbox(mac).getByRole('button', { name: '검색 지우기' }).click();
  // 검색을 지우면 목록이 잠시 비므로, 전체 목록이 돌아와 텍스트 행이 다시 보인 뒤에 삭제를 시험한다.
  await expect(inbox(mac).getByRole('heading', { name: '최근 항목' })).toBeVisible();
  await expect(row(mac, title)).toBeVisible();

  // 4. Windows에서 지우면 맥 화면에서도 사라진다.
  await row(windows, title).getByRole('button', { name: '삭제', exact: true }).click();
  await expect(row(mac, title)).toHaveCount(0, { timeout: 15_000 });

  // 5. 다른 계정에는 아무것도 보이지 않는다.
  await other.reload();
  await expect(inbox(other).getByText('아직 보낸 항목이 없습니다.')).toBeVisible();

  // 6. 맥에서 로그아웃해도 Windows는 그대로 쓰고, 맥은 다시 로그인 화면이다.
  await mac.getByRole('button', { name: '로그아웃' }).click();
  await expect(mac.getByLabel('이메일')).toBeVisible();
  await windows.reload();
  await expect(row(windows, fileName)).toBeVisible();
});
