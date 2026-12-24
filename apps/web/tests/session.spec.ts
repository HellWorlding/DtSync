import { expect, test, type Page } from '@playwright/test';
import { makeVault, mockAccountKey, unlock, type TestVault } from './e2ee';

const users = [
  { id: '00000000-0000-4000-8000-000000000001', email: 'one@example.test' },
  { id: '00000000-0000-4000-8000-000000000002', email: 'two@example.test' },
];

async function mockAuth(page: Page) {
  await page.route('**/auth/v1/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/token') && request.method() === 'POST') {
      const { email, password } = request.postDataJSON();
      const user = users.find(candidate => candidate.email === email);
      if (!user || password !== 'test-password') {
        return route.fulfill({ status: 400, json: { error: 'invalid_grant', error_description: 'Invalid login credentials' } });
      }
      return route.fulfill({ json: {
        access_token: 'test-' + user.id,
        refresh_token: 'refresh-' + user.id,
        token_type: 'bearer',
        expires_in: 3600,
        user: { ...user, aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z' },
      } });
    }
    if (path.endsWith('/logout')) return route.fulfill({ status: 204 });
    return route.fulfill({ status: 401, json: { message: 'Unexpected test request' } });
  });
}

// Each account has its own key; the mocked access token names the account.
async function mockVaults(page: Page): Promise<TestVault[]> {
  const vaults = await Promise.all(users.map(user => makeVault(user.id)));
  await mockAccountKey(page, authorization => vaults[users.findIndex(user => authorization.endsWith(user.id))]?.wrapped ?? null);
  return vaults;
}

const emptyInbox = { items: [], next_cursor: null, revision: 0 };

async function login(page: Page, email: string) {
  await page.goto('/');
  await page.getByLabel('이메일').fill(email);
  await page.getByLabel('비밀번호').fill('test-password');
  await page.getByRole('button', { name: '로그인', exact: true }).click();
  await expect(page.getByText(email, { exact: true })).toBeVisible();
}

test('두 브라우저의 별칭과 계정 전환을 격리한다', async ({ page, browser, baseURL }) => {
  const other = await browser.newPage({ baseURL });
  try {
    for (const [profile, name] of [[page, '맥북'], [other, '집 Windows']] as const) {
      await mockAuth(profile);
      await profile.route('**/rest/v1/rpc/**', route => route.fulfill({ json: emptyInbox }));
      await mockVaults(profile);
      await login(profile, users[0].email);
      await unlock(profile);
      await expect(profile.getByLabel('텍스트 보내기')).toBeVisible();
      await profile.getByLabel('기기 이름').fill(name);
      await profile.getByRole('button', { name: '저장', exact: true }).click();
      await profile.reload();
      await expect(profile.getByLabel('기기 이름')).toHaveValue(name);
      // The key was not kept on this device, so a reload locks the inbox again.
      await expect(profile.getByLabel('암호화 문구', { exact: true })).toBeVisible();
      await expect(profile.getByLabel('텍스트 보내기')).toHaveCount(0);
    }
    await page.getByRole('button', { name: '로그아웃' }).click();
    await expect(page.getByLabel('이메일')).toBeVisible();
    await login(page, users[1].email);
    await expect(page.getByLabel('기기 이름')).toHaveValue('');
    await expect(page.getByLabel('암호화 문구', { exact: true })).toBeVisible();
    await expect(other.getByLabel('기기 이름')).toHaveValue('집 Windows');
  } finally {
    await other.close();
  }
});

test('잘못된 로그인 정보를 거부한다', async ({ page }) => {
  await mockAuth(page);
  await page.goto('/');
  await page.getByLabel('이메일').fill('unknown@example.test');
  await page.getByLabel('비밀번호').fill('wrong');
  await page.getByRole('button', { name: '로그인', exact: true }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.getByRole('button', { name: '로그아웃' })).toHaveCount(0);
});

test('기기 이름 저장소를 읽을 수 없어도 로그인 화면이 유지된다', async ({ page }) => {
  await mockAuth(page);
  await page.addInitScript(() => {
    const original = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key) {
      if (key.startsWith('dtsync:device:')) throw new DOMException('Blocked', 'SecurityError');
      return original.call(this, key);
    };
  });
  await page.route('**/rest/v1/rpc/**', route => route.fulfill({ json: emptyInbox }));
  await mockVaults(page);
  await login(page, users[0].email);
  await unlock(page);
  await expect(page.getByLabel('기기 이름')).toHaveValue('');
  await expect(page.getByLabel('텍스트 보내기')).toBeVisible();
});

test('계정 전환 시 실패한 초안은 사라진다', async ({ page }) => {
  await mockAuth(page);
  await page.route('**/rest/v1/rpc/**', async route => {
    if (new URL(route.request().url()).pathname.endsWith('/list_items')) {
      return route.fulfill({ json: { items: [], next_cursor: null, revision: 0 } });
    }
    return route.abort('failed');
  });
  await mockVaults(page);
  await login(page, users[0].email);
  await unlock(page);
  await page.getByLabel('텍스트 보내기').fill('계정 A의 가상 초안');
  await page.getByRole('button', { name: '보내기', exact: true }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await page.getByRole('button', { name: '로그아웃' }).click();
  await expect(page.getByLabel('이메일')).toBeVisible();
  await login(page, users[1].email);
  // The other account's key is separate; nothing from the first one unlocks it.
  await expect(page.getByLabel('텍스트 보내기')).toHaveCount(0);
  await unlock(page);
  await expect(page.getByLabel('텍스트 보내기')).toHaveValue('');
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('모바일에서는 계정 설정보다 인박스가 먼저 보인다', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockAuth(page);
  await page.route('**/rest/v1/rpc/**', route => route.fulfill({ json: emptyInbox }));
  await mockVaults(page);
  await login(page, users[0].email);
  await unlock(page);
  await expect(page.getByLabel('텍스트 보내기')).toBeVisible();
  const inbox = await page.getByLabel('텍스트 보내기').boundingBox();
  const device = await page.getByLabel('기기 이름').boundingBox();
  expect(inbox).not.toBeNull();
  expect(device).not.toBeNull();
  expect(inbox!.y).toBeLessThan(device!.y);
});
