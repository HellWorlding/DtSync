import type { SupabaseClient } from '@supabase/supabase-js';
import { itemContext, openBytes, sealBytes, sealText } from './crypto';
import { safeFileName } from './names';
import { openMeta } from './text';

export { isRiskyFileName, safeFileName } from './names';
import type { ItemLifetime, ItemMeta } from './types';

export const FILE_BUCKET = 'inbox-files';
export const MAX_FILE_BYTES = 20 * 1024 * 1024;

export function describeFileError(error: unknown): string {
  const message = typeof error === 'object' && error !== null && 'message' in error
    ? String(error.message) : '';
  if (message.includes('QUOTA_EXCEEDED')) return '저장 한도에 도달했습니다. 필요 없는 항목을 지운 뒤 다시 보내 주세요.';
  if (message.includes('INVALID_EXPIRY')) return '선택한 자동 삭제 시간을 쓸 수 없습니다. 다시 선택해 주세요.';
  if (message.includes('TOO_LARGE') || message.includes('UPLOAD_HTTP_413')) return '파일은 20 MiB까지 보낼 수 있습니다.';
  if (message.includes('AUTH_REQUIRED') || message.includes('ACCOUNT_CHANGED') || message.includes('JWT') || message.includes('UPLOAD_HTTP_401') || message.includes('UPLOAD_HTTP_403')) return '로그인이 만료되었거나 권한이 없습니다. 다시 로그인해 주세요.';
  if (message.includes('UPLOAD_INCOMPLETE')) return '업로드가 끝나지 않았습니다. 다시 보내 주세요.';
  if (message.includes('SIZE_MISMATCH')) return '업로드된 파일의 크기가 일치하지 않습니다.';
  if (message.includes('REQUEST_CONFLICT')) return '다른 전송과 충돌했습니다. 파일을 다시 선택해 주세요.';
  if (message.includes('DECRYPT_FAILED')) return '이 기기의 암호화 키로 열 수 없는 파일입니다.';
  if (message.includes('NOT_FOUND') || message.includes('ITEM_DELETED')) return '파일을 찾을 수 없습니다. 목록을 새로고침해 주세요.';
  return '파일을 처리하지 못했습니다. 연결을 확인하고 다시 시도해 주세요.';
}

export interface FileReservation {
  id: string;
  object_key: string;
  state: 'pending' | 'ready' | 'deleted';
}

export interface FinishedFile {
  id: string;
  state: 'ready';
  revision: number;
}

export interface SealedFile {
  enc_meta: string;
  blob: Blob;
}

// Name, type and bytes are all encrypted; the server learns only the sealed size.
export async function sealFile(key: CryptoKey, ownerId: string, requestId: string, file: File, sourceLabel: string | null): Promise<SealedFile> {
  if (file.size > MAX_FILE_BYTES) throw new Error('FILE_TOO_LARGE');
  const meta: ItemMeta = { title: file.name, preview: null, source_label: sourceLabel, name: file.name, media_type: file.type || null, size: file.size };
  const sealed = await sealBytes(key, new Uint8Array(await file.arrayBuffer()), itemContext(ownerId, requestId, 'file'));
  return {
    enc_meta: await sealText(key, JSON.stringify(meta), itemContext(ownerId, requestId, 'meta')),
    blob: new Blob([sealed], { type: 'application/octet-stream' }),
  };
}

// A file's lifetime starts when its upload is confirmed. A retry must pass the same value.
export async function beginFile(client: SupabaseClient, requestId: string, sealed: SealedFile, ownerId: string, lifetime: ItemLifetime = null): Promise<FileReservation> {
  const { data, error } = await client.rpc('begin_file', {
    p_request_id: requestId,
    p_enc_meta: sealed.enc_meta,
    p_expected_bytes: sealed.blob.size,
    p_expected_owner: ownerId,
    ...(lifetime ? { p_expires_in_seconds: lifetime } : {}),
  });
  if (error) throw error;
  if (!data || typeof data.id !== 'string' || typeof data.object_key !== 'string') throw new Error('INVALID_FILE_RESPONSE');
  return data as FileReservation;
}

export async function finishFile(client: SupabaseClient, id: string): Promise<FinishedFile> {
  const { data, error } = await client.rpc('finish_file', { p_id: id });
  if (error) throw error;
  if (data?.state !== 'ready') throw new Error(data?.state === 'deleted' ? 'ITEM_DELETED' : 'UPLOAD_INCOMPLETE');
  return data as FinishedFile;
}

export async function downloadFile(client: SupabaseClient, key: CryptoKey, id: string): Promise<{blob: Blob; filename: string}> {
  const initial = await client.auth.getSession();
  if (initial.error) throw initial.error;
  const owner = initial.data.session?.user.id;
  if (!owner) throw new Error('AUTH_REQUIRED');
  const { data: item, error } = await client.rpc('get_item', { p_id: id });
  if (error) throw error;
  if (item?.kind !== 'file' || typeof item.object_key !== 'string' || typeof item.enc_meta !== 'string' || typeof item.request_id !== 'string') {
    throw new Error('NOT_FOUND');
  }
  const meta = await openMeta(key, owner, item.request_id, item.enc_meta);
  const { data: sealed, error: downloadError } = await client.storage.from(FILE_BUCKET).download(item.object_key);
  if (downloadError) throw downloadError;
  if (!sealed) throw new Error('DOWNLOAD_FAILED');
  const bytes = await openBytes(key, new Uint8Array(await sealed.arrayBuffer()), itemContext(owner, item.request_id, 'file'));
  const current = await client.auth.getSession();
  if (current.error) throw current.error;
  if (current.data.session?.user.id !== owner) throw new Error('AUTH_REQUIRED');
  // Always a generic type: if a browser shows the blob instead of saving it, an HTML or
  // SVG file must not render inside this app's origin, where it could reach the session and key.
  return { blob: new Blob([bytes], { type: 'application/octet-stream' }), filename: safeFileName(meta.name || meta.title) };
}
