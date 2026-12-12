import type { SupabaseClient } from '@supabase/supabase-js';
import { authorizeDownload } from './usage';
import type { FileReservation, FinishedFile, InboxItemDetail } from './types';

/** 비공개 파일 버킷. 객체 경로는 서버가 정한 owner_id/item_id 이다. */
export const FILE_BUCKET = 'inbox-files';
/** 버킷과 begin_file이 같은 상한을 쓴다. */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** 이 크기를 넘으면 TUS 재개 업로드를 쓴다(Supabase 권장 청크 크기). */
export const TUS_THRESHOLD_BYTES = 6 * 1024 * 1024;

export interface FileRequest {
  requestId: string;
  sourceLabel: string | null;
  name: string;
  size: number;
  mediaType: string | null;
}

export interface DownloadedFile {
  name: string;
  blob: Blob;
}

export async function beginFile(client: SupabaseClient, request: FileRequest): Promise<FileReservation> {
  const { data, error } = await client.rpc('begin_file', {
    p_request_id: request.requestId,
    p_source_label: request.sourceLabel,
    p_original_name: request.name,
    p_expected_bytes: request.size,
    p_media_type: request.mediaType,
  });
  if (error) throw error;
  return data as FileReservation;
}

export async function finishFile(client: SupabaseClient, id: string): Promise<FinishedFile> {
  const { data, error } = await client.rpc('finish_file', { p_id: id });
  if (error) throw error;
  return data as FinishedFile;
}

/**
 * ready 항목의 원본 바이트를 사용자 토큰으로 받아 원래 이름과 함께 돌려준다.
 * 먼저 authorize_download로 하루 받기 양을 기록하고 짧은 허가를 받는다. 허가 없이는 Storage가 읽기를 거절한다.
 */
export async function downloadFile(
  client: SupabaseClient,
  item: Pick<InboxItemDetail, 'id' | 'object_key' | 'original_name'>,
): Promise<DownloadedFile> {
  if (!item.object_key || !item.original_name) throw new Error('NOT_FOUND');
  await authorizeDownload(client, item.id);
  const { data, error } = await client.storage.from(FILE_BUCKET).download(item.object_key);
  if (error || !data) {
    // 다른 계정·삭제한 항목·없는 객체를 구분하지 않는다.
    if (!error || isMissingObjectError(error)) throw new Error('NOT_FOUND');
    throw error;
  }
  return { name: item.original_name, blob: data };
}

function statusOf(error: unknown): number | null {
  if (typeof error !== 'object' || error === null) return null;
  const record = error as Record<string, unknown>;
  const raw = record.statusCode ?? record.status ?? (record.originalResponse as { getStatus?: () => number } | undefined)?.getStatus?.();
  const value = typeof raw === 'string' ? Number(raw) : raw;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function messageOf(error: unknown): string {
  return typeof error === 'object' && error !== null && 'message' in error ? String(error.message) : '';
}

/** 같은 경로에 이미 객체가 있다는 Storage 응답. 업로드 응답만 잃은 뒤 다시 올린 경우다. */
export function isDuplicateObjectError(error: unknown): boolean {
  return statusOf(error) === 409 || /already exists|Duplicate/i.test(messageOf(error));
}

function isMissingObjectError(error: unknown): boolean {
  const status = statusOf(error);
  return status === 400 || status === 403 || status === 404 || /not found/i.test(messageOf(error));
}
