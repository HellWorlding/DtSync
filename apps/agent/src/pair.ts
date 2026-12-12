// 웹에서 받은 등록 코드를 기기 자격증명으로 바꾸고, 로컬 등록을 지운다.
import { hostname } from 'node:os';
import type { AgentApi } from './api.js';
import { loadConfig, saveConfig, withConfigLock, type AgentConfig } from './config.js';
import type { SecretStore } from './secrets.js';

export interface AgentDeps {
  home: string;
  store: SecretStore;
  /** 설정에 저장된 서버 주소로 API를 만든다. 테스트는 가짜를 넘긴다. */
  api(config: AgentConfig): AgentApi;
}

export class AgentError extends Error {
  constructor(readonly code: 'ALREADY_PAIRED' | 'NOT_PAIRED' | 'NO_SERVER' | 'BAD_CODE' | 'SECRET_MISSING', message: string) {
    super(message);
  }
}

const CODE = /^[0-9A-HJKMNP-TV-Z]{12}$/;

/** 사용자가 옮겨 적은 코드를 정리한다. 하이픈·공백·소문자는 받아 준다. */
export function normalizeCode(input: string): string | null {
  const compact = input.replace(/[\s-]/g, '').toUpperCase();
  return CODE.test(compact) ? `${compact.slice(0, 4)}-${compact.slice(4, 8)}-${compact.slice(8)}` : null;
}

export function defaultDeviceName(): string {
  return hostname().replace(/\.local$/, '').replace(/[\x00-\x1f\x7f]/g, '').slice(0, 40) || 'Mac';
}

export async function pair(input: { code: string; name?: string; url?: string; key?: string }, deps: AgentDeps) {
  return withConfigLock(deps.home, () => pairLocked(input, deps));
}

async function pairLocked(input: { code: string; name?: string; url?: string; key?: string }, deps: AgentDeps) {
  const config = await loadConfig(deps.home);
  if (config.device) {
    throw new AgentError('ALREADY_PAIRED', `이미 '${config.device.name}'으로 등록되어 있습니다. 먼저 unpair 하세요.`);
  }
  const code = normalizeCode(input.code);
  if (!code) throw new AgentError('BAD_CODE', '등록 코드는 XXXX-XXXX-XXXX 모양의 12자입니다.');
  const next: AgentConfig = {
    ...config,
    supabaseUrl: input.url ?? config.supabaseUrl,
    publishableKey: input.key ?? config.publishableKey,
    projects: {},
  };
  if (!next.supabaseUrl || !next.publishableKey) {
    throw new AgentError('NO_SERVER', '서버 주소와 공개 키가 필요합니다(--url, --key 또는 DTSYNC_SUPABASE_URL, DTSYNC_PUBLISHABLE_KEY).');
  }
  const name = (input.name ?? defaultDeviceName()).trim();
  const paired = await deps.api(next).exchange(code, name);
  // 비밀을 먼저 보관한다. 보관에 실패하면 설정에 기기를 남기지 않는다(웹에서 그 기기를 해지하면 된다).
  await deps.store.set(paired.device_id, paired.device_secret);
  next.device = { id: paired.device_id, name };
  await saveConfig(deps.home, next);
  return next.device;
}

/** 이 맥의 등록 정보를 지운다. 서버의 기기 해지는 웹에서 한다. */
export async function unpair(deps: AgentDeps) {
  return withConfigLock(deps.home, () => unpairLocked(deps));
}

async function unpairLocked(deps: AgentDeps) {
  const config = await loadConfig(deps.home);
  if (!config.device) return null;
  const device = config.device;
  await deps.store.remove(device.id);
  await saveConfig(deps.home, { ...config, device: null, projects: {} });
  return device;
}

/** 등록된 기기와 비밀. 없으면 알아들을 수 있는 오류를 낸다. */
export async function credentials(deps: AgentDeps) {
  const config = await loadConfig(deps.home);
  if (!config.device) throw new AgentError('NOT_PAIRED', '아직 등록하지 않았습니다. 웹에서 코드를 만들어 pair 하세요.');
  const secret = await deps.store.get(config.device.id);
  if (!secret) throw new AgentError('SECRET_MISSING', '기기 비밀을 찾을 수 없습니다. unpair 뒤 다시 등록하세요.');
  return { config, secret, api: deps.api(config) };
}
