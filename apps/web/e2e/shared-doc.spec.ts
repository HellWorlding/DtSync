import { randomBytes, randomUUID } from 'node:crypto';
import { expect, test, type Browser, type Page } from '@playwright/test';

// Two browser profiles of one synthetic account edit the same document against
// the real local stack: typed text and pen strokes, at the same time.
const api = process.env.DTSYNC_E2E_API!;
const adminKey = process.env.DTSYNC_E2E_ADMIN_KEY!;
const adminHeaders = { apikey: adminKey, Authorization: `Bearer ${adminKey}`, 'Content-Type': 'application/json' };
const passphrase = `synthetic 문구 ${randomUUID()}`;
const created: string[] = [];

async function createUser() {
  const email = `e2e-doc-${randomUUID()}@example.test`;
  const password = randomBytes(18).toString('base64url');
  const response = await fetch(`${api}/auth/v1/admin/users`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ email, password, email_confirm: true }) });
  expect(response.ok, `create user: ${response.status}`).toBe(true);
  const { id } = await response.json();
  created.push(id);
  return { id, email, password };
}

async function open(browser: Browser, user: { email: string; password: string }): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto('/');
  await page.getByLabel('이메일').fill(user.email);
  await page.getByLabel('비밀번호').fill(user.password);
  await page.getByRole('button', { name: '로그인', exact: true }).click();
  await page.getByLabel('암호화 문구', { exact: true }).fill(passphrase);
  const confirm = page.getByLabel('문구 다시 입력');
  if (await confirm.count()) {
    await confirm.fill(passphrase);
    await page.getByRole('button', { name: '암호화 시작', exact: true }).click();
  } else {
    await page.getByRole('button', { name: '잠금 해제', exact: true }).click();
  }
  await page.getByRole('button', { name: '문서', exact: true }).click();
  await expect(page.getByLabel('새 문서 제목')).toBeVisible();
  return page;
}

async function draw(page: Page, from: [number, number], to: [number, number]) {
  const box = (await page.locator('.doc-surface').boundingBox())!;
  await page.mouse.move(box.x + from[0], box.y + from[1]);
  await page.mouse.down();
  await page.mouse.move(box.x + (from[0] + to[0]) / 2, box.y + (from[1] + to[1]) / 2, { steps: 6 });
  await page.mouse.move(box.x + to[0], box.y + to[1], { steps: 6 });
  await page.mouse.up();
}

async function caretTo(page: Page, where: 'start' | 'end') {
  await page.getByLabel('문서 내용').evaluate((element, edge) => {
    const area = element as HTMLTextAreaElement;
    const index = edge === 'start' ? 0 : area.value.length;
    area.focus();
    area.setSelectionRange(index, index);
    area.dispatchEvent(new Event('select', { bubbles: true }));
  }, where);
}

test.afterAll(async () => {
  for (const id of created) await fetch(`${api}/auth/v1/admin/users/${id}`, { method: 'DELETE', headers: adminHeaders });
});

test('두 기기가 한 문서에 동시에 글을 쓰고 펜으로 필기한다', async ({ browser }) => {
  const user = await createUser();
  const mac = await open(browser, user);
  const pad = await open(browser, user);
  const title = `가상 회의 메모 ${randomUUID().slice(0, 8)}`;

  await mac.getByLabel('새 문서 제목').fill(title);
  await mac.getByRole('button', { name: '문서 만들기', exact: true }).click();
  await expect(mac.getByLabel('문서 내용')).toBeEnabled();
  await pad.getByRole('button', { name: '문서 새로고침' }).click();
  await pad.locator('.doc-list li', { hasText: title }).getByRole('button', { name: '열기', exact: true }).click();
  await expect(pad.getByLabel('문서 내용')).toBeEnabled();

  // Text typed on one device appears on the other without any action there.
  await mac.getByLabel('문서 내용').pressSequentially('맥에서 쓴 줄 😀\n', { delay: 15 });
  await expect(pad.getByLabel('문서 내용')).toHaveValue('맥에서 쓴 줄 😀\n', { timeout: 15_000 });

  // Both devices type at the same moment, at different ends; neither edit is lost.
  await caretTo(mac, 'start');
  await caretTo(pad, 'end');
  await Promise.all([
    mac.getByLabel('문서 내용').pressSequentially('맥 추가 ', { delay: 25 }),
    pad.getByLabel('문서 내용').pressSequentially('아이패드에서 쓴 줄', { delay: 25 }),
  ]);
  await expect.poll(async () => {
    const [a, b] = [await mac.getByLabel('문서 내용').inputValue(), await pad.getByLabel('문서 내용').inputValue()];
    return a === b && a.includes('맥 추가') && a.includes('아이패드에서 쓴 줄') && a.includes('맥에서 쓴 줄 😀');
  }, { timeout: 20_000 }).toBe(true);

  // Typing is relayed over the socket as it happens, well before the saved path would deliver it.
  for (const page of [mac, pad]) await expect(page.locator('.doc-toolbar [role="status"]')).toHaveAttribute('data-live', 'true', { timeout: 15_000 });
  await mac.waitForTimeout(500);
  const settled = await mac.getByLabel('문서 내용').inputValue();
  await caretTo(pad, 'end');
  const typedAt = Date.now();
  await pad.getByLabel('문서 내용').pressSequentially('Z');
  await expect(mac.getByLabel('문서 내용')).toHaveValue(`${settled}Z`, { timeout: 10_000 });
  console.log(`typed character shown on the other device after ${Date.now() - typedAt} ms`);

  // Pen: the line is visible on the other device while it is still being drawn.
  await pad.getByRole('button', { name: '펜', exact: true }).click();
  const box = (await pad.locator('.doc-surface').boundingBox())!;
  await pad.mouse.move(box.x + 60, box.y + 120);
  await pad.mouse.down();
  await pad.mouse.move(box.x + 160, box.y + 160, { steps: 10 });
  await expect(mac.locator('.doc-ink path[data-live]')).toHaveCount(1, { timeout: 10_000 });
  await expect(mac.locator('.doc-ink')).toHaveAttribute('data-strokes', '0');
  await pad.mouse.move(box.x + 260, box.y + 200, { steps: 10 });
  await pad.mouse.up();
  await expect(mac.locator('.doc-ink')).toHaveAttribute('data-strokes', '1', { timeout: 15_000 });
  await expect(mac.locator('.doc-ink path[data-live]')).toHaveCount(0);
  await expect(pad.locator('.doc-ink')).toHaveAttribute('data-strokes', '1');
  await expect(mac.locator('.doc-ink')).toHaveAttribute('data-strokes', '1', { timeout: 15_000 });
  await mac.getByRole('button', { name: '펜 색 빨강' }).click();
  await draw(mac, [80, 260], [300, 300]);
  await expect(pad.locator('.doc-ink')).toHaveAttribute('data-strokes', '2', { timeout: 15_000 });
  await expect(pad.locator('.doc-ink path[stroke="#c0392b"]')).toHaveCount(1);

  // Hiding the pen layer is a view choice of this device only.
  await mac.getByRole('button', { name: '펜 숨기기', exact: true }).click();
  await expect(mac.locator('.doc-ink')).toHaveCount(0);
  await expect(mac.getByRole('button', { name: '펜', exact: true })).toBeDisabled();
  await expect(pad.locator('.doc-ink')).toHaveAttribute('data-strokes', '2');
  const typed = await mac.getByLabel('문서 내용').inputValue();
  await caretTo(mac, 'end');
  await mac.getByLabel('문서 내용').pressSequentially(' 숨긴 채로 쓴 글', { delay: 15 });
  await expect(pad.getByLabel('문서 내용')).toHaveValue(`${typed} 숨긴 채로 쓴 글`, { timeout: 15_000 });
  await mac.getByRole('button', { name: '펜 보이기', exact: true }).click();
  await expect(mac.locator('.doc-ink')).toHaveAttribute('data-strokes', '2');

  // Erasing on one device removes the stroke everywhere.
  await mac.getByRole('button', { name: '지우개', exact: true }).click();
  await draw(mac, [160, 150], [162, 170]);
  await expect(mac.locator('.doc-ink')).toHaveAttribute('data-strokes', '1');
  await expect(pad.locator('.doc-ink')).toHaveAttribute('data-strokes', '1', { timeout: 15_000 });

  // The server holds neither the title, the text, nor anything recognisable from the strokes.
  const rows = [
    await (await fetch(`${api}/rest/v1/docs?select=*&owner_id=eq.${user.id}`, { headers: adminHeaders })).json(),
    await (await fetch(`${api}/rest/v1/doc_updates?select=*`, { headers: adminHeaders })).json(),
  ];
  expect(rows[0]).toHaveLength(1);
  expect(rows[1].length).toBeGreaterThan(0);
  const dump = JSON.stringify(rows);
  for (const secret of ['회의 메모', '맥에서', '아이패드', '숨긴 채로', '#c0392b', 'strokes', 'points']) expect(dump).not.toContain(secret);

  // A device that opens the document later sees the same text and strokes.
  const later = await open(browser, user);
  await later.locator('.doc-list li', { hasText: title }).getByRole('button', { name: '열기', exact: true }).click();
  await expect(later.getByLabel('문서 내용')).toHaveValue(await pad.getByLabel('문서 내용').inputValue(), { timeout: 15_000 });
  await expect(later.locator('.doc-ink')).toHaveAttribute('data-strokes', '1');

  // Deleting the document erases its key and every change on the server.
  await later.getByRole('button', { name: '목록으로' }).click();
  await later.locator('.doc-list li', { hasText: title }).getByRole('button', { name: '문서 삭제', exact: true }).click();
  await expect(later.locator('.doc-list li')).toHaveCount(0);
  const remaining = await (await fetch(`${api}/rest/v1/docs?select=state,enc_key,enc_meta&owner_id=eq.${user.id}`, { headers: adminHeaders })).json();
  expect(remaining).toEqual([{ state: 'deleted', enc_key: null, enc_meta: null }]);
});
