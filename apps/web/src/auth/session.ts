import { createClient, type SupabaseClient } from '@supabase/supabase-js';

const url = import.meta.env.VITE_SUPABASE_URL;
const key = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;

export const supabase = url && key ? createClient(url, key) : null;

export const DEVICE_NAME_MAX = 80;

type ReadableStorage = Pick<Storage, 'getItem'>;
type WritableStorage = Pick<Storage, 'setItem' | 'removeItem'>;

function browserStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function deviceNameKey(userId: string): string {
  return `dtsync:device:${userId}`;
}

export function normalizeDeviceName(name: string): string {
  return name.trim().slice(0, DEVICE_NAME_MAX);
}

/** 계정별 기기 이름. 저장소를 읽을 수 없으면 빈 이름으로 시작한다. */
export function getDeviceName(userId: string, storage: ReadableStorage | null = browserStorage()): string {
  try {
    return storage?.getItem(deviceNameKey(userId)) ?? '';
  } catch {
    return '';
  }
}

/** 계정별 기기 이름을 저장한다. 빈 이름은 지운다. 저장 실패는 호출자에게 알린다. */
export function setDeviceName(userId: string, name: string, storage: WritableStorage | null = browserStorage()): string {
  if (!storage) throw new Error('storage unavailable');
  const normalized = normalizeDeviceName(name);
  if (normalized) storage.setItem(deviceNameKey(userId), normalized);
  else storage.removeItem(deviceNameKey(userId));
  return normalized;
}

/** 이 기기에서만 로그아웃한다. 실시간 구독을 먼저 끊어 다음 계정에 이전 계정 이벤트가 섞이지 않게 한다. */
export async function signOutHere(client: Pick<SupabaseClient, 'removeAllChannels' | 'auth'>): Promise<boolean> {
  await client.removeAllChannels();
  const { error } = await client.auth.signOut({ scope: 'local' });
  return !error;
}

/**
 * 지운 계정이 이 브라우저에 남긴 값을 지운다(PR-24): 기기 이름과 이어 보내기 주소.
 * 이어 보내기 키는 tus-js-client 형식(`tus::<지문>::<임의값>`)이고 지문은 `dtsync-tus:<계정>/...`이다.
 */
export function forgetAccountHere(userId: string, storage: Storage | null = browserStorage()): void {
  if (!storage) return;
  try {
    const uploadPrefix = `tus::dtsync-tus:${userId}/`;
    const keys: string[] = [];
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (key === deviceNameKey(userId) || key?.startsWith(uploadPrefix)) keys.push(key);
    }
    for (const key of keys) storage.removeItem(key);
  } catch {
    // 저장소를 쓸 수 없으면 남길 것도 없다.
  }
}
