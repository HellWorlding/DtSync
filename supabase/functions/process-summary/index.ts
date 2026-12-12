// Supabase Edge Function: 대기 중인 설명 작업을 처리한다.
// pg_cron(20261212001300_summary_worker.sql)이 SUMMARY_SECRET으로 부른다. 다른 호출은 거절한다.
// 필요한 함수 비밀: SUMMARY_SECRET, ANTHROPIC_API_KEY, SUMMARY_MODEL(경량 모델 ID). SUMMARY_EFFORT는 선택.
import Anthropic from 'npm:@anthropic-ai/sdk@1.20.0';
import { createClient } from 'npm:@supabase/supabase-js@2.120.0';
import { processSummaries } from './process.ts';
import { createAnthropicProvider } from './provider.ts';

function sameSecret(given: string, expected: string): boolean {
  const a = new TextEncoder().encode(given);
  const b = new TextEncoder().encode(expected);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

Deno.serve(async (request: Request) => {
  const expected = Deno.env.get('SUMMARY_SECRET');
  const given = (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (request.method !== 'POST' || !expected || !sameSecret(given, expected)) {
    return new Response('forbidden', { status: 403 });
  }
  const model = Deno.env.get('SUMMARY_MODEL');
  const apiKey = Deno.env.get('ANTHROPIC_API_KEY');
  // 설정이 없으면 작업을 선점하지 않아, 설정한 뒤 그대로 처리된다.
  if (!model || !apiKey) return new Response('summary provider not configured', { status: 503 });

  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  // 재시도는 처리기가 정한다. SDK가 몰래 다시 부르면 공급자에 닿았는지 알 수 없게 된다.
  const anthropic = new Anthropic({ apiKey, maxRetries: 0, timeout: 60_000 });
  const provider = createAnthropicProvider(anthropic as never, Anthropic, {
    model, effort: Deno.env.get('SUMMARY_EFFORT') || null,
  });
  try {
    const report = await processSummaries({
      async rpc(name, args) {
        const { data, error } = await db.rpc(name, args);
        if (error) throw error;
        return data;
      },
      provider,
    }, { limit: 5, leaseSeconds: 120 });
    // 원문과 결과는 남기지 않고 개수만 돌려준다.
    return Response.json(report);
  } catch (error) {
    console.error('summary worker failed', error instanceof Error ? error.message : error);
    return new Response('summary worker failed', { status: 500 });
  }
});
