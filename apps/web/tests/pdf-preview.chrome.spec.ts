import { chromium, expect, test } from '@playwright/test';
import { makeVault, mockAccountKey, sealFileRow, unlock } from './e2ee';

test('installed Chrome opens synthetic PDF inline', async ({ baseURL }) => {
  test.skip(process.env.DTSYNC_CHROME_PDF !== '1', 'Requires installed Chrome; opt in with DTSYNC_CHROME_PDF=1');
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const context = await browser.newContext({ baseURL });
    const page = await context.newPage();
    const user = { id: '00000000-0000-4000-8000-000000000001', email: 'one@example.test' };
    await page.route('**/auth/v1/**', route => route.fulfill({ json: { access_token: 'test-access', refresh_token: 'test-refresh', token_type: 'bearer', expires_in: 3600, user: { ...user, aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z' } } }));
    const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents 4 0 R >>', '<< /Length 0 >>\nstream\n\nendstream'];
    let pdf = '%PDF-1.4\n';
    const offsets = [0];
    for (const [index, object] of objects.entries()) { offsets.push(Buffer.byteLength(pdf)); pdf += `${index + 1} 0 obj\n${object}\nendobj\n`; }
    const xref = Buffer.byteLength(pdf);
    pdf += `xref\n0 ${offsets.length}\n0000000000 65535 f \n` + offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
    pdf += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    const vault = await makeVault(user.id);
    const sealed = await sealFileRow(vault.key, user.id, { id: 'pdf-1', name: '가상.pdf', bytes: Buffer.from(pdf), mediaType: 'application/pdf' });
    await page.route('**/rest/v1/rpc/**', route => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/list_items')) return route.fulfill({ json: { items: [sealed.row], next_cursor: null, revision: 1 } });
      if (path.endsWith('/get_item')) return route.fulfill({ json: sealed.item });
      return route.fulfill({ status: 404 });
    });
    await mockAccountKey(page, vault.wrapped);
    // Storage only ever returns sealed bytes; the viewer must get the decrypted PDF.
    await page.route('**/storage/v1/object/**', route => route.fulfill({ body: sealed.sealed, contentType: 'application/octet-stream' }));
    await page.goto('/');
    await page.getByLabel('이메일').fill(user.email);
    await page.getByLabel('비밀번호').fill('test-password');
    await page.getByRole('button', { name: '로그인', exact: true }).click();
    await unlock(page);
    let downloaded = false;
    context.on('page', popup => popup.on('download', () => { downloaded = true; }));
    const popupPromise = page.waitForEvent('popup');
    await page.getByRole('button', { name: 'PDF 인쇄' }).click();
    const popup = await popupPromise;
    await popup.waitForURL(/^blob:/);
    await expect(page.getByText('새 창의 인쇄 버튼을 눌러 주세요.')).toBeVisible();
    expect(downloaded).toBe(false);
    await popup.close();
    await context.close();
  } finally { await browser.close(); }
});
