import { expect, test, type Page } from '@playwright/test';
import { makeVault, mockAccountKey, openSentFile, openSentMeta, sealFileRow, unlock } from './e2ee';

const user = { id: '00000000-0000-4000-8000-000000000001', email: 'one@example.test' };
const objectKey = `${user.id}/00000000-0000-4000-8000-000000000002`;

async function mockAuth(page: Page) {
  await page.route('**/auth/v1/**', route => {
    if (new URL(route.request().url()).pathname.endsWith('/logout')) return route.fulfill({ status: 204 });
    return route.fulfill({ json: {
      access_token: 'test-access', refresh_token: 'test-refresh', token_type: 'bearer', expires_in: 3600,
      user: { ...user, aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z' },
    } });
  });
}

async function login(page: Page) {
  await page.goto('/');
  await page.getByLabel('이메일').fill(user.email);
  await page.getByLabel('비밀번호').fill('test-password');
  await page.getByRole('button', { name: '로그인', exact: true }).click();
  await unlock(page);
}

test('파일을 명시적으로 보내고 실패 후 재시도해 원래 이름으로 내려받는다', async ({ page }) => {
  const vault = await makeVault(user.id);
  const reservations: Array<{ p_request_id: string; p_enc_meta: string; p_expected_bytes: number; p_expected_owner: string }> = [];
  const uploads: Buffer[] = [];
  let ready = false;
  await mockAuth(page);
  await page.route('**/rest/v1/rpc/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/begin_file')) {
      reservations.push(route.request().postDataJSON());
      return route.fulfill({ json: { id: 'item-1', object_key: objectKey, state: 'pending' } });
    }
    if (path.endsWith('/finish_file')) {
      return ready ? route.fulfill({ json: { id: 'item-1', state: 'ready', revision: 1 } })
        : route.fulfill({ status: 400, json: { code: '22023', message: 'UPLOAD_INCOMPLETE' } });
    }
    const stored = reservations[0];
    if (path.endsWith('/list_items')) return route.fulfill({ json: { items: ready ? [{ id: 'item-1', kind: 'file', request_id: stored.p_request_id, enc_meta: stored.p_enc_meta, ready_at: '2026-12-11T00:00:00Z', stored_bytes: stored.p_expected_bytes }] : [], next_cursor: null, revision: Number(ready) } });
    if (path.endsWith('/get_item')) return route.fulfill({ json: { id: 'item-1', kind: 'file', request_id: stored.p_request_id, enc_meta: stored.p_enc_meta, enc_body: null, object_key: objectKey } });
    return route.fulfill({ status: 404 });
  });
  await mockAccountKey(page, vault.wrapped);
  await page.route('**/storage/v1/object/**', route => {
    if (route.request().method() === 'POST') {
      uploads.push(route.request().postDataBuffer()!);
      if (uploads.length === 1) return route.fulfill({ status: 503 });
      ready = true;
      return route.fulfill({ json: { Key: objectKey } });
    }
    // The server can only return the sealed bytes it was given.
    return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: uploads[1] });
  });
  await login(page);
  await page.getByLabel('파일 선택').setInputFiles({ name: '한글 파일.zip', mimeType: 'application/zip', buffer: Buffer.from('test') });
  await expect(page.getByText('한글 파일.zip · 4 bytes')).toBeVisible();
  expect(reservations).toHaveLength(0);
  await page.getByRole('button', { name: '파일 보내기', exact: true }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.getByText('한글 파일.zip · 4 bytes')).toBeVisible();
  await page.getByLabel('파일 선택').setInputFiles([
    { name: 'one.txt', mimeType: 'text/plain', buffer: Buffer.from('1') },
    { name: 'two.txt', mimeType: 'text/plain', buffer: Buffer.from('2') },
  ]);
  await expect(page.getByRole('alert')).toContainText('하나만');
  await expect(page.getByText('한글 파일.zip · 4 bytes')).toBeVisible();
  await page.getByRole('button', { name: '파일 보내기', exact: true }).click();
  await expect(page.getByText('파일을 저장했습니다.')).toBeVisible();
  expect(reservations).toHaveLength(1);
  expect(uploads).toHaveLength(2);

  // The reservation names no file: only an envelope, the sealed size and the owner.
  const reservation = reservations[0];
  expect(Object.keys(reservation).sort()).toEqual(['p_enc_meta', 'p_expected_bytes', 'p_expected_owner', 'p_request_id']);
  expect(reservation.p_expected_owner).toBe(user.id);
  expect(JSON.stringify(reservation)).not.toContain('한글 파일');
  expect(JSON.stringify(reservation)).not.toContain('application/zip');
  expect(reservation.p_expected_bytes).toBe(4 + 29);
  // Both attempts carried the same sealed bytes, never the plaintext.
  expect(uploads[1].equals(uploads[0])).toBe(true);
  expect(uploads[1].length).toBe(4 + 29);
  expect(uploads[1].includes(Buffer.from('test'))).toBe(false);
  expect((await openSentFile(vault.key, user.id, reservation.p_request_id, uploads[1])).toString()).toBe('test');
  expect(await openSentMeta(vault.key, user.id, reservation)).toEqual({
    title: '한글 파일.zip', preview: null, source_label: null, name: '한글 파일.zip', media_type: 'application/zip', size: 4,
  });

  await expect(page.locator('.inbox-list li strong')).toHaveText('한글 파일.zip');
  await expect(page.locator('.inbox-list li')).toContainText('4 bytes');
  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: '다운로드', exact: true }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe('한글 파일.zip');
  const chunks: Buffer[] = [];
  for await (const chunk of await download.createReadStream()) chunks.push(chunk as Buffer);
  expect(Buffer.concat(chunks).toString()).toBe('test');
});

test('파일 개수와 크기를 확인하고 붙여넣기와 드롭은 자동 전송하지 않는다', async ({ page }) => {
  const vault = await makeVault(user.id);
  let reservations = 0;
  await mockAuth(page);
  await page.route('**/rest/v1/rpc/**', route => {
    if (new URL(route.request().url()).pathname.endsWith('/begin_file')) reservations++;
    return route.fulfill({ json: { items: [], next_cursor: null, revision: 0 } });
  });
  await mockAccountKey(page, vault.wrapped);
  await login(page);
  const picker = page.getByLabel('파일 선택');
  await picker.setInputFiles([{ name: 'one.txt', mimeType: 'text/plain', buffer: Buffer.from('1') }, { name: 'two.txt', mimeType: 'text/plain', buffer: Buffer.from('2') }]);
  await expect(page.getByRole('alert')).toContainText('하나만');
  await picker.setInputFiles({ name: 'large.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(20 * 1024 * 1024 + 1) });
  await expect(page.getByRole('alert')).toContainText('20 MiB');
  await page.getByLabel('텍스트 보내기').evaluate(element => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['image'], '스크린샷.png', { type: 'image/png' }));
    element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer }));
  });
  await expect(page.getByText('스크린샷.png · 5 bytes')).toBeVisible();
  await expect(page.getByRole('button', { name: '파일 보내기', exact: true })).toBeEnabled();
  await page.getByLabel('텍스트 보내기').evaluate(element => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['zip'], '한글 파일.zip', { type: 'application/zip' }));
    element.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
  });
  await expect(page.getByText('한글 파일.zip · 3 bytes')).toBeVisible();
  expect(reservations).toBe(0);
});

test('PDF 인쇄는 팝업 차단을 알리고 원본을 PDF 뷰어로 연다', async ({ page }) => {
  const vault = await makeVault(user.id);
  // Stored as a generic type; the viewer must still receive application/pdf.
  const pdf = await sealFileRow(vault.key, user.id, { id: 'pdf-1', name: '인쇄.PDF', bytes: Buffer.from('%PDF-1.4'), mediaType: 'application/octet-stream' });
  const zip = await sealFileRow(vault.key, user.id, { id: 'zip-1', name: '자료.zip', bytes: Buffer.from('test'), mediaType: 'application/zip' });
  await mockAuth(page);
  await page.route('**/rest/v1/rpc/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/list_items')) return route.fulfill({ json: { items: [pdf.row, zip.row], next_cursor: null, revision: 2 } });
    if (path.endsWith('/get_item')) return route.fulfill({ json: pdf.item });
    return route.fulfill({ status: 404 });
  });
  await mockAccountKey(page, vault.wrapped);
  await page.route('**/storage/v1/object/**', route => route.fulfill({ body: pdf.sealed, contentType: 'application/octet-stream' }));
  await login(page);
  await expect(page.getByRole('button', { name: 'PDF 인쇄' })).toHaveCount(1);

  await page.evaluate(() => { Object.defineProperty(navigator, 'pdfViewerEnabled', { value: true, configurable: true }); });
  await page.evaluate(() => { window.open = () => null; });
  await page.getByRole('button', { name: 'PDF 인쇄' }).click();
  await expect(page.getByRole('alert')).toContainText('팝업');

  await page.evaluate(() => {
    const testWindow = { closed: false, opener: null, document: { title: '', body: { textContent: '' } }, location: { href: '' }, close() { this.closed = true; } };
    (window as any).__testWindow = testWindow;
    const create = URL.createObjectURL.bind(URL);
    URL.createObjectURL = blob => {
      (window as any).__pdfType = (blob as Blob).type;
      (window as any).__pdfContents = (blob as Blob).text();
      return create(blob);
    };
    window.open = () => testWindow as unknown as Window;
  });
  await page.getByRole('button', { name: 'PDF 인쇄' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__testWindow.location.href)).toMatch(/^blob:/);
  expect(await page.evaluate(() => (window as any).__pdfType)).toBe('application/pdf');
  // The viewer gets the decrypted original, not the sealed bytes from Storage.
  expect(await page.evaluate(() => (window as any).__pdfContents)).toBe('%PDF-1.4');
  await page.getByRole('button', { name: '로그아웃' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__testWindow.closed)).toBe(true);
});

test('PDF 미리보기를 지원하지 않으면 다운로드하지 않고 안내한다', async ({ page }) => {
  const vault = await makeVault(user.id);
  const pdf = await sealFileRow(vault.key, user.id, { id: 'pdf-1', name: '가상.pdf', bytes: Buffer.from('%PDF-1.4'), mediaType: 'application/pdf' });
  await mockAuth(page);
  await page.route('**/rest/v1/rpc/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/list_items')) return route.fulfill({ json: { items: [pdf.row], next_cursor: null, revision: 1 } });
    if (path.endsWith('/get_item')) return route.fulfill({ json: pdf.item });
    return route.fulfill({ status: 404 });
  });
  await mockAccountKey(page, vault.wrapped);
  let fetched = false;
  await page.route('**/storage/v1/object/**', route => {
    fetched = true;
    return route.fulfill({ body: pdf.sealed, contentType: 'application/octet-stream' });
  });
  await login(page);
  let downloaded = false;
  page.on('download', () => { downloaded = true; });
  await page.evaluate(() => { Object.defineProperty(navigator, 'pdfViewerEnabled', { value: false, configurable: true }); });
  await page.getByRole('button', { name: 'PDF 인쇄' }).click();
  await expect(page.getByRole('alert')).toContainText('PDF를 바로 열 수 없습니다');
  expect(downloaded).toBe(false);
  expect(fetched).toBe(false);
});
