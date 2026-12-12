// Supabase Edge Function: 만료 업로드와 삭제 파일 정리.
// pg_cron(20261212000900_schedule_cleanup.sql)이 CLEANUP_SECRET으로 호출한다. 다른 호출은 거절한다.
import { createClient } from 'npm:@supabase/supabase-js@2.120.0';
import { runCleanup } from './cleanup.ts';

const BUCKET = 'inbox-files';

function sameSecret(given: string, expected: string): boolean {
  const a = new TextEncoder().encode(given);
  const b = new TextEncoder().encode(expected);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

Deno.serve(async (request: Request) => {
  const expected = Deno.env.get('CLEANUP_SECRET');
  const given = (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (request.method !== 'POST' || !expected || !sameSecret(given, expected)) {
    return new Response('forbidden', { status: 403 });
  }

  const client = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  try {
    const report = await runCleanup({
      async rpc(name, args) {
        const { data, error } = await client.rpc(name, args);
        if (error) throw error;
        return data;
      },
      async remove(keys) {
        const { error } = await client.storage.from(BUCKET).remove(keys);
        if (error) throw error;
      },
    });
    // 키 목록 대신 개수만 남긴다.
    return Response.json({ ...report, failed: report.failed.length, erasedFailed: report.erasedFailed.length });
  } catch (error) {
    console.error('cleanup failed', error instanceof Error ? error.message : error);
    return new Response('cleanup failed', { status: 500 });
  }
});
