import type { SupabaseClient } from '@supabase/supabase-js';

/** 설명 작업 하나. 처리기(PR-15)가 status와 결과를 채운다. */
export interface SummaryJob {
  job_id: string;
  item_id: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  title: string | null;
  summary: string | null;
  tags: string[];
  model_id: string | null;
  error_code: string | null;
  updated_at: string;
}

export interface SummaryApi {
  /** 설명을 요청한다. 같은 원문이면 기존 작업을, 실패한 작업이면 다시 대기열에 올린 작업을 돌려준다. */
  request(itemId: string): Promise<SummaryJob>;
  /** 지금 원문에 대한 작업. 요청한 적이 없으면 null. */
  get(itemId: string): Promise<SummaryJob | null>;
}

export function createSummaryApi(client: SupabaseClient): SummaryApi {
  return {
    async request(itemId) {
      const { data, error } = await client.rpc('request_summary', { p_item_id: itemId });
      if (error) throw error;
      return data as SummaryJob;
    },
    async get(itemId) {
      const { data, error } = await client.rpc('get_summary', { p_item_id: itemId });
      if (error) throw error;
      return (data ?? null) as SummaryJob | null;
    },
  };
}

export function isSummaryPending(job: SummaryJob | null): boolean {
  return job?.status === 'queued' || job?.status === 'running';
}

export function describeSummaryError(error: unknown): string {
  const message = typeof error === 'object' && error !== null && 'message' in error ? String(error.message) : '';
  if (message.includes('SUMMARY_TEXT_ONLY')) return '설명은 텍스트 항목에만 만들 수 있습니다.';
  if (message.includes('NOT_FOUND')) return '항목을 찾을 수 없습니다. 목록을 새로고침해 주세요.';
  if (message.includes('JWT') || message.includes('UNAUTHENTICATED')) return '로그인이 만료되었습니다. 다시 로그인해 주세요.';
  return '설명을 요청하지 못했습니다. 연결을 확인하고 다시 시도해 주세요.';
}

/** 실패한 작업의 error_code를 사용자 문구로 바꾼다. 코드는 처리기(process-summary)가 정한다. */
export function describeSummaryFailure(errorCode: string | null): string {
  switch (errorCode) {
    case 'BUDGET_EXHAUSTED': return '오늘 만들 수 있는 설명을 다 썼습니다. 내일 다시 요청해 주세요.';
    case 'REFUSED': return '이 텍스트는 설명을 만들 수 없습니다.';
    case 'BAD_OUTPUT': return '설명 결과가 올바르지 않아 버렸습니다. 다시 요청해 주세요.';
    case 'PROVIDER_BUSY': return '설명 서비스가 바빠 만들지 못했습니다. 잠시 뒤 다시 요청해 주세요.';
    case 'UNCERTAIN':
    case 'TIMEOUT':
    case 'WORKER_LOST':
      return '설명을 만드는 중 연결이 끊겼습니다. 다시 요청해 주세요.';
    default: return '설명을 만들지 못했습니다.';
  }
}
