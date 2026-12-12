import type { SupabaseClient } from '@supabase/supabase-js';
import type { StorageArea } from '../auth';

/**
 * 이 Chrome 설치를 알람 받는 곳으로 등록한 기록. 계정마다 따로 둔다.
 * secret은 이 설치만 아는 값이고 서버에는 해시만 남는다(PR-20 register_reminder_target).
 */
export interface ReminderRegistration {
  secret: string;
  name: string;
  targetId: string | null;
}

export const DEFAULT_TARGET_NAME = 'Chrome';
export const MAX_TARGET_NAME = 40;

export function registrationKey(userId: string): string {
  return `dtsync.reminders.${userId}`;
}

/** 32바이트 난수의 소문자 16진수 64자. 서버의 형식 검사와 같다. */
export function newTargetSecret(): string {
  return [...crypto.getRandomValues(new Uint8Array(32))].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

function isRegistration(value: unknown): value is ReminderRegistration {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return typeof record.secret === 'string' && /^[0-9a-f]{64}$/.test(record.secret)
    && typeof record.name === 'string'
    && (record.targetId === null || typeof record.targetId === 'string');
}

/** 저장소만 읽는다. 네트워크는 쓰지 않는다. */
export async function readRegistration(area: StorageArea, userId: string): Promise<ReminderRegistration | null> {
  const key = registrationKey(userId);
  const value = (await area.get(key))[key];
  return isRegistration(value) ? value : null;
}

/**
 * 저장한 등록이 아직 살아 있는지 서버에 묻는다. 웹에서 해지했으면 기록을 지우고 revoked를 돌려준다.
 * 연결이 안 되거나 로그인이 만료돼 확인하지 못하면 기록을 그대로 둔다.
 */
export async function verifyRegistration(client: Pick<SupabaseClient, 'rpc'>, area: StorageArea, userId: string):
  Promise<{ record: ReminderRegistration | null; revoked: boolean }> {
  const record = await readRegistration(area, userId);
  if (!record?.targetId) return { record, revoked: false };
  let targets: unknown;
  try {
    const { data, error } = await client.rpc('list_reminder_targets');
    if (error) return { record, revoked: false };
    targets = data;
  } catch {
    return { record, revoked: false };
  }
  if (!Array.isArray(targets)) return { record, revoked: false };
  if (targets.some(target => (target as { id?: unknown }).id === record.targetId)) return { record, revoked: false };
  // 묻는 사이에 다시 등록했으면 새 기록을 지우지 않는다.
  const current = await readRegistration(area, userId);
  if (current?.secret !== record.secret || current.targetId !== record.targetId) return { record: current, revoked: false };
  await area.remove(registrationKey(userId));
  return { record: null, revoked: true };
}

export class RegisterError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/**
 * 이 설치를 등록한다. 서버를 부르기 전에 비밀값을 먼저 저장해,
 * 응답을 받지 못하고 다시 눌러도 같은 비밀값으로 같은 설치가 돌아오게 한다(중복 등록 방지).
 */
export async function registerTarget(client: Pick<SupabaseClient, 'rpc'>, area: StorageArea, userId: string,
  rawName: string): Promise<ReminderRegistration> {
  const name = rawName.trim();
  if (name.length < 1 || [...name].length > MAX_TARGET_NAME || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new RegisterError('INVALID_NAME');
  }
  const previous = await readRegistration(area, userId);
  const pending: ReminderRegistration = { secret: previous?.secret ?? newTargetSecret(), name, targetId: null };
  await area.set({ [registrationKey(userId)]: pending });

  const { data, error } = await client.rpc('register_reminder_target', { p_name: name, p_secret: pending.secret });
  if (error) {
    const code = /^[A-Z_]+$/.test(error.message) ? error.message : /JWT/.test(error.message) ? 'UNAUTHENTICATED' : 'NETWORK';
    if (code === 'TARGET_UNAUTHORIZED') {
      // 웹에서 이 설치를 해제했다. 다음 등록은 새 비밀값으로 새 설치를 만든다.
      await area.remove(registrationKey(userId));
    }
    throw new RegisterError(code);
  }
  const result = data as { id: string; name: string };
  const registered: ReminderRegistration = { secret: pending.secret, name: result.name, targetId: result.id };
  await area.set({ [registrationKey(userId)]: registered });
  return registered;
}

export function describeRegisterError(reason: unknown): string {
  const code = reason instanceof RegisterError ? reason.code : 'NETWORK';
  switch (code) {
    case 'INVALID_NAME': return `이름은 1~${MAX_TARGET_NAME}자로 적어 주세요.`;
    case 'TOO_MANY_TARGETS': return '알람 받을 Chrome은 10개까지 등록할 수 있습니다. 웹에서 쓰지 않는 설치를 해제해 주세요.';
    case 'TARGET_UNAUTHORIZED': return '웹에서 이 Chrome의 알람 받기를 해제했습니다. 다시 등록하면 새 설치로 등록됩니다.';
    case 'UNAUTHENTICATED': return '로그인이 만료됐습니다. 웹에서 다시 연결해 주세요.';
    default: return '등록하지 못했습니다. 연결을 확인하고 다시 눌러 주세요.';
  }
}
