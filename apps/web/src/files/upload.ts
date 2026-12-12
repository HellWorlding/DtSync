import type { SupabaseClient } from '@supabase/supabase-js';
import {
  FILE_BUCKET, MAX_FILE_BYTES, TUS_THRESHOLD_BYTES,
  beginFile, finishFile, isDuplicateObjectError,
  type FileRequest,
} from '../../../../packages/shared/src/inbox/files';
import { cancelFile } from '../../../../packages/shared/src/inbox/usage';
import type { FileReservation, FinishedFile } from '../../../../packages/shared/src/inbox/types';
import type { UrlStorage } from 'tus-js-client';
import { uploadResumable } from './resumable';

export interface ByteSink {
  signal: AbortSignal;
  onProgress: (sent: number, total: number) => void;
}

/** 서버와 저장소에 닿는 부분. 테스트는 가짜를 넣는다. */
export interface FileTransport {
  begin(request: FileRequest): Promise<FileReservation>;
  finish(id: string): Promise<FinishedFile>;
  /** 그만둔 업로드의 예약을 돌려준다(cancel_file). ready면 아무것도 바꾸지 않는다. */
  cancel(id: string): Promise<void>;
  uploadSmall(objectKey: string, file: Blob, contentType: string | null, sink: ByteSink): Promise<void>;
  uploadResumable(objectKey: string, file: Blob, contentType: string | null, sink: ByteSink): Promise<void>;
}

/** 열린 탭에서 보존하는 전송 하나. 재시도는 같은 객체로 한다. */
export interface PendingFile {
  requestId: string;
  file: File;
  /** 바이트를 보내기 시작했는지. 그 뒤 재시도는 finish_file로 먼저 확인한다. */
  uploadStarted: boolean;
  /**
   * 첫 시도 때의 기기 이름. begin_file은 이 값까지 해시하므로 재시도 사이에
   * 기기 이름을 바꿔도 같은 값으로 보내야 REQUEST_CONFLICT가 나지 않는다.
   */
  sourceLabel?: string | null;
  /** begin_file이 돌려준 항목 ID. 보내기를 그만두면 이 예약을 돌려준다. */
  reservationId?: string;
}

export interface SendFileOptions {
  sourceLabel: string | null;
  signal: AbortSignal;
  onProgress?: (sent: number, total: number) => void;
}

export function createPendingFile(file: File, requestId: string = crypto.randomUUID()): PendingFile {
  return { requestId, file, uploadStarted: false };
}

function throwIfAborted(signal: AbortSignal) {
  if (signal.aborted) throw new Error('ABORTED');
}

/** 중단되면 결과를 기다리지 않고 ABORTED로 끝낸다. 늦게 온 응답은 버린다. */
function guard<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  throwIfAborted(signal);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('ABORTED'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); if (!signal.aborted) resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); if (!signal.aborted) reject(error); },
    );
  });
}

function ensureReady(result: FinishedFile): FinishedFile {
  if (result.state === 'ready') return result;
  if (result.state === 'deleted') throw new Error('ITEM_DELETED');
  throw new Error('UPLOAD_INCOMPLETE');
}

/**
 * 예약 → (필요하면 확정 확인) → 업로드 → 확정.
 * 응답만 잃은 재시도는 finish_file이 ready를 돌려주므로 바이트를 다시 보내지 않는다.
 */
export async function sendFile(transport: FileTransport, pending: PendingFile, options: SendFileOptions): Promise<FinishedFile> {
  const { file } = pending;
  const { signal } = options;
  if (file.size > MAX_FILE_BYTES) throw new Error('FILE_TOO_LARGE');
  const mediaType = file.type || null;
  const progress = (sent: number, total: number) => {
    if (!signal.aborted) options.onProgress?.(sent, total);
  };

  if (pending.sourceLabel === undefined) pending.sourceLabel = options.sourceLabel;
  const reservation = await guard(transport.begin({
    requestId: pending.requestId,
    sourceLabel: pending.sourceLabel,
    name: file.name,
    size: file.size,
    mediaType,
  }), signal);
  if (reservation.state === 'deleted' || !reservation.object_key) throw new Error('ITEM_DELETED');
  pending.reservationId = reservation.id;
  if (reservation.state === 'ready' || pending.uploadStarted) {
    const known = await guard(transport.finish(reservation.id), signal);
    if (known.state !== 'pending') return ensureReady(known);
  }

  pending.uploadStarted = true;
  progress(0, file.size);
  const sink: ByteSink = { signal, onProgress: progress };
  try {
    const upload = file.size > TUS_THRESHOLD_BYTES
      ? transport.uploadResumable(reservation.object_key, file, mediaType, sink)
      : transport.uploadSmall(reservation.object_key, file, mediaType, sink);
    await guard(upload, signal);
  } catch (error) {
    if (!isDuplicateObjectError(error)) throw error;
  }
  progress(file.size, file.size);
  return ensureReady(await guard(transport.finish(reservation.id), signal));
}

/** 계정 하나에 묶인 전송 묶음. 로그아웃·계정 전환 때 close()로 진행 중 요청과 화면 콜백을 버린다. */
export function createTransferSession() {
  const controllers = new Set<AbortController>();
  let closed = false;
  return {
    get closed() { return closed; },
    run<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
      if (closed) return Promise.reject(new Error('ABORTED'));
      const controller = new AbortController();
      controllers.add(controller);
      return task(controller.signal).finally(() => controllers.delete(controller));
    },
    close() {
      closed = true;
      for (const controller of controllers) controller.abort();
      controllers.clear();
    },
  };
}

/** Supabase 클라이언트로 만든 실제 전송. */
export interface SupabaseTransportOptions {
  url: string;
  /** 공개 publishable key(VITE_SUPABASE_PUBLISHABLE_KEY). */
  apiKey: string;
  /** Node에서는 tus가 Buffer만 받으므로 바꿔 넣는다. 브라우저는 File 그대로다. */
  resumableInput?: (file: Blob) => Promise<unknown>;
  urlStorage?: UrlStorage;
  /** 테스트용. 기본은 전역 fetch. */
  fetch?: typeof fetch;
}

export function createSupabaseTransport(client: SupabaseClient, options: SupabaseTransportOptions): FileTransport {
  const accessToken = async () => (await client.auth.getSession()).data.session?.access_token ?? null;
  const base = options.url.replace(/\/$/, '');
  const fetchImpl = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  return {
    begin: (request) => beginFile(client, request),
    finish: (id) => finishFile(client, id),
    cancel: async (id) => { await cancelFile(client, id); },
    // supabase-js 업로드는 중단 신호를 받지 않으므로 같은 표준 업로드 주소에 직접 보낸다.
    // 로그아웃·계정 전환으로 묶음을 닫으면 요청 자체가 끊겨 늦은 객체가 생기지 않는다.
    async uploadSmall(objectKey, file, contentType, sink) {
      const token = await accessToken();
      const response = await fetchImpl(`${base}/storage/v1/object/${FILE_BUCKET}/${objectKey}`, {
        method: 'POST',
        headers: {
          apikey: options.apiKey,
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          'content-type': contentType ?? 'application/octet-stream',
          'x-upsert': 'false',
          'cache-control': 'max-age=3600',
        },
        body: file,
        signal: sink.signal,
      });
      if (!response.ok) {
        const detail = await response.json().catch(() => ({})) as { statusCode?: string | number; message?: string };
        throw Object.assign(new Error(detail.message ?? `upload failed: ${response.status}`), {
          statusCode: Number(detail.statusCode ?? response.status),
          status: response.status,
        });
      }
    },
    async uploadResumable(objectKey, file, contentType, sink) {
      const input = options.resumableInput ? await options.resumableInput(file) : file;
      await uploadResumable(input, {
        endpoint: `${base}/storage/v1/upload/resumable`,
        accessToken,
        apiKey: options.apiKey,
        urlStorage: options.urlStorage,
        objectKey,
        contentType,
        signal: sink.signal,
        onProgress: sink.onProgress,
      });
    },
  };
}
