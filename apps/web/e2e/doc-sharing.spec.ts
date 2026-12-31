import { randomBytes, randomUUID } from 'node:crypto';
import { expect, test, type Browser, type Page } from '@playwright/test';

// Two synthetic accounts against the real local stack: one shares a document with
// the other, who edits it live, is then reduced to viewing, and finally removed.
const api = process.env.DTSYNC_E2E_API!;
const adminKey = process.env.DTSYNC_E2E_ADMIN_KEY!;
const adminHeaders = { apikey: adminKey, Authorization: `Bearer ${adminKey}`, 'Content-Type': 'application/json' };
const created: string[] = [];

async function createUser(name: string) {
  const email = `e2e-share-${name}-${randomUUID()}@example.test`;
  const password = randomBytes(18).toString('base64url');
  const response = await fetch(`${api}/auth/v1/admin/users`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ email, password, email_confirm: true }) });
  expect(response.ok, `create user: ${response.status}`).toBe(true);
  const { id } = await response.json();
  created.push(id);
  return { id, email, password, passphrase: `synthetic 문구 ${randomUUID()}` };
}

async function open(browser: Browser, user: { email: string; password: string; passphrase: string }): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto('/');
  await page.getByLabel('이메일').fill(user.email);
  await page.getByLabel('비밀번호').fill(user.password);
  await page.getByRole('button', { name: '로그인', exact: true }).click();
  await page.getByLabel('암호화 문구', { exact: true }).fill(user.passphrase);
  await page.getByLabel('문구 다시 입력').fill(user.passphrase);
  await page.getByRole('button', { name: '암호화 시작', exact: true }).click();
  await page.getByRole('button', { name: '문서', exact: true }).click();
  await expect(page.getByLabel('새 문서 제목')).toBeVisible();
  // The account's key pair is published once the documents screen has loaded.
  await expect(page.getByText('내 키 확인값')).toBeVisible({ timeout: 15_000 });
  return page;
}

async function rows(path: string): Promise<Array<Record<string, unknown>>> {
  const response = await fetch(`${api}/rest/v1/${path}`, { headers: adminHeaders });
  expect(response.ok, `read ${path}: ${response.status}`).toBe(true);
  return response.json();
}

const listed = (page: Page, title: string) => page.locator('.doc-list > li', { hasText: title });

// The sharing panel of a document stays open across visits to the editor.
async function showSharing(page: Page, title: string) {
  if (await listed(page, title).locator('.share-panel').count() === 0) {
    await listed(page, title).getByRole('button', { name: '공유', exact: true }).click();
  }
  await expect(listed(page, title).locator('.share-panel')).toBeVisible();
}

async function caretToEnd(page: Page) {
  await page.getByLabel('문서 내용').evaluate(element => {
    const area = element as HTMLTextAreaElement;
    area.focus();
    area.setSelectionRange(area.value.length, area.value.length);
    area.dispatchEvent(new Event('select', { bubbles: true }));
  });
}

test.afterAll(async () => {
  for (const id of created) await fetch(`${api}/auth/v1/admin/users/${id}`, { method: 'DELETE', headers: adminHeaders });
});

test('한 문서를 다른 계정과 공유하고, 권한을 바꾸고, 공유를 끊는다', async ({ browser }) => {
  const ownerUser = await createUser('owner');
  const memberUser = await createUser('member');
  const owner = await open(browser, ownerUser);
  const member = await open(browser, memberUser);
  const title = `가상 공유 문서 ${randomUUID().slice(0, 8)}`;
  const secret = `가상 공유 본문 ${randomUUID()}`;

  await owner.getByLabel('새 문서 제목').fill(title);
  await owner.getByRole('button', { name: '문서 만들기', exact: true }).click();
  await expect(owner.getByLabel('문서 내용')).toBeEnabled();
  await owner.getByLabel('문서 내용').pressSequentially(`${secret}\n`, { delay: 10 });
  await expect(owner.locator('.doc-toolbar [role="status"]')).toContainText('저장됨', { timeout: 15_000 });
  await owner.getByRole('button', { name: '목록으로', exact: true }).click();

  // Not shared yet: the other account sees nothing.
  await member.getByRole('button', { name: '문서 새로고침' }).click();
  await expect(listed(member, title)).toHaveCount(0);

  // An address without an account is refused; the real one is added with edit rights.
  await showSharing(owner, title);
  await owner.getByLabel('공유할 사람의 이메일').fill(`nobody-${randomUUID()}@example.test`);
  await owner.getByRole('button', { name: '추가', exact: true }).click();
  await expect(owner.locator('.share-panel [role="alert"]')).toContainText('찾지 못했습니다');
  await owner.getByLabel('공유할 사람의 이메일').fill(memberUser.email.toUpperCase());
  await owner.getByRole('button', { name: '추가', exact: true }).click();
  await expect(owner.locator('.share-list li')).toContainText(`${memberUser.email} · 편집`);

  // Both screens show the same confirmation value for the member's key.
  const shownToOwner = (await owner.locator('.share-list li code').innerText()).trim();
  expect(shownToOwner).toMatch(/^[0-9a-f]{4}( [0-9a-f]{4}){3}$/);
  await expect(member.locator('.docs > .hint code')).toHaveText(shownToOwner);

  // What the server stores is neither the title nor the text nor a usable key.
  const docRows = await rows(`docs?select=id,enc_key,enc_meta&owner_id=eq.${ownerUser.id}`);
  expect(docRows).toHaveLength(1);
  const docId = String(docRows[0].id);
  const shareRows = await rows(`doc_shares?select=*&doc_id=eq.${docId}`);
  expect(shareRows).toHaveLength(1);
  expect(shareRows[0].member_id).toBe(memberUser.id);
  expect(shareRows[0].enc_key).not.toBe(docRows[0].enc_key);
  const stored = JSON.stringify([docRows, shareRows, await rows(`doc_updates?select=enc_update&doc_id=eq.${docId}`), await rows('account_share_keys?select=*')]);
  expect(stored).not.toContain(secret);
  expect(stored).not.toContain(title);

  // The member finds it in the list, opens it and reads what the owner wrote.
  await member.getByRole('button', { name: '문서 새로고침' }).click();
  await expect(listed(member, title)).toContainText(`공유받음 · ${ownerUser.email} · 편집`);
  await expect(listed(member, title).getByRole('button', { name: '문서 삭제' })).toHaveCount(0);
  await listed(member, title).getByRole('button', { name: '열기', exact: true }).click();
  await expect(member.getByLabel('문서 내용')).toHaveValue(`${secret}\n`, { timeout: 15_000 });

  // Edits travel both ways while both have it open.
  await listed(owner, title).getByRole('button', { name: '열기', exact: true }).click();
  await expect(owner.getByLabel('문서 내용')).toHaveValue(`${secret}\n`, { timeout: 15_000 });
  for (const page of [owner, member]) await expect(page.locator('.doc-toolbar [role="status"]')).toHaveAttribute('data-live', 'true', { timeout: 15_000 });
  await caretToEnd(member);
  await member.getByLabel('문서 내용').pressSequentially('상대가 쓴 줄', { delay: 15 });
  await expect(owner.getByLabel('문서 내용')).toHaveValue(`${secret}\n상대가 쓴 줄`, { timeout: 15_000 });
  await caretToEnd(owner);
  await owner.getByLabel('문서 내용').pressSequentially('\n주인이 쓴 줄', { delay: 15 });
  await expect(member.getByLabel('문서 내용')).toHaveValue(`${secret}\n상대가 쓴 줄\n주인이 쓴 줄`, { timeout: 15_000 });
  await expect(member.locator('.doc-toolbar [role="status"]')).toContainText('저장됨', { timeout: 15_000 });

  // Reduced to viewing: the member can read but not change the document.
  await owner.getByRole('button', { name: '목록으로', exact: true }).click();
  await member.getByRole('button', { name: '목록으로', exact: true }).click();
  await showSharing(owner, title);
  await owner.getByRole('button', { name: '보기로 바꾸기', exact: true }).click();
  await expect(owner.locator('.share-list li')).toContainText(`${memberUser.email} · 보기`);
  await member.getByRole('button', { name: '문서 새로고침' }).click();
  await expect(listed(member, title)).toContainText('· 보기');
  await listed(member, title).getByRole('button', { name: '열기', exact: true }).click();
  const expected = `${secret}\n상대가 쓴 줄\n주인이 쓴 줄`;
  await expect(member.getByLabel('문서 내용')).toHaveValue(expected, { timeout: 15_000 });
  await expect(member.getByText('보기 권한으로 공유받은 문서입니다.')).toBeVisible();
  await expect(member.getByLabel('문서 내용')).toHaveAttribute('readonly', '');
  await expect(member.getByRole('button', { name: '펜', exact: true })).toBeDisabled();
  await expect(member.getByRole('button', { name: '보기 전용', exact: true })).toBeDisabled();
  await member.getByLabel('문서 내용').click();
  await member.keyboard.type('쓰면 안 되는 글');
  await expect(member.getByLabel('문서 내용')).toHaveValue(expected);
  // The server refuses a viewer's write even when it is sent directly.
  const memberToken = await member.evaluate(() => {
    const entry = Object.keys(localStorage).find(key => key.includes('auth-token'));
    return entry ? JSON.parse(localStorage.getItem(entry)!).access_token as string : '';
  });
  expect(memberToken).not.toBe('');
  const forced = await fetch(`${api}/rest/v1/rpc/append_doc_update`, {
    method: 'POST', headers: { apikey: process.env.DTSYNC_E2E_PUBLISHABLE!, Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_id: docId, p_enc_update: 'A'.repeat(40) }),
  });
  expect(forced.ok).toBe(false);
  expect(await forced.text()).toContain('READ_ONLY');
  // The viewer still receives the owner's edits.
  await owner.getByRole('button', { name: '공유 닫기', exact: true }).click();
  await listed(owner, title).getByRole('button', { name: '열기', exact: true }).click();
  await expect(owner.getByLabel('문서 내용')).toHaveValue(expected, { timeout: 15_000 });
  await caretToEnd(owner);
  await owner.getByLabel('문서 내용').pressSequentially('!', { delay: 15 });
  await expect(member.getByLabel('문서 내용')).toHaveValue(`${expected}!`, { timeout: 15_000 });

  // Removed: the document leaves the member's list and cannot be read any more.
  await owner.getByRole('button', { name: '목록으로', exact: true }).click();
  await showSharing(owner, title);
  await owner.locator('.share-list li').getByRole('button', { name: '제거', exact: true }).click();
  await expect(owner.getByText('아직 아무와도 공유하지 않았습니다.')).toBeVisible();
  expect(await rows(`doc_shares?select=member_id&doc_id=eq.${docId}`)).toHaveLength(0);
  await member.getByRole('button', { name: '목록으로', exact: true }).click();
  await expect(listed(member, title)).toHaveCount(0);
  const gone = await fetch(`${api}/rest/v1/rpc/get_doc_updates`, {
    method: 'POST', headers: { apikey: process.env.DTSYNC_E2E_PUBLISHABLE!, Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_id: docId, p_after_seq: 0 }),
  });
  expect(gone.ok).toBe(false);
  expect(await gone.text()).toContain('NOT_FOUND');
  // The owner's document is untouched.
  await expect(listed(owner, title)).toHaveCount(1);
});
