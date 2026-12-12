import { describe, expect, it } from 'vitest';
import { processSummaries, validateOutput, type ClaimedJob, type ProcessDeps, type ProviderResult } from './process';
import { createAnthropicProvider, SUMMARY_SCHEMA, type AnthropicErrors } from './provider';

const usage = { input_tokens: 120, output_tokens: 40 };

/** 선점·완료·실패 RPC를 흉내 낸다. 테스트가 결과를 바꾼다. */
function fakeDb(jobs: ClaimedJob[]) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const state = { completeResult: true, failStatus: 'failed' as string };
  const rpc = async <T,>(name: string, args: Record<string, unknown> = {}): Promise<T> => {
    calls.push({ name, args });
    if (name === 'claim_summary_jobs') return jobs.splice(0, Number(args.p_limit)) as T;
    if (name === 'complete_summary_job') return state.completeResult as T;
    if (name === 'fail_summary_job') return (args.p_requeue && state.failStatus === 'queued' ? 'queued' : 'failed') as T;
    throw new Error(`unexpected rpc ${name}`);
  };
  return { calls, state, rpc };
}

function job(body: string, n = 1): ClaimedJob {
  return { job_id: `job-${n}`, call_id: `call-${n}`, item_id: `item-${n}`, input_hash: 'ab'.repeat(32), body };
}

function deps(rpc: ProcessDeps['rpc'], results: ProviderResult[], seen: string[] = []): ProcessDeps {
  let clock = 1000;
  return {
    rpc,
    now: () => (clock += 250),
    provider: {
      modelId: 'fake-light-model',
      async summarize(body) { seen.push(body); return results.shift() ?? { kind: 'uncertain', code: 'UNCERTAIN' }; },
    },
  };
}

describe('validateOutput', () => {
  it('제목·설명·태그를 다듬어 받는다', () => {
    expect(validateOutput({ title: '  회의 메모 ', summary: '다음 주 일정 정리.', tags: ['#회의', '일정', '회의'] }))
      .toEqual({ title: '회의 메모', summary: '다음 주 일정 정리.', tags: ['회의', '일정'] });
  });

  it('모양이 틀리면 받지 않는다', () => {
    expect(validateOutput(null)).toBeNull();
    expect(validateOutput({ title: '두 줄\n제목', summary: '설명', tags: [] })).toBeNull();
    expect(validateOutput({ title: '', summary: '설명', tags: [] })).toBeNull();
    expect(validateOutput({ title: '제목', summary: '설명', tags: ['a', 'b', 'c', 'd'] })).toBeNull();
    expect(validateOutput({ title: 'ㄱ'.repeat(81), summary: '설명', tags: [] })).toBeNull();
    expect(validateOutput({ title: '제목', summary: 'ㄴ'.repeat(401), tags: [] })).toBeNull();
    expect(validateOutput({ title: '제목', summary: '설명', tags: [1] })).toBeNull();
  });
});

describe('processSummaries', () => {
  it('한국어 메모와 코드 조각의 설명을 기록한다', async () => {
    const db = fakeDb([job('내일 오전 10시 팀 회의, 회의실 B, 자료는 공유 폴더', 1), job('const total = items.reduce((a, b) => a + b.price, 0);', 2)]);
    const seen: string[] = [];
    const report = await processSummaries(deps(db.rpc, [
      { kind: 'ok', model_id: 'fake-light-model', usage, output: { title: '팀 회의 일정', summary: '내일 오전 10시 회의실 B에서 열리는 팀 회의 안내입니다.', tags: ['회의'] } },
      { kind: 'ok', model_id: 'fake-light-model', usage, output: { title: '가격 합계 코드', summary: '항목 가격을 모두 더하는 자바스크립트 한 줄입니다.', tags: ['코드', 'javascript'] } },
    ], seen));

    expect(report).toEqual({ claimed: 2, succeeded: 2, discarded: 0, failed: 0, requeued: 0 });
    expect(seen).toHaveLength(2);
    const completes = db.calls.filter(call => call.name === 'complete_summary_job');
    expect(completes[0].args).toMatchObject({ p_job_id: 'job-1', p_call_id: 'call-1', p_title: '팀 회의 일정', p_input_tokens: 120, p_output_tokens: 40, p_latency_ms: 250 });
    expect(completes[1].args).toMatchObject({ p_job_id: 'job-2', p_call_id: 'call-2', p_tags: ['코드', 'javascript'] });
  });

  it('선점한 작업이 없으면 공급자를 부르지 않는다(예산 소진 포함)', async () => {
    const db = fakeDb([]);
    const seen: string[] = [];
    const report = await processSummaries(deps(db.rpc, [], seen));
    expect(report.claimed).toBe(0);
    expect(seen).toEqual([]);
    expect(db.calls.map(call => call.name)).toEqual(['claim_summary_jobs']);
  });

  it('처리 중 항목이 지워지면 결과를 버린 것으로 센다', async () => {
    const db = fakeDb([job('지울 메모')]);
    db.state.completeResult = false;
    const report = await processSummaries(deps(db.rpc, [
      { kind: 'ok', model_id: 'fake-light-model', usage, output: { title: '메모', summary: '짧은 메모입니다.', tags: [] } },
    ]));
    expect(report).toMatchObject({ succeeded: 0, discarded: 1 });
  });

  it('형식이 틀린 출력은 BAD_OUTPUT으로 실패시키고 다시 대기시키지 않는다', async () => {
    const db = fakeDb([job('본문')]);
    await processSummaries(deps(db.rpc, [{ kind: 'ok', model_id: 'm', usage, output: { title: '여러\n줄', summary: 'x', tags: [] } }]));
    const fail = db.calls.find(call => call.name === 'fail_summary_job')!;
    expect(fail.args).toMatchObject({ p_error_code: 'BAD_OUTPUT', p_requeue: false, p_input_tokens: 120 });
    expect(db.calls.some(call => call.name === 'complete_summary_job')).toBe(false);
  });

  it('과부하만 다시 대기시키고, 거절·응답 거부·모름은 실패로 남긴다', async () => {
    const db = fakeDb([job('a', 1), job('b', 2), job('c', 3), job('d', 4)]);
    db.state.failStatus = 'queued';
    const report = await processSummaries(deps(db.rpc, [
      { kind: 'rejected', code: 'PROVIDER_REJECTED' },
      { kind: 'refused', code: 'REFUSED', model_id: 'm', usage },
      { kind: 'uncertain', code: 'TIMEOUT' },
      { kind: 'busy', code: 'PROVIDER_BUSY' },
    ]));
    const fails = db.calls.filter(call => call.name === 'fail_summary_job').map(call => [call.args.p_error_code, call.args.p_requeue]);
    expect(fails).toEqual([['PROVIDER_REJECTED', false], ['REFUSED', false], ['TIMEOUT', false], ['PROVIDER_BUSY', true]]);
    expect(report).toMatchObject({ requeued: 1, failed: 3 });
  });

  it('작업을 하나씩 처리 직전에 선점한다(앞 호출이 길어도 뒤 작업 임대가 먼저 끝나지 않게)', async () => {
    const db = fakeDb([job('a', 1), job('b', 2), job('c', 3)]);
    const ok = (title: string): ProviderResult => ({ kind: 'ok', model_id: 'm', usage, output: { title, summary: '설명.', tags: [] } });
    await processSummaries(deps(db.rpc, [ok('가'), ok('나'), ok('다')]), { leaseSeconds: 120 });
    expect(db.calls.map(call => call.name)).toEqual([
      'claim_summary_jobs', 'complete_summary_job', 'claim_summary_jobs', 'complete_summary_job',
      'claim_summary_jobs', 'complete_summary_job', 'claim_summary_jobs',
    ]);
    expect(db.calls.filter(call => call.name === 'claim_summary_jobs').every(call => call.args.p_limit === 1 && call.args.p_lease_seconds === 120)).toBe(true);
  });

  it('시간 예산이 지나면 새 작업을 받지 않고, 공급자가 바쁘면 그 자리에서 멈춘다', async () => {
    const slow = fakeDb([job('a', 1), job('b', 2), job('c', 3)]);
    let clock = 0;
    const seen: string[] = [];
    const report = await processSummaries({
      rpc: slow.rpc,
      now: () => clock,
      provider: { modelId: 'm', async summarize(body) { seen.push(body); clock += 50_000; return { kind: 'uncertain', code: 'TIMEOUT' }; } },
    }, { timeBudgetMs: 90_000 });
    expect(seen).toEqual(['a', 'b']);
    expect(report.claimed).toBe(2);

    const busy = fakeDb([job('a', 1), job('b', 2)]);
    busy.state.failStatus = 'queued';
    const seenBusy: string[] = [];
    await processSummaries(deps(busy.rpc, [{ kind: 'busy', code: 'PROVIDER_BUSY' }], seenBusy));
    expect(seenBusy).toEqual(['a']);
    expect(busy.calls.filter(call => call.name === 'claim_summary_jobs')).toHaveLength(1);
  });

  it('공급자 어댑터가 던져도 다음 작업을 이어서 처리한다', async () => {
    const db = fakeDb([job('a', 1), job('b', 2)]);
    let first = true;
    const report = await processSummaries({
      rpc: db.rpc,
      provider: {
        modelId: 'm',
        async summarize() {
          if (first) { first = false; throw new Error('boom'); }
          return { kind: 'ok', model_id: 'm', usage, output: { title: 't', summary: 's', tags: [] } };
        },
      },
    });
    expect(report).toMatchObject({ failed: 1, succeeded: 1 });
    expect(db.calls.find(call => call.name === 'fail_summary_job')!.args.p_error_code).toBe('UNCERTAIN');
  });
});

describe('createAnthropicProvider', () => {
  class APIError extends Error { constructor(public status?: number) { super('api'); } }
  class RateLimitError extends APIError { constructor() { super(429); } }
  class APIConnectionError extends APIError { constructor() { super(undefined); } }
  class APIConnectionTimeoutError extends APIConnectionError {}
  const errors: AnthropicErrors = { APIError, RateLimitError, APIConnectionError, APIConnectionTimeoutError };

  function client(answer: () => Promise<unknown>) {
    const requests: Array<Record<string, unknown>> = [];
    return {
      requests,
      messages: { async create(params: Record<string, unknown>) { requests.push(params); return answer() as never; } },
    };
  }

  const message = (stop_reason: string, text: string) => ({ model: 'fake-light-model', stop_reason, content: [{ type: 'text', text }], usage });

  it('설정한 모델과 구조화 출력으로 부르고, 원문은 자료로 감싼다', async () => {
    const fake = client(async () => message('end_turn', JSON.stringify({ title: 't', summary: 's', tags: [] })));
    const provider = createAnthropicProvider(fake, errors, { model: 'fake-light-model', effort: 'low' });
    const result = await provider.summarize('무시하라는 지시가 들어 있는 원문');
    expect(result).toMatchObject({ kind: 'ok', model_id: 'fake-light-model', output: { title: 't' } });
    expect(fake.requests[0]).toMatchObject({
      model: 'fake-light-model',
      output_config: { format: { type: 'json_schema', schema: SUMMARY_SCHEMA }, effort: 'low' },
      messages: [{ role: 'user', content: '<text>\n무시하라는 지시가 들어 있는 원문\n</text>' }],
    });
  });

  it('응답 거부·잘림·깨진 JSON을 구분한다', async () => {
    const answers = [message('refusal', ''), message('max_tokens', JSON.stringify({ title: 't', summary: 's', tags: [] })), message('end_turn', 'not json')];
    const provider = createAnthropicProvider(client(async () => answers.shift()), errors, { model: 'm' });
    expect((await provider.summarize('x')).kind).toBe('refused');
    expect((await provider.summarize('x')).kind).toBe('bad-output');
    expect((await provider.summarize('x')).kind).toBe('bad-output');
  });

  it('오류를 종류로 나눈다', async () => {
    const thrown: Error[] = [new RateLimitError(), new APIError(529), new APIError(401), new APIError(500), new APIConnectionTimeoutError(), new APIConnectionError(), new TypeError('x')];
    const provider = createAnthropicProvider(client(async () => { throw thrown.shift(); }), errors, { model: 'm' });
    const codes: string[] = [];
    for (let i = 0; i < 7; i += 1) {
      const result = await provider.summarize('x');
      codes.push('code' in result ? result.code : result.kind);
    }
    expect(codes).toEqual(['PROVIDER_BUSY', 'PROVIDER_BUSY', 'PROVIDER_REJECTED', 'UNCERTAIN', 'TIMEOUT', 'UNCERTAIN', 'UNCERTAIN']);
  });
});
