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

test('보기 전용과 확대는 그 기기의 보기 설정일 뿐 문서 내용은 그대로다', async ({ browser }) => {
  const user = await createUser();
  const editor = await open(browser, user);
  const viewer = await open(browser, user);
  const title = `가상 보고 자료 ${randomUUID().slice(0, 8)}`;
  await editor.getByLabel('새 문서 제목').fill(title);
  await editor.getByRole('button', { name: '문서 만들기', exact: true }).click();
  await expect(editor.getByLabel('문서 내용')).toBeEnabled();
  await viewer.getByRole('button', { name: '문서 새로고침' }).click();
  await viewer.locator('.doc-list li', { hasText: title }).getByRole('button', { name: '열기', exact: true }).click();
  await expect(viewer.getByLabel('문서 내용')).toBeEnabled();

  // View-only: this device can no longer change anything, but keeps receiving.
  await viewer.getByRole('button', { name: '보기 전용', exact: true }).click();
  await expect(viewer.getByRole('button', { name: '보기 전용', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(viewer.getByLabel('문서 내용')).toHaveJSProperty('readOnly', true);
  await expect(viewer.getByRole('button', { name: '펜', exact: true })).toBeDisabled();
  await expect(viewer.getByRole('button', { name: '지우개', exact: true })).toBeDisabled();
  await viewer.getByLabel('문서 내용').click();
  await viewer.keyboard.type('무시되어야 하는 입력');
  await editor.getByLabel('문서 내용').pressSequentially('발표자가 쓴 줄\n', { delay: 15 });
  await expect(viewer.getByLabel('문서 내용')).toHaveValue('발표자가 쓴 줄\n', { timeout: 15_000 });
  await draw(viewer, [60, 120], [200, 160]);
  await editor.getByRole('button', { name: '펜', exact: true }).click();
  await draw(editor, [60, 120], [200, 160]);
  await expect(viewer.locator('.doc-ink')).toHaveAttribute('data-strokes', '1', { timeout: 15_000 });
  await expect(editor.locator('.doc-ink')).toHaveAttribute('data-strokes', '1');

  // Turning it off restores editing on that device.
  await viewer.getByRole('button', { name: '보기 전용', exact: true }).click();
  await expect(viewer.getByLabel('문서 내용')).toHaveJSProperty('readOnly', false);
  await caretTo(viewer, 'end');
  await viewer.getByLabel('문서 내용').pressSequentially('다시 편집', { delay: 15 });
  await expect(editor.getByLabel('문서 내용')).toHaveValue('발표자가 쓴 줄\n다시 편집', { timeout: 15_000 });

  // Zoom: a stroke drawn at 150% is stored in unscaled page pixels.
  await editor.getByRole('button', { name: '확대', exact: true }).click();
  await editor.getByRole('button', { name: '확대', exact: true }).click();
  await expect(editor.getByLabel('확대 비율')).toHaveText('150%');
  await expect(viewer.getByLabel('확대 비율')).toHaveText('100%');
  await editor.getByRole('button', { name: '펜 색 파랑' }).click();
  await draw(editor, [150, 300], [300, 360]);
  const zoomed = viewer.locator('.doc-ink path[stroke="#1f6fb2"]');
  await expect(zoomed).toHaveCount(1, { timeout: 15_000 });
  const first = /^M(-?[\d.]+) (-?[\d.]+)/.exec((await zoomed.getAttribute('d')) ?? '');
  expect(first).not.toBeNull();
  expect(Math.abs(Number(first![1]) - 150 / 1.5)).toBeLessThan(4);
  expect(Math.abs(Number(first![2]) - 300 / 1.5)).toBeLessThan(4);

  // A stroke drawn at 100% shows on the zoomed device too, and Escape leaves the pen.
  await viewer.getByRole('button', { name: '펜', exact: true }).click();
  await draw(viewer, [80, 220], [220, 240]);
  await expect(editor.locator('.doc-ink')).toHaveAttribute('data-strokes', '3', { timeout: 15_000 });
  await viewer.keyboard.press('Escape');
  await expect(viewer.getByRole('button', { name: '글', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await editor.getByRole('button', { name: '축소', exact: true }).click();
  await expect(editor.getByLabel('확대 비율')).toHaveText('125%');
});

test('뒤로가기는 앱을 나가지 않고 이전 화면으로 돌아간다', async ({ browser }) => {
  const user = await createUser();
  const page = await open(browser, user);
  const title = `가상 뒤로가기 ${randomUUID().slice(0, 8)}`;
  await page.getByLabel('새 문서 제목').fill(title);
  await page.getByRole('button', { name: '문서 만들기', exact: true }).click();
  await expect(page.getByLabel('문서 내용')).toBeEnabled();

  // Document -> document list -> inbox, each one step back.
  await page.goBack();
  await expect(page.getByLabel('새 문서 제목')).toBeVisible();
  await expect(page.locator('.doc-list li', { hasText: title })).toBeVisible();
  await page.goBack();
  await expect(page.getByLabel('텍스트 보내기')).toBeVisible();
  // Forward returns to the document list, and the button in the editor is a step back too.
  await page.goForward();
  await expect(page.getByLabel('새 문서 제목')).toBeVisible();
  await page.locator('.doc-list li', { hasText: title }).getByRole('button', { name: '열기', exact: true }).click();
  await expect(page.getByLabel('문서 내용')).toBeEnabled();
  await page.getByRole('button', { name: '목록으로', exact: true }).click();
  await expect(page.getByLabel('새 문서 제목')).toBeVisible();
  await page.goBack();
  await expect(page.getByLabel('텍스트 보내기')).toBeVisible();
  // The address never carries a document id.
  expect(new URL(page.url()).pathname + new URL(page.url()).search + new URL(page.url()).hash).toBe('/');
});

test('인박스 글의 "함께 수정"은 어느 기기에서 눌러도 같은 문서를 연다', async ({ browser }) => {
  const user = await createUser();
  const mac = await open(browser, user);
  const windows = await open(browser, user);
  const original = `가상 원문 ${randomUUID().slice(0, 8)}`;

  await mac.getByRole('button', { name: '인박스', exact: true }).click();
  await mac.getByLabel('텍스트 보내기').fill(original);
  await mac.getByRole('button', { name: '보내기', exact: true }).click();
  const macItem = mac.locator('.inbox-list li', { hasText: original });
  await expect(macItem).toBeVisible();

  // The first press makes the document with the text of the item.
  await macItem.getByRole('button', { name: '함께 수정', exact: true }).click();
  await expect(mac.getByLabel('문서 내용')).toHaveValue(original);
  await caretTo(mac, 'end');
  await mac.getByLabel('문서 내용').pressSequentially(' 맥에서 고침', { delay: 15 });
  await expect(mac.getByText('저장됨')).toBeVisible();

  // Another device pressing the same button opens that document, edit included.
  await windows.getByRole('button', { name: '인박스', exact: true }).click();
  const windowsItem = windows.locator('.inbox-list li', { hasText: original });
  await expect(windowsItem).toBeVisible({ timeout: 15_000 });
  await windowsItem.getByRole('button', { name: '함께 수정', exact: true }).click();
  await expect(windows.getByLabel('문서 내용')).toHaveValue(`${original} 맥에서 고침`, { timeout: 15_000 });

  // What is typed there appears on the first device without any action.
  await caretTo(windows, 'end');
  await windows.getByLabel('문서 내용').pressSequentially(' 윈도우에서 고침', { delay: 15 });
  await expect(mac.getByLabel('문서 내용')).toHaveValue(`${original} 맥에서 고침 윈도우에서 고침`, { timeout: 15_000 });
  await expect(windows.getByText('저장됨')).toBeVisible();

  // Going back and pressing again shows the current text, not the original.
  await mac.goBack();
  await expect(mac.getByLabel('텍스트 보내기')).toBeVisible();
  await mac.locator('.inbox-list li', { hasText: original }).getByRole('button', { name: '함께 수정', exact: true }).click();
  await expect(mac.getByLabel('문서 내용')).toHaveValue(`${original} 맥에서 고침 윈도우에서 고침`, { timeout: 15_000 });

  // One document exists for the item, not one per press.
  await mac.getByRole('button', { name: '목록으로', exact: true }).click();
  await mac.getByRole('button', { name: '문서', exact: true }).click();
  await expect(mac.locator('.doc-list li')).toHaveCount(1);
});

test('같은 문서를 연 다른 기기와 그 커서 위치가 보인다', async ({ browser }) => {
  const user = await createUser();
  const mac = await open(browser, user);
  const windows = await open(browser, user);
  const title = `가상 함께 보기 ${randomUUID().slice(0, 8)}`;

  await mac.getByLabel('새 문서 제목').fill(title);
  await mac.getByRole('button', { name: '문서 만들기', exact: true }).click();
  await expect(mac.getByLabel('문서 내용')).toBeEnabled();
  await mac.getByLabel('문서 내용').pressSequentially('첫 줄\n둘째 줄', { delay: 15 });
  // Alone on the document: nobody is shown.
  await expect(mac.locator('[data-peer]')).toHaveCount(0);

  await windows.getByRole('button', { name: '문서 새로고침' }).click();
  await windows.locator('.doc-list li', { hasText: title }).getByRole('button', { name: '열기', exact: true }).click();
  await expect(windows.getByLabel('문서 내용')).toHaveValue('첫 줄\n둘째 줄', { timeout: 15_000 });

  // The other device appears as soon as it is on the document, on both sides.
  await expect(mac.locator('[data-peer]')).toHaveCount(1, { timeout: 15_000 });
  await expect(windows.locator('[data-peer]')).toHaveCount(1, { timeout: 15_000 });
  await expect(mac.locator('[data-peer]')).toHaveText('다른 기기');

  // Its caret shows once it is in the text, at the place it was put.
  await caretTo(windows, 'start');
  await expect(mac.locator('[data-peer-caret]')).toHaveCount(1, { timeout: 15_000 });
  const atStart = await mac.locator('[data-peer-caret]').boundingBox();
  await caretTo(windows, 'end');
  await expect.poll(async () => (await mac.locator('[data-peer-caret]').boundingBox())?.y ?? 0, { timeout: 15_000 }).toBeGreaterThan(atStart!.y + 10);
  // The marks lie over the text without taking clicks or typing away from it.
  await caretTo(mac, 'start');
  await mac.getByLabel('문서 내용').pressSequentially('맨 앞 ', { delay: 15 });
  await expect(windows.getByLabel('문서 내용')).toHaveValue('맨 앞 첫 줄\n둘째 줄', { timeout: 15_000 });
  await expect(mac.locator('[data-peer-caret]')).toHaveCount(1);

  // When it leaves the document it disappears.
  await windows.getByRole('button', { name: '목록으로', exact: true }).click();
  await expect(mac.locator('[data-peer]')).toHaveCount(0, { timeout: 20_000 });
  await expect(mac.locator('[data-peer-caret]')).toHaveCount(0);
});
