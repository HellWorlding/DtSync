import { expect, test, type Page } from '@playwright/test';
import { makeVault, mockAccountKey, openVault, PASSPHRASE, sealTextRow, unlock, type WrappedAccountKey } from './e2ee';

const user = { id: '00000000-0000-4000-8000-000000000001', email: 'one@example.test' };
const emptyInbox = { items: [], next_cursor: null, revision: 0 };

async function mockAuth(page: Page) {
  await page.route('**/auth/v1/**', route => {
    if (new URL(route.request().url()).pathname.endsWith('/logout')) return route.fulfill({ status: 204 });
    return route.fulfill({ json: {
      access_token: 'test-access', refresh_token: 'test-refresh', token_type: 'bearer', expires_in: 3600,
      user: { ...user, aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z' },
    } });
  });
}

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByLabel('이메일').fill(user.email);
  await page.getByLabel('비밀번호').fill('test-password');
  await page.getByRole('button', { name: '로그인', exact: true }).click();
}

const passphraseInput = (page: Page) => page.getByLabel('암호화 문구', { exact: true });
const composer = (page: Page) => page.getByLabel('텍스트 보내기');

test('처음 쓰는 계정은 암호화 문구를 정하고 문구는 서버로 가지 않는다', async ({ page }) => {
  let stored: WrappedAccountKey | null = null;
  const created: Array<Record<string, unknown>> = [];
  const seen: string[] = [];
  page.on('request', request => { seen.push(request.url() + '\n' + (request.postData() ?? '')); });
  await mockAuth(page);
  await page.route('**/rest/v1/rpc/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/get_account_key')) return route.fulfill({ json: stored });
    if (path.endsWith('/init_account_key')) {
      const body = route.request().postDataJSON();
      created.push(body);
      // First writer wins, as on the server.
      stored ??= { salt: body.p_salt, iterations: body.p_iterations, wrapped_key: body.p_wrapped_key };
      return route.fulfill({ json: stored });
    }
    return route.fulfill({ json: emptyInbox });
  });
  await signIn(page);
  await expect(page.getByRole('heading', { name: '암호화 문구 만들기' })).toBeVisible();
  const start = page.getByRole('button', { name: '암호화 시작', exact: true });

  // Too short: nothing is created, whether the browser or the app stops it.
  await passphraseInput(page).fill('short');
  await page.getByLabel('문구 다시 입력').fill('short');
  await start.click();
  await page.waitForTimeout(300);
  expect(created).toHaveLength(0);
  await expect(start).toBeVisible();
  await expect(composer(page)).toHaveCount(0);

  await passphraseInput(page).fill(PASSPHRASE);
  await page.getByLabel('문구 다시 입력').fill(PASSPHRASE + ' typo');
  await start.click();
  await expect(page.getByRole('alert')).toContainText('서로 다릅니다');
  expect(created).toHaveLength(0);

  await page.getByLabel('문구 다시 입력').fill(PASSPHRASE);
  await start.click();
  await expect(composer(page)).toBeVisible();
  expect(created).toHaveLength(1);
  expect(Object.keys(created[0]).sort()).toEqual(['p_expected_owner', 'p_iterations', 'p_salt', 'p_wrapped_key']);
  expect(created[0].p_expected_owner).toBe(user.id);
  expect(created[0].p_iterations).toBe(600_000);
  // No request of any kind carried the passphrase.
  expect(seen.some(entry => entry.includes(PASSPHRASE) || entry.includes(encodeURIComponent(PASSPHRASE)))).toBe(false);
  // A second device with the same passphrase can open what was stored; a wrong one cannot.
  await openVault(user.id, PASSPHRASE, stored!);
  await expect(openVault(user.id, PASSPHRASE + '!', stored!)).rejects.toThrow();
});

test('틀린 암호화 문구로는 인박스가 열리지 않는다', async ({ page }) => {
  const vault = await makeVault(user.id);
  await mockAuth(page);
  await page.route('**/rest/v1/rpc/**', route => route.fulfill({ json: emptyInbox }));
  await mockAccountKey(page, vault.wrapped);
  await signIn(page);
  await expect(page.getByRole('heading', { name: '인박스 잠금 해제' })).toBeVisible();
  await unlock(page, 'wrong synthetic phrase');
  await expect(page.getByRole('alert')).toContainText('맞지 않습니다');
  await expect(composer(page)).toHaveCount(0);
  await unlock(page);
  await expect(composer(page)).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('잠금 해제 유지는 새로고침 뒤에도 남고 로그아웃하면 지워진다', async ({ page }) => {
  const vault = await makeVault(user.id);
  await mockAuth(page);
  await page.route('**/rest/v1/rpc/**', route => route.fulfill({ json: emptyInbox }));
  await mockAccountKey(page, vault.wrapped);

  // Without the option a reload asks again.
  await signIn(page);
  await unlock(page);
  await expect(composer(page)).toBeVisible();
  await page.reload();
  await expect(passphraseInput(page)).toBeVisible();
  await expect(composer(page)).toHaveCount(0);

  // With it the inbox opens directly after a reload.
  await page.getByLabel('이 기기에서 잠금 해제 유지').check();
  await unlock(page);
  await expect(composer(page)).toBeVisible();
  await page.reload();
  await expect(composer(page)).toBeVisible();
  await expect(passphraseInput(page)).toHaveCount(0);

  // Signing out removes the kept key, so the next sign-in asks again.
  await page.getByRole('button', { name: '로그아웃' }).click();
  await expect(page.getByLabel('이메일')).toBeVisible();
  await signIn(page);
  await expect(passphraseInput(page)).toBeVisible();
  await expect(composer(page)).toHaveCount(0);
});

test('키 정보를 읽지 못하면 새 문구를 만들게 하지 않고 다시 시도하게 한다', async ({ page }) => {
  const vault = await makeVault(user.id);
  let failing = true;
  await mockAuth(page);
  await page.route('**/rest/v1/rpc/**', route => {
    if (new URL(route.request().url()).pathname.endsWith('/get_account_key')) {
      return failing ? route.fulfill({ status: 500, json: { message: 'synthetic failure' } }) : route.fulfill({ json: vault.wrapped });
    }
    return route.fulfill({ json: emptyInbox });
  });
  await signIn(page);
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.getByRole('button', { name: '암호화 시작' })).toHaveCount(0);
  failing = false;
  await page.getByRole('button', { name: '다시 시도' }).click();
  await unlock(page);
  await expect(composer(page)).toBeVisible();
});

test('다른 키로 암호화된 항목은 내용을 보이지 않고 삭제만 할 수 있다', async ({ page }) => {
  const vault = await makeVault(user.id);
  const foreign = await makeVault(user.id);
  const readable = await sealTextRow(vault.key, user.id, { id: 'item-ok', body: '열 수 있는 가상 메모' });
  const unreadable = await sealTextRow(foreign.key, user.id, { id: 'item-foreign', body: '다른 키의 가상 비밀' });
  // An envelope moved onto another item's request must not open either.
  const swapped = { ...readable.row, id: 'item-swapped', request_id: crypto.randomUUID() };
  let deleted = '';
  await mockAuth(page);
  await page.route('**/rest/v1/rpc/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/delete_item')) {
      deleted = route.request().postDataJSON().p_id;
      return route.fulfill({ json: { id: deleted, state: 'deleted' } });
    }
    const rows = [readable.row, unreadable.row, swapped].filter(row => row.id !== deleted);
    return route.fulfill({ json: { items: rows, next_cursor: null, revision: deleted ? 4 : 3 } });
  });
  await mockAccountKey(page, vault.wrapped);
  await signIn(page);
  await unlock(page);
  const rows = page.locator('.inbox-list li');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0).locator('strong')).toHaveText('열 수 있는 가상 메모');
  for (const index of [1, 2]) {
    await expect(rows.nth(index).locator('strong')).toHaveText('이 기기의 키로 열 수 없는 항목');
    await expect(rows.nth(index).getByRole('button')).toHaveCount(1);
    await expect(rows.nth(index).getByRole('button', { name: '삭제', exact: true })).toBeVisible();
  }
  await expect(page.getByText('다른 키의 가상 비밀')).toHaveCount(0);
  await rows.nth(1).getByRole('button', { name: '삭제', exact: true }).click();
  await expect(rows).toHaveCount(2);
  expect(deleted).toBe('item-foreign');
});

test('암호화 문구를 바꾸면 새 문구로만 열리고 두 문구 모두 서버로 가지 않는다', async ({ page }) => {
  const NEXT = 'synthetic next phrase 4567';
  const THIRD = 'synthetic third phrase 89';
  const vault = await makeVault(user.id);
  const elsewhere = await makeVault(user.id, 'synthetic other device 00');
  let record: WrappedAccountKey = vault.wrapped;
  let interfere = false;
  const replaced: Array<Record<string, unknown>> = [];
  const seen: string[] = [];
  page.on('request', request => { seen.push(request.url() + '\n' + (request.postData() ?? '')); });
  await mockAuth(page);
  await page.route('**/rest/v1/rpc/**', route => route.fulfill({ json: emptyInbox }));
  await mockAccountKey(page, () => record);
  await page.route('**/rest/v1/rpc/replace_account_key', route => {
    const body = route.request().postDataJSON();
    replaced.push(body);
    // As if another device finished its own change between this device's read and its swap.
    if (interfere) record = elsewhere.wrapped;
    if (body.p_old_wrapped_key !== record.wrapped_key) {
      return route.fulfill({ status: 400, json: { code: 'P0001', message: 'KEY_CHANGED_ELSEWHERE' } });
    }
    record = { salt: body.p_salt, iterations: body.p_iterations, wrapped_key: body.p_wrapped_key };
    return route.fulfill({ json: record });
  });
  const toggle = page.getByRole('button', { name: '암호화 문구 변경', exact: true });
  const current = page.getByLabel('현재 문구', { exact: true });
  const next = page.getByLabel('새 문구', { exact: true });
  const confirm = page.getByLabel('새 문구 확인', { exact: true });
  const apply = page.getByRole('button', { name: '문구 바꾸기', exact: true });

  await signIn(page);
  // Not offered before the inbox is unlocked, and not in the page until asked for.
  await expect(toggle).toHaveCount(0);
  await unlock(page);
  await expect(composer(page)).toBeVisible();
  await expect(current).toHaveCount(0);
  await toggle.click();

  // A wrong current passphrase changes nothing and sends nothing.
  await current.fill('wrong synthetic phrase');
  await next.fill(NEXT);
  await confirm.fill(NEXT);
  await apply.click();
  await expect(page.getByRole('alert')).toContainText('맞지 않습니다');
  expect(replaced).toHaveLength(0);

  await current.fill(PASSPHRASE);
  await confirm.fill(NEXT + ' typo');
  await apply.click();
  await expect(page.getByRole('alert')).toContainText('서로 다릅니다');
  expect(replaced).toHaveLength(0);

  await confirm.fill(NEXT);
  await apply.click();
  await expect(page.getByText('암호화 문구를 바꿨습니다.')).toBeVisible();
  await expect(current).toHaveCount(0);
  expect(replaced).toHaveLength(1);
  expect(Object.keys(replaced[0]).sort()).toEqual(['p_expected_owner', 'p_iterations', 'p_old_wrapped_key', 'p_salt', 'p_wrapped_key']);
  expect(replaced[0].p_old_wrapped_key).toBe(vault.wrapped.wrapped_key);
  expect(replaced[0].p_expected_owner).toBe(user.id);
  for (const secret of [PASSPHRASE, NEXT]) {
    expect(seen.some(entry => entry.includes(secret) || entry.includes(encodeURIComponent(secret)))).toBe(false);
  }
  // What the server now holds opens with the new passphrase only.
  await openVault(user.id, NEXT, record);
  await expect(openVault(user.id, PASSPHRASE, record)).rejects.toThrow();
  // The inbox stays open on this device: the key itself did not change.
  await expect(composer(page)).toBeVisible();

  await page.getByRole('button', { name: '로그아웃' }).click();
  await expect(page.getByLabel('이메일')).toBeVisible();
  await signIn(page);
  await unlock(page);
  await expect(page.getByRole('alert')).toContainText('맞지 않습니다');
  await expect(composer(page)).toHaveCount(0);
  await unlock(page, NEXT);
  await expect(composer(page)).toBeVisible();

  // Another device changing at the same moment wins; this one is told and nothing is overwritten.
  await toggle.click();
  await current.fill(NEXT);
  await next.fill(THIRD);
  await confirm.fill(THIRD);
  interfere = true;
  await apply.click();
  await expect(page.getByRole('alert')).toContainText('다른 기기에서');
  expect(record).toEqual(elsewhere.wrapped);
});
