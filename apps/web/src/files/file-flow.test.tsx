// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { Inbox } from '../inbox/Inbox';
import type { FileTransport } from './upload';
import type { FileRequest } from '../../../../packages/shared/src/inbox/files';

// 받기 한도가 다시 채워지는 시각을 서울 시간으로 확인한다.
(globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env.TZ = 'Asia/Seoul';

const OWNER = '80000000-0000-4000-8000-00000000000a';

/** 가상 서버: 목록·상세·다운로드와 파일 전송을 메모리에서 흉내 낸다. */
function fakeWorld() {
  const files: Array<{ id: string; name: string; bytes: Uint8Array; requestId: string; ready: boolean }> = [];
  const begins: FileRequest[] = [];
  const uploads: string[] = [];
  const failures = { upload: 0, storageLimit: false, downloadLimit: false };
  const cancels: string[] = [];
  const authorized: string[] = [];
  let release: (() => void) | null = null;
  let hold = false;
  const signals: AbortSignal[] = [];

  const transport: FileTransport = {
    async begin(request) {
      begins.push(request);
      if (failures.storageLimit) {
        throw Object.assign(new Error('STORAGE_LIMIT'), { details: JSON.stringify({ used: 1073740800, limit: 1073741824, requested: 7 }) });
      }
      let row = files.find(file => file.requestId === request.requestId);
      if (!row) {
        row = { id: crypto.randomUUID(), name: request.name, bytes: new Uint8Array(), requestId: request.requestId, ready: false };
        files.push(row);
      }
      return { id: row.id, object_key: `${OWNER}/${row.id}`, state: row.ready ? 'ready' : 'pending' };
    },
    async finish(id) {
      const row = files.find(file => file.id === id)!;
      if (row.bytes.byteLength === 0) return { id, state: 'pending', revision: null };
      row.ready = true;
      return { id, state: 'ready', revision: files.filter(file => file.ready).length };
    },
    async uploadSmall(key, file, _type, sink) {
      signals.push(sink.signal);
      uploads.push(key);
      sink.onProgress(Math.floor(file.size / 2), file.size);
      if (hold) await new Promise<void>(resolve => { release = resolve; });
      if (failures.upload > 0) { failures.upload -= 1; throw new TypeError('Failed to fetch'); }
      files.find(row => key.endsWith(row.id))!.bytes = new Uint8Array(await file.arrayBuffer());
    },
    async uploadResumable() { throw new Error('not used'); },
    async cancel(id) {
      cancels.push(id);
      const index = files.findIndex(file => file.id === id && !file.ready);
      if (index >= 0) files.splice(index, 1);
    },
  };

  const download = vi.fn(async (key: string) => {
    const row = files.find(file => key.endsWith(file.id) && file.ready);
    return row ? { data: new Blob([row.bytes.slice()]), error: null } : { data: null, error: { statusCode: '404', message: 'not found' } };
  });
  const client = {
    rpc: vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === 'list_items') {
        return { data: { items: files.filter(file => file.ready).map(file => ({
          id: file.id, kind: 'file', title: file.name, preview: null, source_label: '맥북',
          ready_at: '2026-12-12T00:00:00Z', stored_bytes: file.bytes.byteLength,
        })), next_cursor: null, revision: 1 }, error: null };
      }
      if (name === 'get_item') {
        const row = files.find(file => file.id === args.p_id)!;
        return { data: { id: row.id, kind: 'file', title: row.name, body: null, source_label: '맥북', ready_at: '2026-12-12T00:00:00Z',
          original_name: row.name, object_key: `${OWNER}/${row.id}`, media_type: null, stored_bytes: row.bytes.byteLength }, error: null };
      }
      if (name === 'authorize_download') {
        if (failures.downloadLimit) {
          return { data: null, error: { message: 'DOWNLOAD_LIMIT', code: 'P0001',
            details: JSON.stringify({ used: 2147483000, limit: 2147483648, requested: 7, resets_at: '2026-12-13T00:00:00+00:00' }) } };
        }
        authorized.push(args.p_id as string);
        return { data: { id: args.p_id, counted: true }, error: null };
      }
      return { data: null, error: null };
    }),
    storage: { from: () => ({ download }) },
  };
  return {
    client: client as unknown as SupabaseClient, transport, begins, uploads, failures, files, download, signals, cancels, authorized,
    holdUploads() { hold = true; },
    release() { release?.(); },
  };
}

function zip(name = '한글 이름 보고서 최종.zip') {
  return new File([new Uint8Array([80, 75, 3, 4, 1, 2, 3])], name, { type: 'application/zip' });
}

const sendFileButton = () => screen.getByRole('button', { name: /파일 전송|다시 전송|전송 중/ });

let created: Blob[] = [];
let clicked: Array<{ href: string; download: string }> = [];

beforeEach(() => {
  created = [];
  clicked = [];
  vi.stubGlobal('URL', Object.assign(Object.create(URL), URL, {
    createObjectURL: (blob: Blob) => { created.push(blob); return `blob:fake/${created.length}`; },
    revokeObjectURL: () => {},
  }));
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    clicked.push({ href: this.href, download: this.download });
  });
});

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('파일 보내기와 내려받기', () => {
  it('한글·공백 이름 ZIP을 끌어 놓으면 이름과 크기를 보여 주고, 실패 후 같은 요청으로 다시 보낸다', async () => {
    const world = fakeWorld();
    world.failures.upload = 1;
    render(<Inbox client={world.client} sourceLabel="맥북" transport={world.transport} />);
    fireEvent.drop(screen.getByTestId('file-drop'), { dataTransfer: { files: [zip()] } });
    expect(screen.getByText('한글 이름 보고서 최종.zip')).toBeTruthy();
    expect(screen.getByText('7 B')).toBeTruthy();
    expect(world.begins).toHaveLength(0);

    fireEvent.click(sendFileButton());
    await screen.findByText('요청을 처리하지 못했습니다. 연결을 확인하고 다시 시도해 주세요.');
    expect(screen.queryByText('저장했습니다.')).toBeNull();
    expect(sendFileButton().textContent).toBe('다시 전송');

    fireEvent.click(sendFileButton());
    await screen.findByText('저장했습니다.');
    expect(world.begins).toHaveLength(2);
    expect(world.begins[0].requestId).toBe(world.begins[1].requestId);
    expect(world.begins[1]).toMatchObject({ name: '한글 이름 보고서 최종.zip', size: 7, sourceLabel: '맥북' });
    expect(world.files).toHaveLength(1);
    await screen.findByRole('button', { name: '내려받기' });
    expect(screen.queryByText('한글 이름 보고서 최종.zip', { selector: '.file-picked strong' })).toBeNull();
  });

  it('여러 파일이나 20 MiB 초과 파일은 보내기 전에 이유를 보여 준다', async () => {
    const world = fakeWorld();
    render(<Inbox client={world.client} sourceLabel={null} transport={world.transport} />);
    fireEvent.change(screen.getByLabelText('파일 선택'), { target: { files: [zip('a.zip'), zip('b.zip')] } });
    expect(screen.getByRole('alert').textContent).toBe('한 번에 파일 하나만 보낼 수 있습니다.');
    expect(screen.queryByRole('button', { name: '파일 전송' })).toBeNull();

    const big = zip('큰 파일.zip');
    Object.defineProperty(big, 'size', { value: 20 * 1024 * 1024 + 1 });
    fireEvent.change(screen.getByLabelText('파일 선택'), { target: { files: [big] } });
    expect(screen.getByRole('alert').textContent).toContain('20 MiB까지');
    expect(screen.queryByRole('button', { name: '파일 전송' })).toBeNull();
    expect(world.begins).toHaveLength(0);
  });

  it('스크린샷 붙여넣기는 이미지 미리보기를 만들고, 텍스트 붙여넣기는 기존 입력을 그대로 둔다', async () => {
    const world = fakeWorld();
    render(<Inbox client={world.client} sourceLabel={null} transport={world.transport} />);
    const textarea = screen.getByLabelText('텍스트 보내기');

    const textPaste = fireEvent.paste(textarea, { clipboardData: { files: [], items: [{ kind: 'string', getAsFile: () => null }] } });
    expect(textPaste).toBe(true);
    expect(screen.queryByAltText('보낼 이미지 미리보기')).toBeNull();

    const shot = new File([new Uint8Array([137, 80, 78, 71])], 'image.png', { type: 'image/png' });
    const imagePaste = fireEvent.paste(textarea, { clipboardData: { files: [], items: [{ kind: 'file', getAsFile: () => shot }] } });
    expect(imagePaste).toBe(false);
    expect(await screen.findByAltText('보낼 이미지 미리보기')).toBeTruthy();
    expect(screen.getByText(/^스크린샷 .*\.png$/)).toBeTruthy();
    fireEvent.click(sendFileButton());
    await screen.findByText('저장했습니다.');
    expect(world.begins[0].name).toMatch(/^스크린샷 .*\.png$/);
    expect(world.begins[0].mediaType).toBe('image/png');
  });

  it('내려받기는 원래 이름과 같은 바이트로 저장한다', async () => {
    const world = fakeWorld();
    render(<Inbox client={world.client} sourceLabel={null} transport={world.transport} />);
    const original = zip();
    fireEvent.drop(screen.getByTestId('file-drop'), { dataTransfer: { files: [original] } });
    fireEvent.click(sendFileButton());
    fireEvent.click(await screen.findByRole('button', { name: '내려받기' }));
    await waitFor(() => expect(clicked).toHaveLength(1));
    expect(clicked[0].download).toBe('한글 이름 보고서 최종.zip');
    const saved = created.at(-1)!;
    expect(new Uint8Array(await saved.arrayBuffer())).toEqual(new Uint8Array(await original.arrayBuffer()));
  });

  it('보내는 중에 화면이 사라지면(로그아웃) 전송을 멈추고 저장 알림을 띄우지 않는다', async () => {
    const world = fakeWorld();
    world.holdUploads();
    const view = render(<Inbox client={world.client} sourceLabel={null} transport={world.transport} />);
    fireEvent.drop(screen.getByTestId('file-drop'), { dataTransfer: { files: [zip()] } });
    fireEvent.click(sendFileButton());
    await screen.findByText("전송 중… 42%");
    view.unmount();
    expect(world.signals[0].aborted).toBe(true);
    world.release();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(world.files.every(file => !file.ready)).toBe(true);
  });
  it('끌어 놓거나 고른 image.png는 원래 이름을 지키고, 다음 전송을 시작하면 지난 저장 알림을 지운다', async () => {
    const world = fakeWorld();
    render(<Inbox client={world.client} sourceLabel={null} transport={world.transport} />);
    fireEvent.drop(screen.getByTestId('file-drop'), { dataTransfer: { files: [new File([new Uint8Array([1, 2, 3])], 'image.png', { type: 'image/png' })] } });
    expect(screen.getByText('image.png')).toBeTruthy();
    fireEvent.click(sendFileButton());
    await screen.findByText('저장했습니다.');
    expect(world.begins[0].name).toBe('image.png');

    world.failures.upload = 1;
    fireEvent.change(screen.getByLabelText('파일 선택'), { target: { files: [zip()] } });
    expect(screen.queryByText('저장했습니다.')).toBeNull();
    fireEvent.click(sendFileButton());
    await screen.findByText('요청을 처리하지 못했습니다. 연결을 확인하고 다시 시도해 주세요.');
    expect(screen.queryByText('저장했습니다.')).toBeNull();
  });

  it('보내지 못한 파일을 취소하거나 다른 파일로 바꾸면 예약을 돌려주고, 보낸 파일은 돌려주지 않는다', async () => {
    const world = fakeWorld();
    world.failures.upload = 1;
    render(<Inbox client={world.client} sourceLabel={null} transport={world.transport} />);
    fireEvent.drop(screen.getByTestId('file-drop'), { dataTransfer: { files: [zip('첫 파일.zip')] } });
    fireEvent.click(sendFileButton());
    await screen.findByText('요청을 처리하지 못했습니다. 연결을 확인하고 다시 시도해 주세요.');
    const first = world.files[0].id;
    fireEvent.click(screen.getByRole('button', { name: '취소' }));
    await waitFor(() => expect(world.cancels).toEqual([first]));
    expect(screen.queryByText('요청을 처리하지 못했습니다. 연결을 확인하고 다시 시도해 주세요.')).toBeNull();

    world.failures.upload = 1;
    fireEvent.drop(screen.getByTestId('file-drop'), { dataTransfer: { files: [zip('둘째 파일.zip')] } });
    fireEvent.click(sendFileButton());
    await screen.findByText('요청을 처리하지 못했습니다. 연결을 확인하고 다시 시도해 주세요.');
    const second = world.files.find(file => file.name === '둘째 파일.zip')!.id;
    fireEvent.drop(screen.getByTestId('file-drop'), { dataTransfer: { files: [zip('셋째 파일.zip')] } });
    await waitFor(() => expect(world.cancels).toEqual([first, second]));

    fireEvent.click(sendFileButton());
    await screen.findByText('저장했습니다.');
    fireEvent.drop(screen.getByTestId('file-drop'), { dataTransfer: { files: [zip('넷째 파일.zip')] } });
    fireEvent.click(screen.getByRole('button', { name: '취소' }));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(world.cancels).toEqual([first, second]);
    expect(world.files.filter(file => file.ready).map(file => file.name)).toEqual(['셋째 파일.zip']);
  });

  it('저장 공간이 모자라면 남은 양을 알려 주고 예약하지 않는다', async () => {
    const world = fakeWorld();
    world.failures.storageLimit = true;
    render(<Inbox client={world.client} sourceLabel={null} transport={world.transport} />);
    fireEvent.drop(screen.getByTestId('file-drop'), { dataTransfer: { files: [zip()] } });
    fireEvent.click(sendFileButton());
    expect((await screen.findByText(/저장 공간이/)).textContent)
      .toBe('저장 공간이 1 KiB만 남아 보낼 수 없습니다. 지난 항목을 지운 뒤 다시 보내 주세요.');
    expect(world.files).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: '취소' }));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(world.cancels).toEqual([]);
  });

  it('받기는 허가를 먼저 받고, 하루 받기 한도를 다 쓰면 이유와 다시 받을 수 있는 시각을 보여 준다', async () => {
    const world = fakeWorld();
    render(<Inbox client={world.client} sourceLabel={null} transport={world.transport} />);
    fireEvent.drop(screen.getByTestId('file-drop'), { dataTransfer: { files: [zip()] } });
    fireEvent.click(sendFileButton());
    fireEvent.click(await screen.findByRole('button', { name: '내려받기' }));
    await waitFor(() => expect(clicked).toHaveLength(1));
    expect(world.authorized).toEqual([world.files[0].id]);

    world.failures.downloadLimit = true;
    fireEvent.click(screen.getByRole('button', { name: '내려받기' }));
    // 시험 시간대는 서울이다. 하루 경계(UTC 0시)는 서울 09:00으로 보인다.
    expect((await screen.findByText(/오늘 받을 수 있는 양/)).textContent)
      .toBe('오늘 받을 수 있는 양을 다 썼습니다. 12월 13일 09:00부터 다시 받을 수 있습니다.');
    expect(world.download).toHaveBeenCalledTimes(1);
    expect(clicked).toHaveLength(1);
  });
});
