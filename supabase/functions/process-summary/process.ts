// 설명 작업 처리 순서. Deno 함수(index.ts)와 vitest가 함께 쓴다. 공급자 SDK는 provider.ts에만 있다.

export interface ClaimedJob { job_id: string; call_id: string; item_id: string; input_hash: string; body: string }

export interface SummaryOutput { title: string; summary: string; tags: string[] }

export interface Usage { input_tokens: number | null; output_tokens: number | null }

/** 공급자 호출 결과. 실패는 요청이 공급자에 닿았는지에 따라 나눈다. */
export type ProviderResult =
  | { kind: 'ok'; output: unknown; model_id: string; usage: Usage }
  /** 공급자가 처리하지 않았다고 분명히 알림(과부하·속도 제한). 같은 작업을 다시 대기시켜도 된다. */
  | { kind: 'busy'; code: 'PROVIDER_BUSY' }
  /** 공급자가 요청을 거절함(설정·인증 오류 등). 다시 불러도 같다. */
  | { kind: 'rejected'; code: 'PROVIDER_REJECTED' }
  /** 모델이 답하지 않음. 비용은 들었을 수 있다. */
  | { kind: 'refused'; code: 'REFUSED'; model_id: string; usage: Usage }
  /** 응답이 잘렸거나 형식이 맞지 않음. */
  | { kind: 'bad-output'; code: 'BAD_OUTPUT'; model_id: string | null; usage: Usage }
  /** 시간 초과·연결 끊김·서버 오류. 공급자가 처리했는지 알 수 없으므로 자동으로 다시 부르지 않는다. */
  | { kind: 'uncertain'; code: 'UNCERTAIN' | 'TIMEOUT' };

export interface SummaryProvider {
  readonly modelId: string;
  summarize(body: string): Promise<ProviderResult>;
}

export interface ProcessDeps {
  /** service_role 권한의 RPC 호출. 오류면 예외를 던진다. */
  rpc<T>(name: string, args?: Record<string, unknown>): Promise<T>;
  provider: SummaryProvider;
  now?: () => number;
}

export interface ProcessReport { claimed: number; succeeded: number; discarded: number; failed: number; requeued: number }

const TITLE_MAX = 80;
const SUMMARY_MAX = 400;
const TAG_MAX = 20;

/** 모델 출력은 데이터로만 읽는다. 모양이 맞지 않으면 null. 제목은 한 줄, 설명은 두 문장 안쪽, 태그는 셋까지. */
export function validateOutput(raw: unknown): SummaryOutput | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const { title, summary, tags } = raw as Record<string, unknown>;
  if (typeof title !== 'string' || typeof summary !== 'string' || !Array.isArray(tags)) return null;
  const cleanTitle = title.trim();
  const cleanSummary = summary.trim();
  if (!cleanTitle || /[\r\n]/.test(cleanTitle) || [...cleanTitle].length > TITLE_MAX) return null;
  if (!cleanSummary || [...cleanSummary].length > SUMMARY_MAX) return null;
  if (tags.length > 3) return null;
  const cleanTags: string[] = [];
  for (const tag of tags) {
    if (typeof tag !== 'string') return null;
    const t = tag.trim().replace(/^#/, '');
    if (!t || [...t].length > TAG_MAX || /[\r\n]/.test(t)) return null;
    if (!cleanTags.includes(t)) cleanTags.push(t);
  }
  return { title: cleanTitle, summary: cleanSummary, tags: cleanTags };
}

/**
 * 작업을 하나씩 선점해 바로 처리한다. 한꺼번에 선점하면 앞 작업의 호출이 길어질 때 뒤 작업의 임대가 먼저 끝나
 * 다음 정리 때 WORKER_LOST가 되고 결과가 버려지므로, 임대는 처리 직전에만 받는다(임대 120초 > 호출 제한 60초).
 * timeBudgetMs가 지나면 새 작업을 받지 않는다. 공급자가 바쁘다고 하면 같은 호출에서 더 받지 않는다.
 */
export async function processSummaries(
  deps: ProcessDeps,
  options: { limit?: number; leaseSeconds?: number; timeBudgetMs?: number } = {},
): Promise<ProcessReport> {
  const now = deps.now ?? Date.now;
  const report: ProcessReport = { claimed: 0, succeeded: 0, discarded: 0, failed: 0, requeued: 0 };
  const limit = options.limit ?? 5;
  const begin = now();
  while (report.claimed < limit && now() - begin < (options.timeBudgetMs ?? 60_000)) {
    const claimed = await deps.rpc<ClaimedJob[]>('claim_summary_jobs', {
      p_limit: 1, p_lease_seconds: options.leaseSeconds ?? 120,
    }) ?? [];
    const job = claimed[0];
    if (!job) break;
    report.claimed += 1;
    if (await processOne(deps, job, report) === 'busy') break;
  }
  return report;
}

async function processOne(deps: ProcessDeps, job: ClaimedJob, report: ProcessReport): Promise<'busy' | 'done'> {
  const now = deps.now ?? Date.now;
  const started = now();
  let result: ProviderResult;
  try {
    result = await deps.provider.summarize(job.body);
  } catch {
    // 공급자 어댑터 밖의 예외도 닿았는지 모르는 실패로 본다.
    result = { kind: 'uncertain', code: 'UNCERTAIN' };
  }
  const latency = Math.max(0, Math.round(now() - started));

  if (result.kind === 'ok') {
    const output = validateOutput(result.output);
    if (output) {
      const recorded = await deps.rpc<boolean>('complete_summary_job', {
        p_job_id: job.job_id, p_call_id: job.call_id, p_input_hash: job.input_hash, p_model_id: result.model_id,
        p_title: output.title, p_summary: output.summary, p_tags: output.tags,
        p_input_tokens: result.usage.input_tokens, p_output_tokens: result.usage.output_tokens, p_latency_ms: latency,
      });
      if (recorded) report.succeeded += 1; else report.discarded += 1;
      return 'done';
    }
    result = { kind: 'bad-output', code: 'BAD_OUTPUT', model_id: result.model_id, usage: result.usage };
  }

  const usage = 'usage' in result ? result.usage : { input_tokens: null, output_tokens: null };
  const modelId = 'model_id' in result ? result.model_id : deps.provider.modelId;
  const status = await deps.rpc<string>('fail_summary_job', {
    p_job_id: job.job_id, p_call_id: job.call_id, p_error_code: result.code, p_requeue: result.kind === 'busy',
    p_model_id: modelId, p_input_tokens: usage.input_tokens, p_output_tokens: usage.output_tokens, p_latency_ms: latency,
  });
  if (status === 'queued') report.requeued += 1; else report.failed += 1;
  return result.kind === 'busy' ? 'busy' : 'done';
}
