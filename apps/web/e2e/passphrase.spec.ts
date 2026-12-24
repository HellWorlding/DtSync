import { randomBytes, randomUUID } from 'node:crypto';
import { expect, test, type Browser, type Page } from '@playwright/test';

// Changing the encryption passphrase against the real local stack: items sent
// before the change stay readable, and only the new passphrase unlocks afterwards.
const api = process.env.DTSYNC_E2E_API!;
const adminKey = process.env.DTSYNC_E2E_ADMIN_KEY!;
const adminHeaders = { apikey: adminKey, Authorization: `Bearer ${adminKey}`, 'Content-Type': 'application/json' };
const created: string[] = [];

async function createUser(): Promise<{ id: string; email: string; password: string }> {
  const email = `e2e-phrase-${randomUUID()}@example.test`;
  const password = randomBytes(18).toString('base64url');
  const response = await fetch(`${api}/auth/v1/admin/users`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ email, password, email_confirm: true }) });
  expect(response.ok, `create user: ${response.status}`).toBe(true);
  const { id } = await response.json();
  created.push(id);
  return { id, email, password };
}

async function storedKey(ownerId: string): Promise<{ wrapped_key: string; salt: string; updated_at: string | null }> {
  const response = await fetch(`${api}/rest/v1/account_keys?select=wrapped_key,salt,updated_at&owner_id=eq.${ownerId}`, { headers: adminHeaders });
  expect(response.ok, `read key record: ${response.status}`).toBe(true);
  const rows = await response.json();
  expect(rows).toHaveLength(1);
  return rows[0];
}

async function signIn(browser: Browser, user: { email: string; password: string }): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto('/');
  await page.getByLabel('이메일').fill(user.email);
  await page.getByLabel('비밀번호').fill(user.password);
  await page.getByRole('button', { name: '로그인', exact: true }).click();
  await expect(page.getByLabel('암호화 문구', { exact: true })).toBeVisible();
  return page;
}

test.afterAll(async () => {
  for (const id of created) await fetch(`${api}/auth/v1/admin/users/${id}`, { method: 'DELETE', headers: adminHeaders });
});

test('암호화 문구를 바꿔도 이전 항목이 열리고 이전 문구로는 열리지 않는다', async ({ browser }) => {
  const user = await createUser();
  const first = `synthetic 처음 문구 ${randomUUID()}`;
  const second = `synthetic 바꾼 문구 ${randomUUID()}`;
  const memo = `문구 변경 전 가상 메모 ${randomUUID()}`;

  const mac = await signIn(browser, user);
  await mac.getByLabel('암호화 문구', { exact: true }).fill(first);
  await mac.getByLabel('문구 다시 입력').fill(first);
  await mac.getByRole('button', { name: '암호화 시작', exact: true }).click();
  await mac.getByLabel('텍스트 보내기').fill(memo);
  await mac.getByRole('button', { name: '보내기', exact: true }).click();
  await expect(mac.locator('.inbox-list li', { hasText: memo })).toBeVisible();
  const before = await storedKey(user.id);
  expect(before.updated_at).toBeNull();

  await mac.getByRole('button', { name: '암호화 문구 변경', exact: true }).click();
  await mac.getByLabel('현재 문구', { exact: true }).fill(first);
  await mac.getByLabel('새 문구', { exact: true }).fill(second);
  await mac.getByLabel('새 문구 확인', { exact: true }).fill(second);
  await mac.getByRole('button', { name: '문구 바꾸기', exact: true }).click();
  await expect(mac.getByText('암호화 문구를 바꿨습니다.')).toBeVisible();
  const after = await storedKey(user.id);
  expect(after.wrapped_key).not.toBe(before.wrapped_key);
  expect(after.salt).not.toBe(before.salt);
  expect(after.updated_at).not.toBeNull();

  // The device that made the change keeps working without unlocking again.
  const later = `문구 변경 후 가상 메모 ${randomUUID()}`;
  await mac.getByLabel('텍스트 보내기').fill(later);
  await mac.getByRole('button', { name: '보내기', exact: true }).click();
  await expect(mac.locator('.inbox-list li', { hasText: later })).toBeVisible();

  // A fresh device: the old passphrase is refused, the new one opens both items.
  const windows = await signIn(browser, user);
  await windows.getByLabel('암호화 문구', { exact: true }).fill(first);
  await windows.getByRole('button', { name: '잠금 해제', exact: true }).click();
  await expect(windows.getByRole('alert')).toContainText('맞지 않습니다');
  await expect(windows.getByLabel('텍스트 보내기')).toHaveCount(0);
  await windows.getByLabel('암호화 문구', { exact: true }).fill(second);
  await windows.getByRole('button', { name: '잠금 해제', exact: true }).click();
  await expect(windows.locator('.inbox-list li', { hasText: memo })).toBeVisible();
  await expect(windows.locator('.inbox-list li', { hasText: later })).toBeVisible();
  await expect(windows.locator('.inbox-list li', { hasText: '이 기기의 키로 열 수 없는 항목' })).toHaveCount(0);
});
