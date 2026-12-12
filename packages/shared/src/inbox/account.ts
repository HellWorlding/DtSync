import type { SupabaseClient } from '@supabase/supabase-js';

/** erase_my_account 결과. objects는 정리 작업이 Storage에서 지울 원본 수다. */
export interface ErasureReceipt {
  objects: number;
  requested_at: string;
}

/**
 * 계정과 그 계정의 모든 행을 바로 지운다(PR-24).
 * 10분 안에 비밀번호로 다시 로그인한 세션만 부를 수 있고, 아니면 REAUTH_REQUIRED가 난다.
 * 원본 파일은 서버의 정리 작업이 이어서 지운다.
 */
export async function eraseMyAccount(client: SupabaseClient): Promise<ErasureReceipt> {
  const { data, error } = await client.rpc('erase_my_account');
  if (error) throw error;
  return data as ErasureReceipt;
}
