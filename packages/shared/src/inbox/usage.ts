import type { SupabaseClient } from '@supabase/supabase-js';

/** get_usage 결과. 바이트 단위이고 resets_at은 하루 한도가 다시 채워지는 시각(ISO)이다. */
export interface Usage {
  storage: { used: number; limit: number };
  download: { used: number; limit: number; resets_at: string };
  ai: { used: number; limit: number; resets_at: string };
}

/** STORAGE_LIMIT·DOWNLOAD_LIMIT 오류의 상세(PostgREST details에 JSON 문자열로 온다). */
export interface LimitDetail {
  used: number;
  limit: number;
  requested: number;
  resets_at?: string;
}

export async function getUsage(client: SupabaseClient): Promise<Usage> {
  const { data, error } = await client.rpc('get_usage');
  if (error) throw error;
  return data as Usage;
}

/** 그만둔 업로드의 예약을 돌려준다. 이미 ready면 아무것도 바꾸지 않는다. */
export async function cancelFile(client: SupabaseClient, id: string): Promise<'deleted' | 'ready' | 'pending'> {
  const { data, error } = await client.rpc('cancel_file', { p_id: id });
  if (error) throw error;
  return (data as { state: 'deleted' | 'ready' | 'pending' }).state;
}

/** 받기 전에 하루 받기 양을 기록하고 짧은 받기 허가를 만든다. */
export async function authorizeDownload(client: SupabaseClient, id: string): Promise<void> {
  const { error } = await client.rpc('authorize_download', { p_id: id });
  if (error) throw error;
}

export function limitDetailOf(error: unknown): LimitDetail | null {
  if (typeof error !== 'object' || error === null || !('details' in error)) return null;
  const raw = (error as { details?: unknown }).details;
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw) as Partial<LimitDetail>;
    if (typeof parsed.used !== 'number' || typeof parsed.limit !== 'number' || typeof parsed.requested !== 'number') return null;
    return parsed as LimitDetail;
  } catch {
    return null;
  }
}

/** 사용량 표시용. 1024 단위로 B·KiB·MiB·GiB를 고른다. */
export function formatUsageBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${Number.isInteger(value) ? value : value.toFixed(1)} ${units[unit]}`;
}

/** 다시 채워지는 시각을 이 기기 시간대로 "12월 13일 09:00"처럼 쓴다. */
export function formatResetTime(iso: string, timeZone?: string): string {
  const parts = new Intl.DateTimeFormat('ko-KR', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone,
  }).formatToParts(new Date(iso));
  const get = (type: string) => parts.find(part => part.type === type)?.value ?? '';
  return `${get('month')}월 ${get('day')}일 ${get('hour')}:${get('minute')}`;
}
