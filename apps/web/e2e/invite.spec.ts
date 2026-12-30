import { randomBytes, randomUUID } from 'node:crypto';
import { expect, test, type Browser, type Page } from '@playwright/test';

// Invite-only sign-up against the real local stack: the auth service asks the
// database hook before it creates an account. Accounts and invites made here are
// synthetic and removed afterwards.
const api = process.env.DTSYNC_E2E_API!;
const adminKey = process.env.DTSYNC_E2E_ADMIN_KEY!;
const publishable = process.env.DTSYNC_E2E_PUBLISHABLE!;
const adminHeaders = { apikey: adminKey, Authorization: `Bearer ${adminKey}`, 'Content-Type': 'application/json' };
const run = randomUUID();
const address = (name: string) => `e2e-invite-${name}-${run}@example.test`;
const passphrase = `synthetic 문구 ${randomUUID()}`;
let administratorId = '';

async function publicSignUp(body: Record<string, unknown>): Promise<{ status: number; text: string }> {
  const response = await fetch(`${api}/auth/v1/signup`, {
    method: 'POST', headers: { apikey: publishable, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: response.status, text: (await response.text()).replace(/"(access|refresh)_token":"[^"]*"/g, '') };
}

async function accountsOfThisRun(): Promise<Array<{ id: string; email: string; user_metadata: Record<string, unknown> }>> {
  const response = await fetch(`${api}/auth/v1/admin/users?per_page=1000`, { headers: adminHeaders });
  expect(response.ok, `list users: ${response.status}`).toBe(true);
  const { users } = await response.json();
  return users.filter((user: { email?: string }) => user.email?.includes(run));
}

async function unlockNewAccount(page: Page) {
  await page.getByLabel('암호화 문구', { exact: true }).fill(passphrase);
  await page.getByLabel('문구 다시 입력').fill(passphrase);
  await page.getByRole('button', { name: '암호화 시작', exact: true }).click();
  await expect(page.getByLabel('텍스트 보내기')).toBeVisible();
}

async function openJoin(browser: Browser, link: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto(link);
  await expect(page.getByRole('heading', { name: '계정 만들기.' })).toBeVisible();
  return page;
}

test.afterAll(async () => {
  if (administratorId) await fetch(`${api}/rest/v1/invites?created_by=eq.${administratorId}`, { method: 'DELETE', headers: adminHeaders });
  for (const user of await accountsOfThisRun()) await fetch(`${api}/auth/v1/admin/users/${user.id}`, { method: 'DELETE', headers: adminHeaders });
});

test('초대 코드 없이는 가입할 수 없다', async () => {
  const password = randomBytes(18).toString('base64url');
  for (const data of [undefined, {}, { invite_code: 'short' }, { invite_code: randomBytes(32).toString('base64url') }]) {
    const { status, text } = await publicSignUp({ email: address(`blocked-${randomUUID()}`), password, ...(data ? { data } : {}) });
    expect(status, text).toBe(403);
    expect(text).toContain('INVITE_INVALID');
  }
  expect(await accountsOfThisRun()).toHaveLength(0);
});

test('관리자가 만든 코드로 한 사람만 가입한다', async ({ browser }) => {
  const adminPassword = randomBytes(18).toString('base64url');
  const created = await fetch(`${api}/auth/v1/admin/users`, {
    method: 'POST', headers: adminHeaders, body: JSON.stringify({ email: address('admin'), password: adminPassword, email_confirm: true }),
  });
  expect(created.ok, `create administrator: ${created.status}`).toBe(true);
  administratorId = (await created.json()).id;
  const promoted = await fetch(`${api}/rest/v1/admins`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ user_id: administratorId }) });
  expect(promoted.ok, `mark administrator: ${promoted.status} ${await promoted.text()}`).toBe(true);

  // The administrator issues a single-use invite and receives a link.
  const admin = await (await browser.newContext()).newPage();
  await admin.goto('/');
  await admin.getByLabel('이메일').fill(address('admin'));
  await admin.getByLabel('비밀번호').fill(adminPassword);
  await admin.getByRole('button', { name: '로그인', exact: true }).click();
  await unlockNewAccount(admin);
  await admin.getByRole('button', { name: '초대 코드 만들기', exact: true }).click();
  const link = await admin.getByLabel('초대 링크').inputValue();
  expect(link).toMatch(/#invite=[A-Za-z0-9_-]{43}$/);
  const code = link.slice(link.indexOf('#invite=') + 8);
  await expect(admin.locator('.invite-list li')).toHaveCount(1);
  await expect(admin.locator('.invite-list li')).toContainText('사용 가능 · 0/1명');

  // The database holds a fingerprint, not the code.
  const stored = await fetch(`${api}/rest/v1/invites?select=*&created_by=eq.${administratorId}`, { headers: adminHeaders });
  expect(stored.ok, `read invites: ${stored.status}`).toBe(true);
  expect(await stored.text()).not.toContain(code);

  // The invited person opens the link: the code is filled in and leaves the address bar.
  const guest = await openJoin(browser, link);
  expect(new URL(guest.url()).hash).toBe('');
  await expect(guest.getByLabel('초대 코드')).toHaveValue(code);
  await guest.getByLabel('이메일').fill(address('guest'));
  await guest.getByLabel('새 비밀번호').fill('short');
  await guest.getByRole('button', { name: '가입하기', exact: true }).click();
  await expect(guest.getByRole('alert')).toContainText('12자 이상');
  const guestPassword = randomBytes(18).toString('base64url');
  await guest.getByLabel('새 비밀번호').fill(guestPassword);
  await guest.getByRole('button', { name: '가입하기', exact: true }).click();
  await unlockNewAccount(guest);
  // A member sees no invite panel.
  await expect(guest.getByRole('button', { name: '초대 코드 만들기' })).toHaveCount(0);

  // The same link does not work a second time.
  const second = await openJoin(browser, link);
  await second.getByLabel('이메일').fill(address('second'));
  await second.getByLabel('새 비밀번호').fill(randomBytes(18).toString('base64url'));
  await second.getByRole('button', { name: '가입하기', exact: true }).click();
  await expect(second.getByRole('alert')).toContainText('초대 코드를 사용할 수 없습니다');

  const accounts = await accountsOfThisRun();
  expect(accounts.map(account => account.email).sort()).toEqual([address('admin'), address('guest')].sort());
  // The spent code does not stay in the new account's record.
  await expect.poll(async () => (await accountsOfThisRun()).find(account => account.email === address('guest'))?.user_metadata?.invite_code ?? null).toBeNull();

  await admin.reload();
  await admin.getByLabel('암호화 문구', { exact: true }).fill(passphrase);
  await admin.getByRole('button', { name: '잠금 해제', exact: true }).click();
  await expect(admin.locator('.invite-list li')).toContainText('모두 사용됨 · 1/1명');
});
