import type { SupabaseClient } from '@supabase/supabase-js';
import type { AgentJob } from './jobStatus';

/** 작업 한 건의 시도 기록(`list_agent_job_attempts`). */
export interface JobAttempt {
  attempt_no: number;
  status: 'leased' | 'running' | 'succeeded' | 'failed' | 'limited' | 'canceled' | 'expired' | 'lost';
  device_name: string;
  leased_at: string;
  started_at: string | null;
  finished_at: string | null;
  error_code: string | null;
}

export interface ScheduleInput {
  /** 같은 입력을 다시 보내도 한 건만 생기게 하는 키. 성공할 때까지 같은 값을 쓴다. */
  requestId: string;
  deviceId: string;
  projectId: string;
  prompt: string;
  /** UTC ISO 시각. null이면 지금. */
  notBefore: string | null;
}

export interface JobsApi {
  list(): Promise<AgentJob[]>;
  schedule(input: ScheduleInput): Promise<AgentJob>;
  cancel(jobId: string): Promise<AgentJob>;
  resume(jobId: string): Promise<AgentJob>;
  attempts(jobId: string): Promise<JobAttempt[]>;
}

export const MAX_PROMPT = 20_000;

export function createJobsApi(client: SupabaseClient): JobsApi {
  async function call<T>(name: string, args?: Record<string, unknown>): Promise<T> {
    const { data, error } = await client.rpc(name, args);
    if (error) throw error;
    return data as T;
  }
  return {
    list: async () => (await call<AgentJob[] | null>('list_agent_jobs', { p_limit: 50 })) ?? [],
    schedule: input => call('schedule_agent_job', {
      p_request_id: input.requestId, p_device_id: input.deviceId, p_project_id: input.projectId,
      p_provider: 'claude', p_prompt: input.prompt, p_not_before: input.notBefore,
    }),
    cancel: jobId => call('cancel_agent_job', { p_job_id: jobId }),
    resume: jobId => call('resume_agent_job', { p_job_id: jobId }),
    attempts: async jobId => (await call<JobAttempt[] | null>('list_agent_job_attempts', { p_job_id: jobId })) ?? [],
  };
}

/**
 * `<input type="datetime-local">` 값(현지 시각, 초 없음)을 UTC ISO로 바꾼다.
 * 서머타임 전환으로 없는 시각처럼 브라우저가 다른 시각으로 옮기는 값은 받지 않는다.
 */
export function localInputToUtc(value: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const [year, month, day, hour, minute] = match.slice(1).map(Number);
  const date = new Date(year, month - 1, day, hour, minute);
  if (Number.isNaN(date.getTime()) || date.getFullYear() !== year || date.getMonth() !== month - 1
    || date.getDate() !== day || date.getHours() !== hour || date.getMinutes() !== minute) return null;
  return date.toISOString();
}

const MESSAGES: Array<[string, string]> = [
  ['DEVICE_NOT_FOUND', '그 맥이 해지되었거나 없습니다. 실행 기기 목록을 확인해 주세요.'],
  ['PROJECT_NOT_FOUND', '그 프로젝트 등록이 지워졌습니다. 맥에서 다시 등록해 주세요.'],
  ['INVALID_PROMPT', `프롬프트는 1~${MAX_PROMPT.toLocaleString('ko-KR')}자여야 합니다.`],
  ['INVALID_TIME', '실행 시각은 1년 안이어야 합니다.'],
  ['TOO_MANY_JOBS', '기다리거나 실행 중인 작업이 100건입니다. 끝난 뒤 예약해 주세요.'],
  ['NOT_RESUMABLE', '지금 상태에서는 다시 실행할 수 없습니다. 목록을 새로 고침해 주세요.'],
  ['NOT_FOUND', '작업을 찾을 수 없습니다. 목록을 새로 고침해 주세요.'],
];

export function describeJobsError(error: unknown): string {
  const message = typeof error === 'object' && error !== null && 'message' in error ? String(error.message) : '';
  const known = MESSAGES.find(([code]) => message === code || message.includes(code));
  if (known) return known[1];
  if (message.includes('JWT') || message.includes('UNAUTHENTICATED')) return '로그인이 만료되었습니다. 다시 로그인해 주세요.';
  return '요청을 처리하지 못했습니다. 연결을 확인하고 다시 시도해 주세요.';
}
