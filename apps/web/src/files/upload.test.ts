import { describe, expect, it, vi } from 'vitest';
import type { UploadOptions } from 'tus-js-client';
import { MAX_FILE_BYTES, TUS_THRESHOLD_BYTES, type FileRequest } from '../../../../packages/shared/src/inbox/files';
import type { FinishedFile } from '../../../../packages/shared/src/inbox/types';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createPendingFile, createSupabaseTransport, createTransferSession, sendFile, type FileTransport } from './upload';
import { uploadResumable, type UploadFactory } from './resumable';

const OWNER = '60000000-0000-4000-8000-00000000000a';

/** begin_file·finish_file·Storage를 흉내 내는 가상 서버. 바이트는 메모리에만 둔다. */
function fakeServer() {
  const reservations = new Map<string, { id: string; key: string; size: number; state: 'pending' | 'ready' }>();
  const objects = new Map<string, Uint8Array>();
  let revision = 0;
  const calls = { begin: 0, finish: 0, small: 0, resumable: 0 };
  const faults = { loseFinishResponse: 0, loseUploadResponse: 0, beginError: null as Error | null };

  async function store(key: string, file: Blob) {
    if (objects.has(key)) throw Object.assign(new Error('The resource already exists'), { statusCode: '409' });
    objects.set(key, new Uint8Array(await file.arrayBuffer()));
    if (faults.loseUploadResponse > 0) {
      faults.loseUploadResponse -= 1;
      throw new TypeError('Failed to fetch');
    }
  }

  const transport: FileTransport = {
    async begin(request: FileRequest) {
      calls.begin += 1;
      if (faults.beginError) throw faults.beginError;
      let found = reservations.get(request.requestId);
      if (!found) {
        const id = crypto.randomUUID();
        found = { id, key: `${OWNER}/${id}`, size: request.size, state: 'pending' };
        reservations.set(request.requestId, found);
      }
      return { id: found.id, object_key: found.key, state: found.state };
    },
    async finish(id: string): Promise<FinishedFile> {
      calls.finish += 1;
      const found = [...reservations.values()].find((r) => r.id === id)!;
      const bytes = objects.get(found.key);
      let result: FinishedFile;
      if (found.state === 'ready') result = { id, state: 'ready', revision };
      else if (!bytes) result = { id, state: 'pending', revision: null };
      else if (bytes.byteLength !== found.size) throw new Error('FILE_SIZE_MISMATCH');
      else {
        found.state = 'ready';
        revision += 1;
        result = { id, state: 'ready', revision };
      }
      if (faults.loseFinishResponse > 0) {
        faults.loseFinishResponse -= 1;
        throw new TypeError('Failed to fetch');
      }
      return result;
    },
    async uploadSmall(key, file) {
      calls.small += 1;
      await store(key, file);
    },
    async uploadResumable(key, file, _type, sink) {
      calls.resumable += 1;
      sink.onProgress(Math.floor(file.size / 2), file.size);
      await store(key, file);
    },
    async cancel() {},
  };
  return { transport, calls, faults, objects, reservations };
}

function fakeFile(size: number, name = '가상 자료.bin') {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) bytes[i] = (i * 31 + 7) % 251;
  return new File([bytes], name, { type: 'application/octet-stream' });
}

async function sha256(data: Blob | Uint8Array) {
  const buffer = data instanceof Blob ? await data.arrayBuffer() : new Uint8Array(data).buffer;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

const options = () => ({ sourceLabel: '맥북', signal: new AbortController().signal });

describe('sendFile', () => {
  it('6 MiB까지는 HTTP, 넘으면 TUS로 보내고 20 MiB 파일의 해시가 같다', async () => {
    const server = fakeServer();
    const small = createPendingFile(fakeFile(TUS_THRESHOLD_BYTES));
    const large = createPendingFile(fakeFile(MAX_FILE_BYTES, '스크린샷.png'));
    await expect(sendFile(server.transport, small, options())).resolves.toMatchObject({ state: 'ready', revision: 1 });
    await expect(sendFile(server.transport, large, options())).resolves.toMatchObject({ state: 'ready', revision: 2 });
    expect(server.calls).toMatchObject({ small: 1, resumable: 1 });
    const key = server.reservations.get(large.requestId)!.key;
    expect(await sha256(server.objects.get(key)!)).toBe(await sha256(large.file));
  });

  it('20 MiB를 넘으면 예약 전에 거절한다', async () => {
    const server = fakeServer();
    await expect(sendFile(server.transport, createPendingFile(fakeFile(MAX_FILE_BYTES + 1)), options()))
      .rejects.toThrow('FILE_TOO_LARGE');
    expect(server.calls.begin).toBe(0);
  });

  it('확정 응답만 잃으면 재시도 때 바이트를 다시 보내지 않고 성공을 복구한다', async () => {
    const server = fakeServer();
    const pending = createPendingFile(fakeFile(1024));
    server.faults.loseFinishResponse = 1;
    await expect(sendFile(server.transport, pending, options())).rejects.toThrow('Failed to fetch');
    await expect(sendFile(server.transport, pending, options())).resolves.toMatchObject({ state: 'ready', revision: 1 });
    expect(server.calls.small).toBe(1);
    expect(server.reservations.size).toBe(1);
  });

  it('업로드 응답만 잃어도 같은 예약에서 확정하고 덮어쓰지 않는다', async () => {
    const server = fakeServer();
    const pending = createPendingFile(fakeFile(TUS_THRESHOLD_BYTES + 1));
    server.faults.loseUploadResponse = 1;
    await expect(sendFile(server.transport, pending, options())).rejects.toThrow('Failed to fetch');
    await expect(sendFile(server.transport, pending, options())).resolves.toMatchObject({ state: 'ready' });
    expect(server.calls.resumable).toBe(1);
  });

  it('업로드가 409(이미 있음)로 끝나면 확정으로 넘어간다', async () => {
    const server = fakeServer();
    const pending = createPendingFile(fakeFile(10));
    const first = await server.transport.begin({ requestId: pending.requestId, sourceLabel: null, name: 'x', size: 10, mediaType: null });
    await server.transport.uploadSmall(first.object_key!, pending.file, null, { signal: new AbortController().signal, onProgress: () => {} });
    await expect(sendFile(server.transport, pending, options())).resolves.toMatchObject({ state: 'ready' });
  });

  it('세션이 만료되면 업로드하지 않고 오류를 그대로 알린다', async () => {
    const server = fakeServer();
    server.faults.beginError = Object.assign(new Error('JWT expired'), { code: 'PGRST301' });
    await expect(sendFile(server.transport, createPendingFile(fakeFile(10)), options())).rejects.toThrow('JWT expired');
    expect(server.calls.small + server.calls.resumable).toBe(0);
  });

  it('로그아웃으로 세션을 닫으면 진행 중 전송은 ABORTED로 끝나고 이후 콜백은 오지 않는다', async () => {
    const server = fakeServer();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const onProgress = vi.fn();
    server.transport.uploadSmall = async (_key, _file, _type, sink) => {
      await gate;
      sink.onProgress(5, 10);
    };
    const session = createTransferSession();
    const running = session.run((signal) => sendFile(server.transport, createPendingFile(fakeFile(10)), {
      sourceLabel: null, signal, onProgress,
    }));
    await vi.waitFor(() => expect(onProgress).toHaveBeenCalledWith(0, 10));
    onProgress.mockClear();
    session.close();
    release();
    await expect(running).rejects.toThrow('ABORTED');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onProgress).not.toHaveBeenCalled();
    expect(server.calls.finish).toBe(0);
    await expect(session.run(async () => 'late')).rejects.toThrow('ABORTED');
  });
});

describe('기기 이름과 작은 파일 업로드', () => {
  it('재시도 사이에 기기 이름이 바뀌어도 첫 시도의 이름으로 예약한다', async () => {
    const server = fakeServer();
    const labels: Array<string | null> = [];
    const begin = server.transport.begin;
    server.transport.begin = async (request) => { labels.push(request.sourceLabel); return begin(request); };
    server.faults.loseUploadResponse = 1;
    const pending = createPendingFile(fakeFile(10));
    await expect(sendFile(server.transport, pending, { sourceLabel: '맥북', signal: new AbortController().signal })).rejects.toThrow();
    await sendFile(server.transport, pending, { sourceLabel: '사무실 PC', signal: new AbortController().signal });
    expect(labels).toEqual(['맥북', '맥북']);
  });

  function transportWith(fetchImpl: typeof fetch) {
    const client = { auth: { getSession: async () => ({ data: { session: { access_token: 'fake-user-token' } } }) } };
    return createSupabaseTransport(client as unknown as SupabaseClient, {
      url: 'http://127.0.0.1:56321/', apiKey: 'fake-publishable', fetch: fetchImpl,
    });
  }

  it('작은 파일은 덮어쓰기 없이 예약 경로로 보내고 중단 신호를 요청에 넘긴다', async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const transport = transportWith(async (url, init) => {
      seen.push({ url: String(url), init: init! });
      return new Response('{}', { status: 200 });
    });
    const controller = new AbortController();
    await transport.uploadSmall(`${OWNER}/x`, new Blob(['a']), 'text/plain', { signal: controller.signal, onProgress: () => {} });
    expect(seen[0].url).toBe(`http://127.0.0.1:56321/storage/v1/object/inbox-files/${OWNER}/x`);
    expect(seen[0].init.signal).toBe(controller.signal);
    expect(seen[0].init.headers).toMatchObject({
      apikey: 'fake-publishable', authorization: 'Bearer fake-user-token', 'x-upsert': 'false', 'content-type': 'text/plain',
    });
  });

  it('Storage 오류는 상태 코드를 남겨 409를 구분한다', async () => {
    const transport = transportWith(async () => new Response(JSON.stringify({ statusCode: '409', message: 'The resource already exists' }), { status: 400 }));
    await expect(transport.uploadSmall(`${OWNER}/x`, new Blob(['a']), null, { signal: new AbortController().signal, onProgress: () => {} }))
      .rejects.toMatchObject({ statusCode: 409, message: 'The resource already exists' });
  });
});

describe('uploadResumable', () => {
  function fakeUploadFactory(previous: unknown[] = []) {
    const created: { options: UploadOptions; resumed: unknown; aborted: boolean; started: boolean }[] = [];
    const factory: UploadFactory = (_input, uploadOptions) => {
      const state = { options: uploadOptions, resumed: null as unknown, aborted: false, started: false };
      created.push(state);
      return {
        findPreviousUploads: async () => previous as never,
        resumeFromPreviousUpload: (p) => { state.resumed = p; },
        start: () => { state.started = true; },
        abort: async () => { state.aborted = true; },
      };
    };
    return { factory, created };
  }

  const base = (signal: AbortSignal, onProgress = vi.fn()) => ({
    endpoint: 'http://127.0.0.1:56321/storage/v1/upload/resumable',
    accessToken: async () => 'fake-token',
    apiKey: 'fake-publishable',
    objectKey: `${OWNER}/70000000-0000-4000-8000-000000000001`,
    contentType: 'image/png',
    signal,
    onProgress,
  });

  it('예약 경로를 지문과 메타데이터로 쓰고 이전 업로드를 이어 받는다', async () => {
    const previous = [{ uploadUrl: 'http://example.test/upload/1' }];
    const { factory, created } = fakeUploadFactory(previous);
    const done = uploadResumable(new Uint8Array(1), base(new AbortController().signal), factory);
    await vi.waitFor(() => expect(created[0].started).toBe(true));
    const opts = created[0].options;
    expect(created[0].resumed).toBe(previous[0]);
    expect(await opts.fingerprint!(null as never, opts as never)).toBe(`dtsync-tus:${OWNER}/70000000-0000-4000-8000-000000000001`);
    expect(opts.metadata).toMatchObject({ bucketName: 'inbox-files', objectName: `${OWNER}/70000000-0000-4000-8000-000000000001` });
    expect(opts.headers).toMatchObject({ apikey: 'fake-publishable', 'x-upsert': 'false' });
    expect(opts.chunkSize).toBe(TUS_THRESHOLD_BYTES);
    const setHeader = vi.fn();
    await opts.onBeforeRequest!({ setHeader } as never);
    expect(setHeader).toHaveBeenCalledWith('authorization', 'Bearer fake-token');
    opts.onSuccess!({} as never);
    await expect(done).resolves.toBeUndefined();
  });

  it('중단하면 tus 업로드를 멈추고 뒤늦은 진행률을 버린다', async () => {
    const { factory, created } = fakeUploadFactory();
    const controller = new AbortController();
    const onProgress = vi.fn();
    const done = uploadResumable(new Uint8Array(1), base(controller.signal, onProgress), factory);
    await vi.waitFor(() => expect(created[0].started).toBe(true));
    created[0].options.onProgress!(1, 2);
    controller.abort();
    created[0].options.onProgress!(2, 2);
    await expect(done).rejects.toThrow('ABORTED');
    expect(created[0].aborted).toBe(true);
    expect(onProgress).toHaveBeenCalledTimes(1);
  });
});
