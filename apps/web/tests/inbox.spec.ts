import { expect, test } from '@playwright/test';

// 계정 화면의 사용량(PR-23). 이 테스트들은 받은함만 보므로 가상 값으로 늘 성공시킨다.
const USAGE = {
  storage: { used: 0, limit: 1073741824 },
  download: { used: 0, limit: 2147483648, resets_at: '2026-12-13T00:00:00Z' },
  ai: { used: 0, limit: 20, resets_at: '2026-12-13T00:00:00Z' },
};

test('전송 응답 유실 후 초안과 요청 ID로 재시도하고 원문을 복사한다', async ({ page }) => {
  const user = { id: '00000000-0000-4000-8000-000000000001', email: 'one@example.test' };
  const bodies: Array<{ p_request_id: string; p_body: string }> = [];
  const original = '  한글\n\n    npm run dev\n';
  let stored = false;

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

  await page.route('**/rest/v1/rpc/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/get_usage')) return route.fulfill({ json: USAGE });
    if (path.endsWith('/send_text')) {
      bodies.push(route.request().postDataJSON());
      stored = true;
      if (bodies.length === 1) return route.abort('failed');
      return route.fulfill({ json: { id: 'item-1', state: 'ready', revision: 1 } });
    }
    if (path.endsWith('/list_items')) {
      return route.fulfill({ json: { items: stored ? [{
        id: 'item-1', kind: 'text', title: '  한글', preview: original, source_label: null,
        ready_at: '2026-12-11T00:00:00Z', stored_bytes: null,
      }] : [], next_cursor: null, revision: Number(stored) } });
    }
    if (path.endsWith('/get_item')) {
      return route.fulfill({ json: { id: 'item-1', kind: 'text', body: original } });
    }
    return route.fulfill({ status: 404 });
  });

  await page.goto('/');
  await page.getByLabel('이메일').fill(user.email);
  await page.getByLabel('비밀번호').fill('test-password');
  await page.getByRole('button', { name: '로그인', exact: true }).click();
  const input = page.getByLabel('텍스트 보내기');
  await input.fill(original);
  await page.getByRole('button', { name: '보내기', exact: true }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(input).toHaveValue(original);
  await page.getByRole('button', { name: '보내기', exact: true }).click();
  await expect(page.getByText('저장했습니다.')).toBeVisible();
  expect(bodies).toHaveLength(2);
  expect(bodies[0].p_request_id).toBe(bodies[1].p_request_id);
  expect(bodies[1].p_body).toBe(original);
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('denied')) } });
  });
  await page.getByRole('button', { name: '복사', exact: true }).click();
  await expect(page.getByLabel('직접 선택해서 복사해 주세요')).toHaveValue(original);
});

test('목록 응답이 늦게 도착해도 전송 실패 안내가 유지된다', async ({ page }) => {
  let releaseList!: () => void;
  const listWait = new Promise<void>(resolve => { releaseList = resolve; });
  await page.route('**/auth/v1/**', async route => route.fulfill({ json: {
    access_token: 'test-access', refresh_token: 'test-refresh', token_type: 'bearer', expires_in: 3600,
    user: { id: '00000000-0000-4000-8000-000000000001', email: 'one@example.test', aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z' },
  } }));
  await page.route('**/rest/v1/rpc/**', async route => {
    if (new URL(route.request().url()).pathname.endsWith('/get_usage')) return route.fulfill({ json: USAGE });
    if (new URL(route.request().url()).pathname.endsWith('/list_items')) {
      await listWait;
      return route.fulfill({ json: { items: [], next_cursor: null, revision: 0 } });
    }
    return route.abort('failed');
  });
  await page.goto('/');
  await page.getByLabel('이메일').fill('one@example.test');
  await page.getByLabel('비밀번호').fill('test-password');
  await page.getByRole('button', { name: '로그인', exact: true }).click();
  await page.getByLabel('텍스트 보내기').fill('가상 초안');
  await page.getByRole('button', { name: '보내기', exact: true }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  releaseList();
  await expect(page.getByText('아직 보낸 항목이 없습니다.')).toBeVisible();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.getByLabel('텍스트 보내기')).toHaveValue('가상 초안');
});
