import { expect, test, type Page } from '@playwright/test';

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
      await login(profile, users[0].email);
      await profile.getByLabel('기기 이름').fill(name);
      await profile.getByRole('button', { name: '저장', exact: true }).click();
      await profile.reload();
      await expect(profile.getByLabel('기기 이름')).toHaveValue(name);
    }
    await page.getByRole('button', { name: '로그아웃' }).click();
    await expect(page.getByLabel('이메일')).toBeVisible();
    await login(page, users[1].email);
    await expect(page.getByLabel('기기 이름')).toHaveValue('');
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
  await login(page, users[0].email);
  await expect(page.getByLabel('기기 이름')).toHaveValue('');
  await expect(page.getByLabel('텍스트 보내기')).toBeVisible();
});
