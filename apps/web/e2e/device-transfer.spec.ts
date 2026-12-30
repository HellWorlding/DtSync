import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test, type Browser, type Page } from '@playwright/test';

// Two browser profiles of one synthetic account against the real local stack:
// real sign-in, database, Storage (including the resumable path) and Realtime.
// Accounts are created for this run and deleted afterwards.
const api = process.env.DTSYNC_E2E_API!;
const adminKey = process.env.DTSYNC_E2E_ADMIN_KEY!;
const adminHeaders = { apikey: adminKey, Authorization: `Bearer ${adminKey}`, 'Content-Type': 'application/json' };
const passphrase = `synthetic 문구 ${randomUUID()}`;
const created: string[] = [];

async function createUser(): Promise<{ id: string; email: string; password: string }> {
  const email = `e2e-${randomUUID()}@example.test`;
  const password = randomBytes(18).toString('base64url');
  const response = await fetch(`${api}/auth/v1/admin/users`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ email, password, email_confirm: true }) });
  expect(response.ok, `create user: ${response.status}`).toBe(true);
  const { id } = await response.json();
  created.push(id);
  // Sign in once outside the browser so a refusal reports the auth service's own reason.
  const signIn = await fetch(`${api}/auth/v1/token?grant_type=password`, {
    method: 'POST', headers: { apikey: process.env.DTSYNC_E2E_PUBLISHABLE!, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const reason = signIn.ok ? '' : (await signIn.text()).replace(/"(access|refresh)_token":"[^"]*"/g, '');
  expect(signIn.ok, `password sign-in refused (${signIn.status}): ${reason}`).toBe(true);
  return { id, email, password };
}

test('초대 코드 없는 공개 가입은 막혀 있다', async () => {
  const response = await fetch(`${api}/auth/v1/signup`, {
    method: 'POST', headers: { apikey: process.env.DTSYNC_E2E_PUBLISHABLE!, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `e2e-signup-${randomUUID()}@example.test`, password: randomBytes(18).toString('base64url') }),
  });
  const body = await response.text();
  expect(response.ok, `signup must be refused, got ${response.status}`).toBe(false);
  expect(body).toContain('INVITE_INVALID');
});

async function storedRows(ownerId: string): Promise<Array<Record<string, unknown>>> {
  const response = await fetch(`${api}/rest/v1/items?select=*&owner_id=eq.${ownerId}`, { headers: adminHeaders });
  expect(response.ok, `read rows: ${response.status}`).toBe(true);
  return response.json();
}

async function open(browser: Browser, user: { email: string; password: string }, device: string): Promise<Page> {
  const context = await browser.newContext();
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const page = await context.newPage();
  await page.goto('/');
  await page.getByLabel('이메일').fill(user.email);
  await page.getByLabel('비밀번호').fill(user.password);
  await page.getByRole('button', { name: '로그인', exact: true }).click();
  await expect(page.getByLabel('암호화 문구', { exact: true })).toBeVisible();
  await page.getByLabel('암호화 문구', { exact: true }).fill(passphrase);
  const confirm = page.getByLabel('문구 다시 입력');
  if (await confirm.count()) {
    await confirm.fill(passphrase);
    await page.getByRole('button', { name: '암호화 시작', exact: true }).click();
  } else {
    await page.getByRole('button', { name: '잠금 해제', exact: true }).click();
  }
  await expect(page.getByLabel('텍스트 보내기')).toBeVisible();
  await page.getByLabel('기기 이름').fill(device);
  await page.getByRole('button', { name: '저장', exact: true }).click();
  return page;
}

async function sendText(page: Page, text: string) {
  await page.getByLabel('텍스트 보내기').fill(text);
  await page.getByRole('button', { name: '보내기', exact: true }).click();
  await expect(page.getByLabel('텍스트 보내기')).toHaveValue('');
}

async function sendFile(page: Page, name: string, mimeType: string, buffer: Buffer) {
  await page.getByLabel('파일 선택').setInputFiles({ name, mimeType, buffer });
  await page.getByRole('button', { name: '파일 보내기', exact: true }).click();
  await expect(page.getByText('파일을 저장했습니다.')).toBeVisible({ timeout: 90_000 });
}

async function downloadHash(page: Page, name: string): Promise<{ name: string; hash: string }> {
  const waiting = page.waitForEvent('download');
  await page.locator('.inbox-list li', { hasText: name }).getByRole('button', { name: '다운로드', exact: true }).click();
  const download = await waiting;
  return { name: download.suggestedFilename(), hash: createHash('sha256').update(await readFile(await download.path())).digest('hex') };
}

test.afterAll(async () => {
  for (const id of created) await fetch(`${api}/auth/v1/admin/users/${id}`, { method: 'DELETE', headers: adminHeaders });
});

test('두 기기가 암호화된 텍스트와 파일을 실시간으로 주고받는다', async ({ browser }) => {
  const user = await createUser();
  const mac = await open(browser, user, '맥북');
  const windows = await open(browser, user, '집 Windows');
  for (const page of [mac, windows]) await expect(page.getByText('실시간 연결이 끊겨')).toHaveCount(0, { timeout: 15_000 });
  // Give both subscriptions time to be established on the server.
  await mac.waitForTimeout(2_000);

  // Text, both directions, without touching refresh on the receiving side.
  const original = `  한글 메모 ${randomUUID()}\n\n\tnpm run dev -- --host\n끝 줄 100%_ 😀\n`;
  let started = Date.now();
  await sendText(mac, original);
  const received = windows.locator('.inbox-list li', { hasText: '한글 메모' });
  await expect(received).toBeVisible({ timeout: 15_000 });
  console.log(`mac -> windows shown after ${Date.now() - started} ms (includes send)`);
  await expect(received).toContainText('맥북');
  await windows.bringToFront();
  await received.getByRole('button', { name: '복사', exact: true }).click();
  await expect(windows.getByText('복사했습니다.')).toBeVisible();
  expect(await windows.evaluate(() => navigator.clipboard.readText())).toBe(original);

  const reply = `Windows에서 수정 ${randomUUID()}\r\n둘째 줄`;
  started = Date.now();
  await sendText(windows, reply);
  await expect(mac.locator('.inbox-list li', { hasText: 'Windows에서 수정' })).toBeVisible({ timeout: 15_000 });
  console.log(`windows -> mac shown after ${Date.now() - started} ms (includes send)`);

  // The server holds ciphertext only.
  const rows = await storedRows(user.id);
  expect(rows).toHaveLength(2);
  const dump = JSON.stringify(rows);
  for (const secret of ['한글 메모', 'npm run dev', 'Windows에서 수정', '맥북', '집 Windows']) expect(dump).not.toContain(secret);
  for (const column of ['body', 'title', 'source_label', 'original_name', 'media_type']) expect(rows[0]).not.toHaveProperty(column);
  for (const row of rows) {
    expect(row.enc_meta).toMatch(/^[A-Za-z0-9+/]{38,}={0,2}$/);
    expect(row.enc_body).toMatch(/^[A-Za-z0-9+/]{38,}={0,2}$/);
  }

  // Search runs on the device and finds body text that is not in the title.
  await windows.getByLabel('항목 검색').fill('npm run dev');
  await expect(windows.locator('.inbox-list li')).toHaveCount(1);
  await expect(windows.locator('.inbox-list li')).toContainText('한글 메모');
  await windows.getByLabel('항목 검색').fill('');
  await expect(windows.locator('.inbox-list li')).toHaveCount(2);

  // A small file (single request) and one over 6 MiB (resumable upload).
  const small = randomBytes(150_000);
  const large = randomBytes(7 * 1024 * 1024 + 123);
  await sendFile(mac, '한글 보고서 최종.pdf', 'application/pdf', small);
  await expect(windows.locator('.inbox-list li', { hasText: '한글 보고서 최종.pdf' })).toBeVisible({ timeout: 15_000 });
  await sendFile(windows, '큰 자료 묶음.zip', 'application/zip', large);
  await expect(mac.locator('.inbox-list li', { hasText: '큰 자료 묶음.zip' })).toBeVisible({ timeout: 15_000 });
  const hash = (buffer: Buffer) => createHash('sha256').update(buffer).digest('hex');
  expect(await downloadHash(windows, '한글 보고서 최종.pdf')).toEqual({ name: '한글 보고서 최종.pdf', hash: hash(small) });
  expect(await downloadHash(mac, '큰 자료 묶음.zip')).toEqual({ name: '큰 자료 묶음.zip', hash: hash(large) });
  await expect(windows.locator('.inbox-list li', { hasText: '한글 보고서 최종.pdf' }).getByRole('button', { name: 'PDF 인쇄' })).toBeVisible();
  const withFiles = JSON.stringify(await storedRows(user.id));
  for (const secret of ['보고서', '자료 묶음', 'application/pdf', '.zip']) expect(withFiles).not.toContain(secret);

  // Deleting on one device removes the row on the other and erases the envelopes.
  await windows.locator('.inbox-list li', { hasText: '한글 메모' }).getByRole('button', { name: '삭제', exact: true }).click();
  await expect(mac.locator('.inbox-list li', { hasText: '한글 메모' })).toHaveCount(0, { timeout: 15_000 });
  const afterDelete = await storedRows(user.id);
  const deleted = afterDelete.filter(row => row.state === 'deleted');
  expect(deleted).toHaveLength(1);
  expect(deleted[0].enc_meta).toBeNull();
  expect(deleted[0].enc_body).toBeNull();

  // After sign-out the inbox is gone and a new sign-in asks for the passphrase again.
  await windows.getByRole('button', { name: '로그아웃' }).click();
  await expect(windows.getByLabel('이메일')).toBeVisible();
  await expect(windows.locator('.inbox-list li')).toHaveCount(0);
  await windows.getByLabel('이메일').fill(user.email);
  await windows.getByLabel('비밀번호').fill(user.password);
  await windows.getByRole('button', { name: '로그인', exact: true }).click();
  await expect(windows.getByLabel('암호화 문구', { exact: true })).toBeVisible();
  await windows.getByLabel('암호화 문구', { exact: true }).fill('틀린 문구 synthetic wrong');
  await windows.getByRole('button', { name: '잠금 해제', exact: true }).click();
  await expect(windows.getByRole('alert')).toContainText('맞지 않습니다');
  await expect(windows.getByLabel('텍스트 보내기')).toHaveCount(0);
});

test('다른 계정은 항목도 변경 신호도 받지 않는다', async ({ browser }) => {
  const owner = await createUser();
  const stranger = await createUser();
  const ownerPage = await open(browser, owner, '맥북');
  const strangerPage = await open(browser, stranger, '남의 PC');
  await expect(strangerPage.getByText('실시간 연결이 끊겨')).toHaveCount(0, { timeout: 15_000 });
  await ownerPage.waitForTimeout(5_000);
  let strangerReads = 0;
  strangerPage.on('request', request => { if (request.url().endsWith('/rpc/list_items')) strangerReads++; });
  await sendText(ownerPage, `계정 A만 보는 메모 ${randomUUID()}`);
  await expect(ownerPage.locator('.inbox-list li')).toHaveCount(1);
  await strangerPage.waitForTimeout(3_000);
  expect(strangerReads).toBe(0);
  // The revision rows that Realtime publishes are themselves limited to their owner.
  const token = await strangerPage.evaluate(() => {
    const name = Object.keys(localStorage).find(key => key.startsWith('sb-') && key.endsWith('-auth-token'));
    return name ? JSON.parse(localStorage.getItem(name)!).access_token as string : '';
  });
  expect(token).not.toBe('');
  const response = await fetch(`${api}/rest/v1/inbox_versions?select=owner_id`, { headers: { apikey: process.env.DTSYNC_E2E_PUBLISHABLE!, Authorization: `Bearer ${token}` } });
  const versions = { status: response.status, rows: await response.json() };
  expect(versions.status).toBe(200);
  expect(versions.rows).toEqual([{ owner_id: stranger.id }]);
  await strangerPage.getByRole('button', { name: '새로고침' }).click();
  await expect(strangerPage.getByText('아직 보낸 항목이 없습니다.')).toBeVisible();
  await expect(strangerPage.locator('.inbox-list li')).toHaveCount(0);
});

test('자동 삭제를 고른 항목은 시간이 지나면 모든 기기와 서버에서 사라진다', async ({ browser }) => {
  const user = await createUser();
  const mac = await open(browser, user, '맥북');
  const windows = await open(browser, user, '집 Windows');
  for (const page of [mac, windows]) await expect(page.getByText('실시간 연결이 끊겨')).toHaveCount(0, { timeout: 15_000 });
  await mac.waitForTimeout(2_000);

  const marker = `가상 비밀 설정 ${randomUUID()}`;
  await mac.getByLabel('자동 삭제').selectOption({ label: '10분 뒤' });
  await sendText(mac, `${marker}\nSYNTHETIC_KEY=not-a-real-value`);
  await sendText(mac, `남겨 둘 메모 ${randomUUID()}`);
  const received = windows.locator('.inbox-list li', { hasText: marker });
  await expect(received).toBeVisible({ timeout: 15_000 });
  await expect(received.getByText('에 자동 삭제')).toBeVisible();
  await expect(mac.locator('.inbox-list li', { hasText: marker }).getByText('에 자동 삭제')).toBeVisible();

  // The lifetime is stored next to the ciphertext; the content itself stays unreadable.
  const before = await storedRows(user.id);
  expect(before).toHaveLength(2);
  expect(before.filter(row => row.expires_at !== null)).toHaveLength(2);
  expect(before.every(row => row.expires_in_seconds === 600)).toBe(true);
  expect(JSON.stringify(before)).not.toContain('SYNTHETIC_KEY');

  // Ten minutes pass for the first item only, then the scheduled sweep runs.
  const target = before.find(row => row.ready_at === before.map(item => String(item.ready_at)).sort()[0])!;
  const past = new Date(Date.now() - 60_000).toISOString();
  const patched = await fetch(`${api}/rest/v1/items?id=eq.${target.id}`, {
    method: 'PATCH', headers: { ...adminHeaders, Prefer: 'return=minimal' }, body: JSON.stringify({ expires_at: past }),
  });
  expect(patched.ok, `advance expiry: ${patched.status}`).toBe(true);
  const swept = await fetch(`${api}/rest/v1/rpc/expire_items`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ p_limit: 200 }) });
  expect(swept.ok, `expire_items: ${swept.status}`).toBe(true);
  expect(await swept.json()).toBe(1);

  for (const page of [mac, windows]) {
    await expect(page.locator('.inbox-list li', { hasText: marker })).toHaveCount(0, { timeout: 15_000 });
    await expect(page.locator('.inbox-list li', { hasText: '남겨 둘 메모' })).toHaveCount(1);
  }
  const after = await storedRows(user.id);
  const erased = after.find(row => row.id === target.id)!;
  expect(erased.state).toBe('deleted');
  expect(erased.enc_meta).toBeNull();
  expect(erased.enc_body).toBeNull();
  expect(after.filter(row => row.state === 'ready')).toHaveLength(1);

  // An ordinary account cannot run the sweep itself.
  const token = await mac.evaluate(() => {
    const name = Object.keys(localStorage).find(key => key.startsWith('sb-') && key.endsWith('-auth-token'));
    return name ? JSON.parse(localStorage.getItem(name)!).access_token as string : '';
  });
  const refused = await fetch(`${api}/rest/v1/rpc/expire_items`, {
    method: 'POST', body: JSON.stringify({ p_limit: 200 }),
    headers: { apikey: process.env.DTSYNC_E2E_PUBLISHABLE!, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  });
  expect(refused.ok).toBe(false);
});
