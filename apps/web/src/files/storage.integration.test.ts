// 로컬 Supabase(CI의 `supabase start`)에 실제 Storage API로 요청하는 통합 테스트.
// DTSYNC_IT_URL, DTSYNC_IT_PUBLISHABLE_KEY, DTSYNC_IT_SECRET_KEY가 없으면 건너뛴다.
// 원격 프로젝트에는 쓰지 않는다. 사용자·비밀번호·파일은 모두 실행 중 만든 가상 값이다.
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { PreviousUpload, UrlStorage } from 'tus-js-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FILE_BUCKET, MAX_FILE_BYTES, TUS_THRESHOLD_BYTES, beginFile, downloadFile, finishFile } from '../../../../packages/shared/src/inbox/files';
import { createPendingFile, createSupabaseTransport, sendFile, type FileTransport } from './upload';

// 웹 tsconfig에 Node 타입을 넣지 않으려고 전역에서 읽는다.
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

function memoryUrlStorage(): UrlStorage {
  const entries = new Map<string, PreviousUpload & { urlStorageKey: string }>();
  return {
    async findAllUploads() { return [...entries.values()]; },
    async findUploadsByFingerprint(fingerprint) {
      return [...entries.values()].filter((entry) => entry.urlStorageKey.startsWith(`${fingerprint}::`));
    },
    async removeUpload(key) { entries.delete(key); },
    async addUpload(fingerprint, upload) {
      const key = `${fingerprint}::${entries.size}`;
      entries.set(key, { ...upload, urlStorageKey: key });
      return key;
    },
  };
}

function fakeFile(size: number, name: string, seed = 7) {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) bytes[i] = (i * 31 + seed) % 251;
  return new File([bytes], name, { type: 'application/octet-stream' });
}

async function sha256(blob: Blob) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

const evidence: string[] = [];
const note = (line: string) => { evidence.push(line); };

describe.skipIf(!enabled)('실제 Storage API (로컬 Supabase)', () => {
  let a: SupabaseClient;
  let b: SupabaseClient;
  let aId = '';
  const admin = () => createClient(url, secretKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const userIds: string[] = [];

  async function signedIn(label: string) {
    const email = `it-${label}-${crypto.randomUUID()}@example.test`;
    const password = `pw-${crypto.randomUUID()}`;
    const created = await admin().auth.admin.createUser({ email, password, email_confirm: true });
    if (created.error) throw created.error;
    userIds.push(created.data.user.id);
    const client = createClient(url, publishableKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { error } = await client.auth.signInWithPassword({ email, password });
    if (error) throw error;
    return { client, id: created.data.user.id };
  }

  const transportFor = (client: SupabaseClient, urlStorage = memoryUrlStorage()): FileTransport => createSupabaseTransport(client, {
    url,
    apiKey: publishableKey,
    urlStorage,
    resumableInput: async (file) => nodeGlobal.Buffer.from(await file.arrayBuffer()),
  });
  const run = () => ({ sourceLabel: '통합 테스트', signal: new AbortController().signal });

  beforeAll(async () => {
    const userA = await signedIn('a');
    const userB = await signedIn('b');
    a = userA.client;
    b = userB.client;
    aId = userA.id;
  });

  afterAll(async () => {
    for (const id of userIds) await admin().auth.admin.deleteUser(id);
    if (evidence.length) console.log(['[storage-evidence]', ...evidence].join('\n'));
  });

  it('작은 파일을 HTTP로 올리고 원래 이름과 같은 해시로 내려받는다', async () => {
    const pending = createPendingFile(fakeFile(1024, '가상 메모.txt'));
    const done = await sendFile(transportFor(a), pending, run());
    expect(done.state).toBe('ready');
    const { data: detail } = await a.rpc('get_item', { p_id: done.id });
    const downloaded = await downloadFile(a, detail);
    expect(downloaded.name).toBe('가상 메모.txt');
    expect(await sha256(downloaded.blob)).toBe(await sha256(pending.file));
    note(`small http 1024B sha256 match name=${downloaded.name}`);
  });

  it('20 MiB 파일을 TUS로 보내다 중단하고 이어 보낸 뒤 해시가 같다', async () => {
    const storage = memoryUrlStorage();
    const pending = createPendingFile(fakeFile(MAX_FILE_BYTES, '가상 스크린샷.png', 11));
    const controller = new AbortController();
    let stoppedAt = 0;
    await expect(sendFile(transportFor(a, storage), pending, {
      ...run(),
      signal: controller.signal,
      onProgress: (sent) => {
        if (sent >= TUS_THRESHOLD_BYTES && !controller.signal.aborted) {
          stoppedAt = sent;
          controller.abort();
        }
      },
    })).rejects.toThrow('ABORTED');
    expect(stoppedAt).toBeGreaterThan(0);

    let resumedFrom = -1;
    const base = transportFor(a, storage);
    const watching: FileTransport = {
      ...base,
      uploadResumable: (key, file, type, sink) => base.uploadResumable(key, file, type, {
        signal: sink.signal,
        onProgress: (sent, total) => {
          if (resumedFrom < 0) resumedFrom = sent;
          sink.onProgress(sent, total);
        },
      }),
    };
    // 재시도 사이에 업로드 잠금이 풀릴 시간을 둔다.
    let done = null;
    for (let attempt = 0; attempt < 5 && !done; attempt += 1) {
      try {
        done = await sendFile(watching, pending, run());
      } catch (error) {
        if (attempt === 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
    expect(done?.state).toBe('ready');
    expect(resumedFrom).toBeGreaterThan(0);
    const { data: detail } = await a.rpc('get_item', { p_id: done!.id });
    const downloaded = await downloadFile(a, detail);
    expect(downloaded.blob.size).toBe(MAX_FILE_BYTES);
    expect(await sha256(downloaded.blob)).toBe(await sha256(pending.file));
    note(`tus 20MiB stopped at ${stoppedAt}B, resumed at ${resumedFrom}B, sha256 match`);
  }, 120_000);

  it('확정 응답만 잃어도 바이트를 다시 보내지 않고 복구한다', async () => {
    const base = transportFor(a);
    let uploads = 0;
    let loseFinish = true;
    const flaky: FileTransport = {
      ...base,
      uploadSmall: async (...args) => { uploads += 1; return base.uploadSmall(...args); },
      finish: async (id) => {
        const result = await base.finish(id);
        if (loseFinish) { loseFinish = false; throw new TypeError('Failed to fetch'); }
        return result;
      },
    };
    const pending = createPendingFile(fakeFile(2048, '응답 유실.bin'));
    await expect(sendFile(flaky, pending, run())).rejects.toThrow('Failed to fetch');
    await expect(sendFile(flaky, pending, run())).resolves.toMatchObject({ state: 'ready' });
    expect(uploads).toBe(1);
    note('lost finish response recovered with 1 upload');
  });

  it('다른 계정·잘못된 경로·덮어쓰기·크기 불일치·상한 초과·삭제 후 읽기를 거절한다', async () => {
    const pending = createPendingFile(fakeFile(512, 'A의 파일.bin'));
    const done = await sendFile(transportFor(a), pending, run());
    const { data: detail } = await a.rpc('get_item', { p_id: done.id });
    const key = detail.object_key as string;
    const bucketA = a.storage.from(FILE_BUCKET);
    const bucketB = b.storage.from(FILE_BUCKET);

    const bRead = await bucketB.download(key);
    expect(bRead.error).toBeTruthy();
    await expect(downloadFile(b, detail)).rejects.toThrow('NOT_FOUND');
    const bWrite = await bucketB.upload(`${aId}/${crypto.randomUUID()}`, new Blob(['x']));
    expect(bWrite.error).toBeTruthy();
    const bFinish = await b.rpc('finish_file', { p_id: done.id });
    expect(bFinish.error?.message).toBe('NOT_FOUND');

    const wrongPath = await bucketA.upload(`${aId}/${crypto.randomUUID()}`, new Blob(['x']));
    expect(wrongPath.error).toBeTruthy();
    const again = await bucketA.upload(key, new Blob(['다른 내용']), { upsert: false });
    expect(again.error).toBeTruthy();
    const upsert = await bucketA.upload(key, new Blob(['다른 내용']), { upsert: true });
    expect(upsert.error).toBeTruthy();
    expect(await sha256((await downloadFile(a, detail)).blob)).toBe(await sha256(pending.file));

    const mismatch = await beginFile(a, { requestId: crypto.randomUUID(), sourceLabel: null, name: '크기.bin', size: 100, mediaType: null });
    expect((await bucketA.upload(mismatch.object_key!, new Blob([new Uint8Array(50)]))).error).toBeNull();
    await expect(finishFile(a, mismatch.id)).rejects.toMatchObject({ message: 'FILE_SIZE_MISMATCH' });

    const limit = await beginFile(a, { requestId: crypto.randomUUID(), sourceLabel: null, name: '경계.bin', size: MAX_FILE_BYTES, mediaType: null });
    const tooBig = await bucketA.upload(limit.object_key!, new Blob([new Uint8Array(MAX_FILE_BYTES + 1)]));
    expect(tooBig.error).toBeTruthy();
    await expect(finishFile(a, limit.id)).resolves.toMatchObject({ state: 'pending' });

    await a.rpc('delete_item', { p_id: done.id });
    expect((await bucketA.download(key)).error).toBeTruthy();
    note([
      `B read=${(bRead.error as { statusCode?: string })?.statusCode ?? 'error'}`,
      `B write=${(bWrite.error as { statusCode?: string })?.statusCode ?? 'error'}`,
      `wrong path=${(wrongPath.error as { statusCode?: string })?.statusCode ?? 'error'}`,
      `overwrite=${(again.error as { statusCode?: string })?.statusCode ?? 'error'}`,
      `upsert=${(upsert.error as { statusCode?: string })?.statusCode ?? 'error'}`,
      `over limit=${(tooBig.error as { statusCode?: string })?.statusCode ?? 'error'}`,
      'size mismatch=FILE_SIZE_MISMATCH, read after delete rejected',
    ].join(', '));
  }, 60_000);

  it('받기 허가 없이는 소유자도 직접 읽거나 서명 주소를 만들지 못하고, 그만둔 예약은 공간을 돌려준다', async () => {
    const pending = createPendingFile(fakeFile(700, '허가 확인.bin'));
    const done = await sendFile(transportFor(a), pending, run());
    const { data: detail } = await a.rpc('get_item', { p_id: done.id });
    const key = detail.object_key as string;
    const bucketA = a.storage.from(FILE_BUCKET);

    const direct = await bucketA.download(key);
    expect(direct.error).toBeTruthy();
    const signedBefore = await bucketA.createSignedUrl(key, 60);
    expect(signedBefore.error).toBeTruthy();
    const before = (await a.rpc('get_usage')).data;
    expect(await sha256((await downloadFile(a, detail)).blob)).toBe(await sha256(pending.file));
    const after = (await a.rpc('get_usage')).data;
    expect(after.download.used - before.download.used).toBe(700);
    expect((await bucketA.download(key)).error).toBeNull();

    const reservation = await beginFile(a, { requestId: crypto.randomUUID(), sourceLabel: null, name: '그만둘 파일.bin', size: 4096, mediaType: null });
    const reserved = (await a.rpc('get_usage')).data.storage.used;
    await transportFor(a).cancel(reservation.id);
    const released = (await a.rpc('get_usage')).data.storage.used;
    expect(reserved - released).toBe(4096);
    const lateUpload = await bucketA.upload(reservation.object_key!, new Blob([new Uint8Array(4096)]));
    expect(lateUpload.error).toBeTruthy();
    note([
      `direct read without grant=${(direct.error as { statusCode?: string })?.statusCode ?? 'error'}`,
      `signed url without grant=${(signedBefore.error as { statusCode?: string })?.statusCode ?? 'error'}`,
      `download counted=${after.download.used - before.download.used}B`,
      `cancel released=${reserved - released}B, late upload=${(lateUpload.error as { statusCode?: string })?.statusCode ?? 'error'}`,
    ].join(', '));
  });
});
