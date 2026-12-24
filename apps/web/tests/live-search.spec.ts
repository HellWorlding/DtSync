import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import { makeVault, mockAccountKey, sealTextRow, unlock } from './e2ee';

const user = { id: '00000000-0000-4000-8000-000000000001', email: 'one@example.test' };

async function mockAuth(page: Page) {
  await page.route('**/auth/v1/**', route => {
    if (new URL(route.request().url()).pathname.endsWith('/logout')) return route.fulfill({ status: 204 });
    return route.fulfill({ json: {
      access_token: 'test-access', refresh_token: 'test-refresh', token_type: 'bearer', expires_in: 3600,
      user: { ...user, aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z' },
    } });
  });
}

// A synthetic change-signal server: accepts joins and lets the test push revisions.
async function mockRealtime(page: Page) {
  const sockets = new Set<WebSocketRoute>();
  const topics = new Set<string>();
  await page.routeWebSocket(/\/realtime\/v1\/websocket/, socket => {
    sockets.add(socket);
    socket.onClose(() => { sockets.delete(socket); });
    socket.onMessage(raw => {
      const [joinRef, ref, topic, event, payload] = JSON.parse(String(raw));
      if (event === 'phx_join') {
        const changes = (payload.config.postgres_changes ?? []).map((filter: object, index: number) => ({ ...filter, id: index + 1 }));
        topics.add(topic);
        socket.send(JSON.stringify([joinRef, ref, topic, 'phx_reply', { status: 'ok', response: { postgres_changes: changes } }]));
      } else {
        if (event === 'phx_leave') topics.delete(topic);
        socket.send(JSON.stringify([joinRef, ref, topic, 'phx_reply', { status: 'ok', response: {} }]));
      }
    });
  });
  return {
    joined: () => topics.size > 0,
    announce(revision: number) {
      for (const socket of sockets) for (const topic of topics) {
        socket.send(JSON.stringify([null, null, topic, 'postgres_changes', { ids: [1], data: {
          schema: 'public', table: 'inbox_versions', commit_timestamp: '2026-12-11T00:00:00Z', type: 'UPDATE',
          columns: [{ name: 'owner_id', type: 'uuid' }, { name: 'revision', type: 'int8' }],
          record: { owner_id: user.id, revision }, old_record: {}, errors: null,
        } }]));
      }
    },
  };
}

async function login(page: Page) {
  await page.goto('/');
  await page.getByLabel('이메일').fill(user.email);
  await page.getByLabel('비밀번호').fill('test-password');
  await page.getByRole('button', { name: '로그인', exact: true }).click();
  await unlock(page);
}

test('다른 기기의 변경 신호를 받으면 새로고침 없이 목록을 다시 읽는다', async ({ page }) => {
  const vault = await makeVault(user.id);
  const sent = await sealTextRow(vault.key, user.id, { id: 'item-1', body: '다른 기기에서 보낸 가상 메모', sourceLabel: '집 Windows' });
  let revision = 0;
  let lists = 0;
  await mockAuth(page);
  const realtime = await mockRealtime(page);
  await page.route('**/rest/v1/rpc/**', route => {
    if (!new URL(route.request().url()).pathname.endsWith('/list_items')) return route.fulfill({ status: 404 });
    lists++;
    return route.fulfill({ json: { items: revision ? [sent.row] : [], next_cursor: null, revision } });
  });
  await mockAccountKey(page, vault.wrapped);
  await login(page);
  await expect(page.getByText('아직 보낸 항목이 없습니다.')).toBeVisible();
  await expect.poll(() => realtime.joined()).toBe(true);
  await expect(page.getByText('실시간 연결이 끊겨')).toHaveCount(0);

  revision = 1;
  realtime.announce(1);
  await expect(page.locator('.inbox-list li strong')).toHaveText('다른 기기에서 보낸 가상 메모');
  await expect(page.locator('.inbox-list li')).toContainText('집 Windows');

  // Repeated and older signals must not cause further reads.
  await page.waitForTimeout(300);
  const settled = lists;
  realtime.announce(1);
  realtime.announce(0);
  await page.waitForTimeout(500);
  expect(lists).toBe(settled);

  // Returning to the tab or regaining the network re-reads the current list once.
  await page.waitForTimeout(1100);
  await page.evaluate(() => { window.dispatchEvent(new Event('online')); });
  await expect.poll(() => lists).toBe(settled + 1);
  await expect(page.locator('.inbox-list li')).toHaveCount(1);
});

test('더 보기는 서버 커서로 읽고 검색은 기기에서 복호화한 내용으로 찾는다', async ({ page }) => {
  const vault = await makeVault(user.id);
  // Only the last row's body holds the word used for the body search.
  const sealed = await Promise.all(Array.from({ length: 31 }, (_, index) => sealTextRow(vault.key, user.id, {
    id: `item-${index}`,
    body: index === 30 ? '한글 100%_메모\n본문에만 있는 가상 단어 quokka' : `memo ${index}`,
  })));
  const requests: Array<{ p_cursor: { id: string } | null; p_limit: number; p_with_body: boolean }> = [];
  let hold = false;
  let held = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await mockAuth(page);
  const realtime = await mockRealtime(page);
  await page.route('**/rest/v1/rpc/**', async route => {
    if (!new URL(route.request().url()).pathname.endsWith('/list_items')) return route.fulfill({ status: 404 });
    const body = route.request().postDataJSON();
    requests.push(body);
    if (hold && body.p_with_body) {
      hold = false;
      held++;
      await gate;
    }
    const start = body.p_cursor ? sealed.findIndex(entry => entry.row.id === body.p_cursor.id) + 1 : 0;
    const slice = sealed.slice(start, start + body.p_limit);
    const more = start + body.p_limit < sealed.length;
    return route.fulfill({ json: {
      // Bodies are only handed over when the client asks for them in order to search.
      items: slice.map(entry => body.p_with_body ? { ...entry.row, enc_body: entry.item.enc_body } : entry.row),
      next_cursor: more ? { ready_at: slice.at(-1)!.row.ready_at, id: slice.at(-1)!.row.id } : null,
      revision: 7,
    } });
  });
  await mockAccountKey(page, vault.wrapped);
  await login(page);
  const rows = page.locator('.inbox-list li');
  await expect(rows).toHaveCount(30);
  // Let the read that follows the subscription finish before paging.
  await expect.poll(() => realtime.joined()).toBe(true);
  await page.waitForTimeout(500);
  expect(requests.every(request => request.p_limit === 30 && request.p_with_body === false && !('p_q' in request))).toBe(true);
  await page.getByRole('button', { name: '이전 항목 더 보기' }).click();
  await expect(rows).toHaveCount(31);
  await expect(page.getByRole('button', { name: '이전 항목 더 보기' })).toHaveCount(0);
  expect(requests.at(-1)).toMatchObject({ p_cursor: { id: 'item-29' }, p_limit: 30, p_with_body: false });

  // A title match; wildcard characters are ordinary text.
  const search = page.getByLabel('항목 검색');
  await search.fill('100%_');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('한글 100%_메모');
  expect(requests.at(-1)).toMatchObject({ p_cursor: null, p_limit: 100, p_with_body: true });
  // The search term itself is never sent.
  expect(requests.every(request => !JSON.stringify(request).includes('100%'))).toBe(true);

  // A word that exists only in a body, beyond what a title shows.
  await search.fill('QUOKKA');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('한글 100%_메모');

  await search.fill('memo 1');
  await expect(rows).toHaveCount(11);

  // A slower read for an earlier search must not replace the current one.
  hold = true;
  await search.fill('memo 2');
  await expect.poll(() => held).toBe(1);
  await search.fill('memo 29');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('memo 29');
  release();
  await page.waitForTimeout(400);
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('memo 29');

  await search.fill('없는 가상 검색어');
  await expect(page.getByText('검색 결과가 없습니다.')).toBeVisible();

  // Clearing the search returns to the server-paged list.
  await search.fill('');
  await expect(rows).toHaveCount(30);
});
