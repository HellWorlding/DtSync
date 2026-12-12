import type { SupabaseClient } from '@supabase/supabase-js';

/** 실행기(맥)와 그 맥에 등록한 프로젝트. 서버는 프로젝트의 별칭만 알고 경로는 모른다. */
export interface AgentProject { id: string; alias: string; created_at: string }
export interface AgentDevice {
  id: string;
  name: string;
  created_at: string;
  last_seen_at: string | null;
  revoked_at: string | null;
  projects: AgentProject[];
}
export interface PairingCode { code: string; expires_at: string }

export interface DevicesApi {
  list(): Promise<AgentDevice[]>;
  createCode(): Promise<PairingCode>;
  revoke(deviceId: string): Promise<AgentDevice>;
}

export function createDevicesApi(client: SupabaseClient): DevicesApi {
  return {
    async list() {
      const { data, error } = await client.rpc('list_agent_devices');
      if (error) throw error;
      return (data ?? []) as AgentDevice[];
    },
    async createCode() {
      const { data, error } = await client.rpc('create_agent_pairing_code');
      if (error) throw error;
      return data as PairingCode;
    },
    async revoke(deviceId) {
      const { data, error } = await client.rpc('revoke_agent_device', { p_device_id: deviceId });
      if (error) throw error;
      return data as AgentDevice;
    },
  };
}

export function describeDevicesError(error: unknown): string {
  const message = typeof error === 'object' && error !== null && 'message' in error ? String(error.message) : '';
  if (message.includes('TOO_MANY_CODES')) return '아직 쓰지 않은 등록 코드가 셋 있습니다. 10분 뒤 다시 만들어 주세요.';
  if (message.includes('NOT_FOUND')) return '기기를 찾을 수 없습니다. 목록을 새로고침해 주세요.';
  if (message.includes('JWT') || message.includes('UNAUTHENTICATED')) return '로그인이 만료되었습니다. 다시 로그인해 주세요.';
  return '요청을 처리하지 못했습니다. 연결을 확인하고 다시 시도해 주세요.';
}
