// 로컬 Supabase(CI의 `supabase start`)에서 복구 연습을 하는 통합 테스트(PR-25).
// "백업"을 뜬 뒤 한 계정이 탈퇴하고, DB 행과 파일을 백업 시점으로 되돌린 다음, 따로 보관한 삭제 장부를 다시 적용한다.
// 탈퇴가 다시 적용되는지, 남은 계정의 파일 해시가 그대로인지, 걸린 시간을 남긴다.
// DTSYNC_IT_URL, DTSYNC_IT_PUBLISHABLE_KEY, DTSYNC_IT_SECRET_KEY와 로컬 DB_URL이 없으면 건너뛴다.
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
const dbUrl = env.DB_URL ?? '';
const localDb = (() => { try { return new URL(dbUrl).hostname === '127.0.0.1'; } catch { return false; } })();
const enabled = Boolean(url && publishableKey && secretKey && url.startsWith('http://127.0.0.1') && localDb);
if (env.DTSYNC_IT_REQUIRED === '1' && !enabled) {
  throw new Error('로컬 Supabase 연결 정보가 없어 복구 연습을 실행할 수 없습니다.');
}

const anonClient = () => createClient(url, publishableKey, { auth: { persistSession: false, autoRefreshToken: false } });
const admin = () => createClient(url, secretKey, { auth: { persistSession: false, autoRefreshToken: false } });

type ExecFileSync = (file: string, args: string[], options: { encoding: 'utf8' }) => string;
async function psql(sql: string): Promise<string> {
  const childProcess = 'node:child_process';
  const { execFileSync } = await import(/* @vite-ignore */ childProcess) as { execFileSync: ExecFileSync };
  return execFileSync('psql', [dbUrl, '-v', 'ON_ERROR_STOP=1', '-qtAX', '-c', sql], { encoding: 'utf8' }).trim();
}

type CreateHash = (algorithm: string) => { update(data: Uint8Array | string): { digest(encoding: 'hex'): string } };
async function sha256(data: ArrayBuffer | string): Promise<string> {
  const nodeCrypto = 'node:crypto';
  const { createHash } = await import(/* @vite-ignore */ nodeCrypto) as { createHash: CreateHash };
  return createHash('sha256').update(typeof data === 'string' ? data : new Uint8Array(data)).digest('hex');
}

/** 백업 표에 있는 행을 원래 표에 되돌린다. 생성 열은 빼고, 이미 있는 행은 그대로 둔다. */
const restoreRows = (target: string, backup: string) => `
do $$
declare cols text;
begin
  select string_agg(quote_ident(column_name), ', ' order by ordinal_position) into cols
  from information_schema.columns
  where table_schema = split_part('${target}', '.', 1) and table_name = split_part('${target}', '.', 2)
    and is_generated = 'NEVER' and generation_expression is null
    and column_name in (select column_name from information_schema.columns
      where table_schema = split_part('${backup}', '.', 1) and table_name = split_part('${backup}', '.', 2));
  execute format('insert into %s (%s) select %s from %s on conflict do nothing', '${target}', cols, cols, '${backup}');
end;
$$;`;

describe.skipIf(!enabled)('복구 연습 (로컬 Supabase)', () => {
  const userIds: string[] = [];
  const drill = `restore_drill_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;

  async function account(label: string) {
    const email = `it-restore-${label}-${crypto.randomUUID()}@example.test`;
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

  async function upload(client: SupabaseClient, name: string, fill: number) {
    const transport = createSupabaseTransport(client, {
      url,
      apiKey: publishableKey,
      resumableInput: async (file) => nodeGlobal.Buffer.from(await file.arrayBuffer()),
    });
    const file = new File([new Uint8Array(4096).map((_, i) => (i * fill) % 251)], name, { type: 'application/octet-stream' });
    const done = await sendFile(transport, createPendingFile(file), { sourceLabel: '복구 연습', signal: new AbortController().signal });
    const { data } = await client.rpc('get_item', { p_id: done.id });
    return data.object_key as string;
  }

  const cleanupDeps = {
    async rpc(name: string, args: Record<string, unknown>) {
      const { data, error } = await admin().rpc(name, args);
      if (error) throw error;
      return data;
    },
    async remove(keys: string[]) {
      const { error } = await admin().storage.from(FILE_BUCKET).remove(keys);
      if (error) throw error;
    },
  };

  afterAll(async () => {
    if (enabled) await psql(`drop schema if exists ${drill} cascade`).catch(() => undefined);
    for (const id of userIds) await admin().auth.admin.deleteUser(id).catch(() => undefined);
  });

  it('백업 뒤 탈퇴한 계정은 복구 후 장부를 다시 적용하면 다시 지워지고, 남은 계정의 파일 해시는 그대로다', async () => {
    const a = await account('a');
    const b = await account('b');
    const aClient = await signIn(a.email, a.password);
    const bClient = await signIn(b.email, b.password);
    const aKey = await upload(aClient, '가상 계약서.bin', 7);
    const bKey = await upload(bClient, '가상 사진.bin', 13);
    const service = admin();
    const ids = `('${a.id}', '${b.id}')`;

    // 1. 백업: 두 계정의 DB 행을 따로 떠 두고, 파일 원본과 해시를 기록한다.
    await psql(`
      create schema ${drill};
      create table ${drill}.users as select * from auth.users where id in ${ids};
      create table ${drill}.identities as select * from auth.identities where user_id in ${ids};
      create table ${drill}.items as select * from public.items where owner_id in ${ids};
      create table ${drill}.inbox_versions as select * from public.inbox_versions where owner_id in ${ids};`);
    const backupFiles = new Map<string, { bytes: ArrayBuffer; hash: string }>();
    for (const key of [aKey, bKey]) {
      const { data, error } = await service.storage.from(FILE_BUCKET).download(key);
      if (error || !data) throw error ?? new Error('백업 파일을 받지 못했습니다.');
      const bytes = await data.arrayBuffer();
      backupFiles.set(key, { bytes, hash: await sha256(bytes) });
    }

    // 2. 백업 뒤 A가 탈퇴하고, 정리 작업이 원본을 지운다. 운영자는 장부를 백업과 따로 내보내 둔다.
    expect((await eraseMyAccount(aClient)).objects).toBe(1);
    const first = await runCleanup(cleanupDeps);
    expect(first.erasedFailed).toEqual([]);
    expect((await service.storage.from(FILE_BUCKET).download(aKey)).error).toBeTruthy();
    const ledger = await service.rpc('export_erasure_ledger', {});
    expect(ledger.error).toBeNull();
    const kept = (ledger.data as { subject_hash: string }[]).map(entry => entry.subject_hash);
    const subject = await sha256(`dtsync-erasure:${a.id}`);
    expect(kept).toContain(subject);

    // 3. 복구: DB 행과 파일을 백업 시점으로 되돌린다. 복구한 DB의 장부는 백업 시점이라 A의 해시가 없다.
    const started = performance.now();
    await psql(`
      delete from private.erasure_ledger where subject_hash = '${subject}';
      ${restoreRows('auth.users', `${drill}.users`)}
      ${restoreRows('auth.identities', `${drill}.identities`)}
      ${restoreRows('public.items', `${drill}.items`)}
      ${restoreRows('public.inbox_versions', `${drill}.inbox_versions`)}`);
    for (const [key, file] of backupFiles) {
      const { error } = await service.storage.from(FILE_BUCKET)
        .upload(key, new Uint8Array(file.bytes), { upsert: true, contentType: 'application/octet-stream' });
      if (error) throw error;
    }
    const restored = performance.now();
    // 장부를 다시 적용하기 전에는 A가 되살아나 있다. 이것이 장부가 필요한 이유다.
    expect(await psql(`select count(*) from auth.users where id = '${a.id}'`)).toBe('1');
    expect(await psql(`select count(*) from public.items where owner_id = '${a.id}'`)).toBe('1');

    // 4. 따로 보관한 장부를 다시 적용하고 정리 작업을 돌린다.
    const replay = await service.rpc('replay_erasures', { p_subject_hashes: kept });
    expect(replay.error).toBeNull();
    expect(replay.data).toBe(1);
    const second = await runCleanup(cleanupDeps);
    expect(second.erasedFailed).toEqual([]);
    const finished = performance.now();

    expect(await psql(`select count(*) from auth.users where id = '${a.id}'`)).toBe('0');
    expect(await psql(`select count(*) from public.items where owner_id = '${a.id}'`)).toBe('0');
    expect((await service.storage.from(FILE_BUCKET).download(aKey)).error).toBeTruthy();
    expect((await anonClient().auth.signInWithPassword({ email: a.email, password: a.password })).error).toBeTruthy();

    // B는 복구 전과 같다. 목록·로그인·파일 해시를 확인한다.
    const bAgain = await signIn(b.email, b.password);
    const listed = await bAgain.rpc('list_items', { p_q: null, p_cursor: null, p_limit: 30 });
    expect(listed.error).toBeNull();
    expect(listed.data.items).toHaveLength(1);
    // 받기 전에 허가를 받는다(PR-23). 실제 앱과 같은 경로다.
    expect((await bAgain.rpc('authorize_download', { p_id: listed.data.items[0].id })).error).toBeNull();
    const { data: bFile, error: bError } = await bAgain.storage.from(FILE_BUCKET).download(bKey);
    expect(bError).toBeNull();
    const bHash = await sha256(await bFile!.arrayBuffer());
    expect(bHash).toBe(backupFiles.get(bKey)!.hash);

    // 다시 적용해도 더 지우지 않는다.
    expect((await service.rpc('replay_erasures', { p_subject_hashes: kept })).data).toBe(0);
    console.log(`[restore-evidence] files=${backupFiles.size}, b sha256=${bHash.slice(0, 16)}…(일치), `
      + `restore=${Math.round(restored - started)}ms, replay+cleanup=${Math.round(finished - restored)}ms, `
      + `replayed=${replay.data}, cleanup erasedRemoved=${second.erasedRemoved}`);
  });
});
