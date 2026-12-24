import type { SupabaseClient } from '@supabase/supabase-js';
import { createAccountKey, openAccountKey, rewrapAccountKey, type WrappedAccountKey } from './crypto';

function valid(data: unknown): data is WrappedAccountKey {
  const value = data as WrappedAccountKey | null;
  return !!value && typeof value.salt === 'string' && typeof value.wrapped_key === 'string' && typeof value.iterations === 'number';
}

// Null means no device of this account has chosen a passphrase yet.
export async function fetchAccountKey(client: SupabaseClient): Promise<WrappedAccountKey | null> {
  const { data, error } = await client.rpc('get_account_key');
  if (error) throw error;
  if (data === null) return null;
  if (!valid(data)) throw new Error('INVALID_ACCOUNT_KEY');
  return data;
}

export async function unlockAccountKey(passphrase: string, ownerId: string, wrapped: WrappedAccountKey): Promise<CryptoKey> {
  return openAccountKey(passphrase, ownerId, wrapped);
}

export async function setUpAccountKey(client: SupabaseClient, passphrase: string, ownerId: string, iterations?: number): Promise<CryptoKey> {
  const created = await createAccountKey(passphrase, ownerId, iterations);
  const { data, error } = await client.rpc('init_account_key', {
    p_salt: created.wrapped.salt,
    p_iterations: created.wrapped.iterations,
    p_wrapped_key: created.wrapped.wrapped_key,
    p_expected_owner: ownerId,
  });
  if (error) throw error;
  if (!valid(data)) throw new Error('INVALID_ACCOUNT_KEY');
  if (data.wrapped_key === created.wrapped.wrapped_key && data.salt === created.wrapped.salt) return created.key;
  // Another device stored its key first; this passphrase must open that one.
  return openAccountKey(passphrase, ownerId, data);
}

// The account key stays the same; only the record that wraps it is replaced. The
// server swaps it only if it still holds the record read here, so two devices
// changing the passphrase at once cannot overwrite each other.
export async function changePassphrase(client: SupabaseClient, currentPassphrase: string, newPassphrase: string, ownerId: string, iterations?: number): Promise<void> {
  const stored = await fetchAccountKey(client);
  if (!stored) throw new Error('INVALID_ACCOUNT_KEY');
  const next = await rewrapAccountKey(currentPassphrase, newPassphrase, ownerId, stored, iterations);
  const { data, error } = await client.rpc('replace_account_key', {
    p_old_wrapped_key: stored.wrapped_key,
    p_salt: next.salt,
    p_iterations: next.iterations,
    p_wrapped_key: next.wrapped_key,
    p_expected_owner: ownerId,
  });
  if (error) throw error;
  if (!valid(data) || data.wrapped_key !== next.wrapped_key) throw new Error('INVALID_ACCOUNT_KEY');
}

export function describeVaultError(error: unknown): string {
  const message = typeof error === 'object' && error !== null && 'message' in error ? String(error.message) : '';
  if (message.includes('WRONG_PASSPHRASE')) return '암호화 문구가 맞지 않습니다. 다시 입력해 주세요.';
  if (message.includes('PASSPHRASE_TOO_SHORT')) return '암호화 문구는 12자 이상이어야 합니다.';
  if (message.includes('PASSPHRASE_UNCHANGED')) return '새 문구가 현재 문구와 같습니다.';
  if (message.includes('KEY_CHANGED_ELSEWHERE')) return '다른 기기에서 방금 문구를 바꿨습니다. 바뀐 문구로 다시 시도해 주세요.';
  if (message.includes('ACCOUNT_CHANGED') || message.includes('AUTH_REQUIRED') || message.includes('JWT')) return '로그인이 변경되었거나 만료되었습니다. 다시 로그인해 주세요.';
  if (message.includes('INVALID_ACCOUNT_KEY')) return '저장된 암호화 키 정보를 읽을 수 없습니다.';
  return '암호화 키를 준비하지 못했습니다. 연결을 확인하고 다시 시도해 주세요.';
}
