// 서버 호출. 실행기는 사용자 세션 없이 공개 키로 부르고, 기기 비밀로 인증한다.
import { createClient } from '@supabase/supabase-js';

export interface ServerProject { id: string; alias: string; created_at: string }
export interface DeviceInfo { id: string; name: string; projects: ServerProject[] }

export interface AgentApi {
  exchange(code: string, name: string): Promise<{ device_id: string; device_secret: string }>;
  whoami(deviceId: string, secret: string): Promise<DeviceInfo>;
  addProject(deviceId: string, secret: string, alias: string): Promise<ServerProject>;
  removeProject(deviceId: string, secret: string, projectId: string): Promise<boolean>;
  claimJob(deviceId: string, secret: string, leaseSeconds: number): Promise<ClaimedJob | null>;
  startJob(deviceId: string, secret: string, attemptId: string, leaseSeconds: number): Promise<{ lease_expires_at: string }>;
  renewJob(deviceId: string, secret: string, attemptId: string, leaseSeconds: number): Promise<{ lease_expires_at: string; cancel_requested: boolean }>;
  finishJob(deviceId: string, secret: string, attemptId: string, result: JobResult): Promise<unknown>;
}

export interface ClaimedJob {
  job_id: string;
  attempt_id: string;
  project_id: string | null;
  provider: string;
  prompt: string;
  session_id: string | null;
  lease_expires_at: string;
}

export type JobOutcome = 'succeeded' | 'failed' | 'limited' | 'canceled';
export interface JobResult { outcome: JobOutcome; summary: string | null; error_code: string | null; retry_at: string | null }

const KNOWN = [
  'INVALID_CODE', 'INVALID_NAME', 'DEVICE_UNAUTHORIZED', 'ALIAS_TAKEN', 'INVALID_ALIAS', 'TOO_MANY_PROJECTS',
  'CANCELED', 'STALE_ATTEMPT', 'LEASE_EXPIRED', 'ALREADY_FINISHED', 'NOT_STARTED', 'ATTEMPT_NOT_FOUND', 'CANCEL_NOT_REQUESTED',
] as const;
export type AgentErrorCode = typeof KNOWN[number] | 'NETWORK' | 'SERVER';

export class AgentApiError extends Error {
  constructor(readonly code: AgentErrorCode) { super(code); }
}

export function toAgentError(error: unknown): AgentApiError {
  if (error instanceof AgentApiError) return error;
  const message = typeof error === 'object' && error !== null && 'message' in error ? String(error.message) : '';
  const known = KNOWN.find(code => message === code);
  if (known) return new AgentApiError(known);
  if (error instanceof TypeError || /fetch failed|network/i.test(message)) return new AgentApiError('NETWORK');
  return new AgentApiError('SERVER');
}

export function createAgentApi(url: string, publishableKey: string): AgentApi {
  const client = createClient(url, publishableKey, { auth: { persistSession: false, autoRefreshToken: false } });
  async function call<T>(name: string, args: Record<string, unknown>): Promise<T> {
    let result;
    try {
      result = await client.rpc(name, args);
    } catch (error) {
      throw toAgentError(error);
    }
    if (result.error) throw toAgentError(result.error);
    return result.data as T;
  }
  return {
    exchange: (code, name) => call('exchange_agent_pairing_code', { p_code: code, p_name: name }),
    whoami: (deviceId, secret) => call('agent_whoami', { p_device_id: deviceId, p_secret: secret }),
    addProject: (deviceId, secret, alias) => call('agent_add_project', { p_device_id: deviceId, p_secret: secret, p_alias: alias }),
    removeProject: (deviceId, secret, projectId) =>
      call('agent_remove_project', { p_device_id: deviceId, p_secret: secret, p_project_id: projectId }),
    claimJob: (deviceId, secret, leaseSeconds) =>
      call('agent_claim_job', { p_device_id: deviceId, p_secret: secret, p_lease_seconds: leaseSeconds }),
    startJob: (deviceId, secret, attemptId, leaseSeconds) =>
      call('agent_start_job', { p_device_id: deviceId, p_secret: secret, p_attempt_id: attemptId, p_lease_seconds: leaseSeconds }),
    renewJob: (deviceId, secret, attemptId, leaseSeconds) =>
      call('agent_renew_job', { p_device_id: deviceId, p_secret: secret, p_attempt_id: attemptId, p_lease_seconds: leaseSeconds }),
    finishJob: (deviceId, secret, attemptId, result) =>
      call('agent_finish_job', {
        p_device_id: deviceId, p_secret: secret, p_attempt_id: attemptId, p_outcome: result.outcome,
        p_summary: result.summary, p_error_code: result.error_code, p_retry_at: result.retry_at,
      }),
  };
}
