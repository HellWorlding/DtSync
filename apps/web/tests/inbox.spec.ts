import { expect, test, type Page } from '@playwright/test';
import { makeVault, mockAccountKey, openSentBody, openSentMeta, unlock } from './e2ee';

const user = { id: '00000000-0000-4000-8000-000000000001', email: 'one@example.test' };
type SentText = { p_request_id: string; p_enc_meta: string; p_enc_body: string; p_expected_owner: string };

async function mockAuth(page: Page) {
  await page.route('**/auth/v1/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/token')) {
      return route.fulfill({ json: {
        access_token: 'test-access', refresh_token: 'test-refresh', token_type: 'bearer',
        expires_in: 3600, user: { ...user, aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z' },
      } });
    }
    if (path.endsWith('/logout')) return route.fulfill({ status: 204 });
    return route.fulfill({ status: 401, json: { message: 'Unexpected test request' } });
  });
}

async function login(page: Page) {
  await page.goto('/');
  await page.getByLabel('이메일').fill(user.email);
  await page.getByLabel('비밀번호').fill('test-password');
  await page.getByRole('button', { name: '로그인', exact: true }).click();
  await unlock(page);
}

test('전송 응답 유실 후 초안과 요청 ID로 재시도하고 원문을 복사한다', async ({ page }) => {
  const vault = await makeVault(user.id);
  const bodies: SentText[] = [];
  const original = '  한글\n\n    npm run dev\n';
  let stored = false;

  await mockAuth(page);
  await page.route('**/rest/v1/rpc/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/send_text')) {
      bodies.push(route.request().postDataJSON());
      stored = true;
      if (bodies.length === 1) return route.abort('failed');
      return route.fulfill({ json: { id: 'item-1', state: 'ready', revision: 1 } });
    }
    if (path.endsWith('/list_items')) {
      return route.fulfill({ json: { items: stored ? [{
        id: 'item-1', kind: 'text', request_id: bodies[0].p_request_id, enc_meta: bodies[0].p_enc_meta,
        ready_at: '2026-12-11T00:00:00Z', stored_bytes: null,
      }] : [], next_cursor: null, revision: Number(stored) } });
    }
    if (path.endsWith('/get_item')) {
      return route.fulfill({ json: {
        id: 'item-1', kind: 'text', request_id: bodies[0].p_request_id,
        enc_meta: bodies[0].p_enc_meta, enc_body: bodies[0].p_enc_body, object_key: null,
      } });
    }
    return route.fulfill({ status: 404 });
  });
  await mockAccountKey(page, vault.wrapped);

  await login(page);
  const input = page.getByLabel('텍스트 보내기');
  await input.fill(original);
  await page.getByRole('button', { name: '보내기', exact: true }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(input).toHaveValue(original);
  await page.getByRole('button', { name: '보내기', exact: true }).click();
  await expect(page.getByText('저장했습니다.')).toBeVisible();
  expect(bodies).toHaveLength(2);
  // The retry is byte-identical, so the server can recognize it without reading it.
  expect(bodies[1]).toEqual(bodies[0]);
  expect(bodies[1].p_expected_owner).toBe(user.id);
  // Nothing readable leaves the browser.
  const wire = JSON.stringify(bodies[1]);
  expect(wire).not.toContain('한글');
  expect(wire).not.toContain('npm run dev');
  expect(Object.keys(bodies[1]).sort()).toEqual(['p_enc_body', 'p_enc_meta', 'p_expected_owner', 'p_request_id']);
  // Another device holding the account key recovers the exact original.
  expect(await openSentBody(vault.key, user.id, bodies[1])).toBe(original);
  expect(await openSentMeta(vault.key, user.id, bodies[1])).toEqual({ title: '  한글', preview: original, source_label: null });

  await expect(page.locator('.inbox-list li strong')).toHaveText('한글');
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('denied')) } });
  });
  await page.getByRole('button', { name: '복사', exact: true }).click();
  await expect(page.getByLabel('직접 선택해서 복사해 주세요')).toHaveValue(original);
});

test('목록 응답이 늦게 도착해도 전송 실패 안내가 유지된다', async ({ page }) => {
  const vault = await makeVault(user.id);
  let releaseList!: () => void;
  const listWait = new Promise<void>(resolve => { releaseList = resolve; });
  await mockAuth(page);
  await page.route('**/rest/v1/rpc/**', async route => {
    if (new URL(route.request().url()).pathname.endsWith('/list_items')) {
      await listWait;
      return route.fulfill({ json: { items: [], next_cursor: null, revision: 0 } });
    }
    return route.abort('failed');
  });
  await mockAccountKey(page, vault.wrapped);
  await login(page);
  await page.getByLabel('텍스트 보내기').fill('가상 초안');
  await page.getByRole('button', { name: '보내기', exact: true }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  releaseList();
  await expect(page.getByText('아직 보낸 항목이 없습니다.')).toBeVisible();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.getByLabel('텍스트 보내기')).toHaveValue('가상 초안');
});

test('실패한 초안을 수정하면 새 요청 ID로 보낸다', async ({ page }) => {
  const vault = await makeVault(user.id);
  const requests: SentText[] = [];
  await mockAuth(page);
  await page.route('**/rest/v1/rpc/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/list_items')) return route.fulfill({ json: { items: [], next_cursor: null, revision: 0 } });
    if (path.endsWith('/send_text')) {
      requests.push(route.request().postDataJSON());
      if (requests.length === 1) return route.abort('failed');
      return route.fulfill({ json: { id: 'item-1', state: 'ready', revision: 1 } });
    }
    return route.fulfill({ status: 404 });
  });
  await mockAccountKey(page, vault.wrapped);
  await login(page);
  const input = page.getByLabel('텍스트 보내기');
  await input.fill('가상 초안');
  await page.getByRole('button', { name: '보내기', exact: true }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(input).toHaveValue('가상 초안');
  await input.fill('수정한 가상 초안');
  await page.getByRole('button', { name: '보내기', exact: true }).click();
  await expect(input).toHaveValue('');
  expect(requests).toHaveLength(2);
  expect(requests[0].p_request_id).not.toBe(requests[1].p_request_id);
  expect(requests[1].p_enc_body).not.toBe(requests[0].p_enc_body);
  expect(await openSentBody(vault.key, user.id, requests[0])).toBe('가상 초안');
  expect(await openSentBody(vault.key, user.id, requests[1])).toBe('수정한 가상 초안');
});
