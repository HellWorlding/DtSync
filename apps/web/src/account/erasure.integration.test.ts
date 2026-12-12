// 로컬 Supabase(CI의 `supabase start`)에서 계정 삭제를 끝까지 확인하는 통합 테스트(PR-24).
// DTSYNC_IT_URL, DTSYNC_IT_PUBLISHABLE_KEY, DTSYNC_IT_SECRET_KEY가 없으면 건너뛴다.
// 원격 프로젝트에는 쓰지 않는다. 사용자·비밀번호·파일은 모두 실행 중 만든 가상 값이다.
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, describe, expect, it } from 'vitest';
import { FILE_BUCKET } from '../../../../packages/shared/src/inbox/files';
import { eraseMyAccount } from '../../../../packages/shared/src/inbox/account';
import { runCleanup } from '../../../../supabase/functions/cleanup-storage/cleanup';
import { createPendingFile, createSupabaseTransport, sendFile } from '../files/upload';

const nodeGlobal = globalThis as unknown as {
  process?: { env: Record<string, string | undefined> };
  Buffer: { from(data: ArrayBuffer): unknown };
};
const env = nodeGlobal.process?.env ?? {};
const url = env.DTSYNC_IT_URL ?? '';
const publishableKey = env.DTSYNC_IT_PUBLISHABLE_KEY ?? '';
const secretKey = env.DTSYNC_IT_SECRET_KEY ?? '';
const enabled = Boolean(url && publishableKey && secretKey && url.startsWith('http://127.0.0.1'));
if (env.DTSYNC_IT_REQUIRED === '1' && !enabled) {
  throw new Error('로컬 Supabase 연결 정보가 없어 통합 테스트를 실행할 수 없습니다.');
}

const anonClient = () => createClient(url, publishableKey, { auth: { persistSession: false, autoRefreshToken: false } });
const admin = () => createClient(url, secretKey, { auth: { persistSession: false, autoRefreshToken: false } });

describe.skipIf(!enabled)('계정 삭제 (로컬 Supabase)', () => {
  const userIds: string[] = [];

  async function account(label: string) {
    const email = `it-erase-${label}-${crypto.randomUUID()}@example.test`;
    const password = `pw-${crypto.randomUUID()}`;
    const created = await admin().auth.admin.createUser({ email, password, email_confirm: true });
    if (created.error) throw created.error;
    userIds.push(created.data.user.id);
    return { email, password, id: created.data.user.id };
  }

  async function signIn(email: string, password: string): Promise<SupabaseClient> {
    const client = anonClient();
    const { error } = await client.auth.signInWithPassword({ email, password });
    if (error) throw error;
    return client;
  }

  async function upload(client: SupabaseClient, name: string) {
    const transport = createSupabaseTransport(client, {
      url,
      apiKey: publishableKey,
      resumableInput: async (file) => nodeGlobal.Buffer.from(await file.arrayBuffer()),
    });
    const file = new File([new Uint8Array(512).fill(9)], name, { type: 'application/octet-stream' });
    const done = await sendFile(transport, createPendingFile(file), { sourceLabel: '통합 테스트', signal: new AbortController().signal });
    const { data } = await client.rpc('get_item', { p_id: done.id });
    return data.object_key as string;
  }

  afterAll(async () => {
    // 이미 지운 계정은 오류가 나도 괜찮다.
    for (const id of userIds) await admin().auth.admin.deleteUser(id).catch(() => undefined);
  });

  it('지운 계정은 바로 막히고, 원본은 정리 작업이 지우며, 다른 계정의 같은 이름 파일은 남는다', async () => {
    const a = await account('a');
    const b = await account('b');
    const here = await signIn(a.email, a.password);
    const otherDevice = await signIn(a.email, a.password);
    const bClient = await signIn(b.email, b.password);

    const aKey = await upload(here, '같은 이름.bin');
    const bKey = await upload(bClient, '같은 이름.bin');
    expect(aKey.startsWith(`${a.id}/`)).toBe(true);
    expect((await here.rpc('send_text', { p_request_id: crypto.randomUUID(), p_body: '가상 메모', p_source_label: null })).error).toBeNull();

    const receipt = await eraseMyAccount(here);
    expect(receipt.objects).toBe(1);

    // 열린 다른 기기 세션: 읽으면 비어 있고 쓰기는 거절된다.
    const listed = await otherDevice.rpc('list_items', { p_q: null, p_cursor: null, p_limit: 30 });
    expect(listed.error).toBeNull();
    expect(listed.data.items).toEqual([]);
    const write = await otherDevice.rpc('send_text', { p_request_id: crypto.randomUUID(), p_body: '늦은 메모', p_source_label: null });
    expect(write.error).toBeTruthy();
    expect((await otherDevice.rpc('erase_my_account')).error?.message).toMatch(/ACCOUNT_CLOSED|REAUTH_REQUIRED/);
    // 원본은 정리 작업 전까지 남아 있지만 지운 계정의 토큰으로는 받을 수 없다.
    expect((await otherDevice.storage.from(FILE_BUCKET).download(aKey)).error).toBeTruthy();

    const service = admin();
    const report = await runCleanup({
      async rpc(name, args) {
        const { data, error } = await service.rpc(name, args);
        if (error) throw error;
        return data;
      },
      async remove(keys) {
        const { error } = await service.storage.from(FILE_BUCKET).remove(keys);
        if (error) throw error;
      },
    });
    expect(report.erasedFailed).toEqual([]);
    expect(report.erasedRemoved).toBeGreaterThanOrEqual(1);
    expect((await service.storage.from(FILE_BUCKET).download(aKey)).error).toBeTruthy();
    expect((await service.storage.from(FILE_BUCKET).download(bKey)).error).toBeNull();

    // 같은 비밀번호로 다시 로그인할 수 없다.
    expect((await anonClient().auth.signInWithPassword({ email: a.email, password: a.password })).error).toBeTruthy();
    console.log(`[erasure-evidence] objects=${receipt.objects}, cleanup erasedRemoved=${report.erasedRemoved}, write after erase=${write.error?.code ?? 'error'}`);
  });
});
