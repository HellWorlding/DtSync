import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApiError, type AgentApi, type ClaimedJob, type JobResult } from '../src/api';
import { saveConfig } from '../src/config';
import { runningMarker, type Clock } from '../src/lease';
import type { CliResult } from '../src/providers/claude';
import { runLoop, runOnce, RunnerBusyError, type CliRequest, type RunnerDeps } from '../src/runner';
import { memoryStore } from '../src/secrets';

const DEVICE = '00000000-0000-4000-8000-0000000000d1';
const PROJECT = '00000000-0000-4000-8000-0000000000a1';
const FAKE_SECRET = 'ab'.repeat(32);
const PROMPT = '가짜 프롬프트 원문: 비밀처럼 보이는 문장';
let root: string;
let home: string;
let projectPath: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'dtsync-runner-')));
  home = join(root, 'home');
  projectPath = join(root, 'project');
  await mkdir(projectPath);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function job(n: number, extra: Partial<ClaimedJob> = {}): ClaimedJob {
  return {
    job_id: `00000000-0000-4000-8000-00000000000${n}`, attempt_id: `00000000-0000-4000-8000-0000000000f${n}`,
    project_id: PROJECT, provider: 'claude', prompt: PROMPT, session_id: null, lease_expires_at: new Date().toISOString(), ...extra,
  };
}

/** 가상 시계: wait는 시간을 앞당기고 다음 틱에 돌아온다. jump로 절전을 흉내 낸다. */
function fakeClock() {
  let now = Date.parse('2026-12-12T00:00:00Z');
  const clock: Clock & { jump(ms: number): void; waits: number[] } = {
    waits: [],
    now: () => now,
    wait: async (ms, signal) => {
      clock.waits.push(ms);
      if (signal?.aborted) return;
      await new Promise(resolve => setImmediate(resolve));
      if (signal?.aborted) return;
      now += ms;
    },
    jump(ms) { now += ms; },
  };
  return clock;
}

function fakeJobs(queue: ClaimedJob[]) {
  const finished: Array<{ attemptId: string } & JobResult> = [];
  const calls: string[] = [];
  const control = {
    renew: (_count: number): { cancel_requested: boolean } | AgentApiError | Promise<never> => ({ cancel_requested: false }),
    start: (): AgentApiError | null => null,
    finish: (): AgentApiError | null => null,
  };
  let renewCount = 0;
  const api: Partial<AgentApi> = {
    async claimJob(deviceId, secret) {
      calls.push('claim');
      expect(deviceId).toBe(DEVICE);
      expect(secret).toBe(FAKE_SECRET);
      return queue.shift() ?? null;
    },
    async startJob(_d, _s, attemptId) {
      calls.push(`start ${attemptId}`);
      const error = control.start();
      if (error) throw error;
      return { lease_expires_at: new Date().toISOString() };
    },
    async renewJob(_d, _s, attemptId) {
      calls.push(`renew ${attemptId}`);
      const answer = await control.renew(++renewCount);
      if (answer instanceof AgentApiError) throw answer;
      return { lease_expires_at: new Date().toISOString(), ...answer };
    },
    async finishJob(_d, _s, attemptId, result) {
      calls.push(`finish ${attemptId} ${result.outcome}`);
      const error = control.finish();
      if (error) throw error;
      finished.push({ attemptId, ...result });
      return {};
    },
  };
  return { api: api as AgentApi, finished, calls, control };
}

async function setup(queue: ClaimedJob[], cli: (request: CliRequest) => Promise<CliResult>) {
  await saveConfig(home, {
    version: 1, supabaseUrl: 'https://fake.supabase.example.test', publishableKey: 'sb_publishable_fake',
    device: { id: DEVICE, name: '가짜 맥북' }, projects: { [PROJECT]: { alias: 'demo', path: projectPath } },
  });
  const store = memoryStore();
  await store.set(DEVICE, FAKE_SECRET);
  const jobs = fakeJobs(queue);
  const clock = fakeClock();
  const logs: string[] = [];
  const cliSpy = vi.fn(cli);
  const deps: RunnerDeps = { home, store, api: () => jobs.api, clock, cli: cliSpy, log: line => logs.push(line) };
  return { deps, jobs, clock, logs, cli: cliSpy };
}

const ok: CliResult = { kind: 'ok', summary: '요약 결과', retryAt: null, errorCode: null };
/** 중단 신호가 올 때까지 도는 가짜 CLI. */
const untilAborted = (request: CliRequest) => new Promise<CliResult>(resolve => {
  request.signal.addEventListener('abort', () => resolve({ kind: 'aborted', summary: null, retryAt: null, errorCode: null }), { once: true });
});

describe('작업 실행', () => {
  it('받은 작업을 시작 수락 뒤 등록 폴더에서 실행하고 결과를 보고한다. 로그에 프롬프트를 남기지 않는다', async () => {
    const ctx = await setup([job(1)], async request => {
      expect(await runningMarker.read(home)).toMatchObject({ attempt_id: job(1).attempt_id });
      return ok;
    });
    expect(await runOnce(ctx.deps)).toBe('succeeded');
    expect(ctx.jobs.calls.slice(0, 2)).toEqual(['claim', `start ${job(1).attempt_id}`]);
    expect(ctx.cli).toHaveBeenCalledWith(expect.objectContaining({ cwd: projectPath, prompt: PROMPT, sessionId: null }));
    expect(ctx.jobs.finished).toEqual([{ attemptId: job(1).attempt_id, outcome: 'succeeded', summary: '요약 결과', error_code: null, retry_at: null }]);
    expect(await runningMarker.read(home)).toBeNull();
    expect(ctx.logs.join('\n')).not.toContain('가짜 프롬프트');
    expect(await runOnce(ctx.deps)).toBe('idle');
  });

  it('제한 응답은 limited로, 풀리는 시각을 모르면 retry_at 없이 보고한다', async () => {
    const at = new Date('2026-12-12T05:00:00Z');
    const results: CliResult[] = [
      { kind: 'limited', summary: '제한', retryAt: at, errorCode: 'USAGE_LIMIT' },
      { kind: 'limited', summary: '제한', retryAt: null, errorCode: 'USAGE_LIMIT' },
    ];
    const ctx = await setup([job(1), job(2)], async () => results.shift()!);
    await runOnce(ctx.deps);
    await runOnce(ctx.deps);
    expect(ctx.jobs.finished.map(f => [f.outcome, f.error_code, f.retry_at])).toEqual([
      ['limited', 'USAGE_LIMIT', at.toISOString()],
      ['limited', 'USAGE_LIMIT', null],
    ]);
  });

  it('인증 만료·시간 초과·CLI 없음은 이유 코드와 함께 실패로 보고한다', async () => {
    const results: CliResult[] = [
      { kind: 'auth', summary: '로그인 만료', retryAt: null, errorCode: 'AUTH_EXPIRED' },
      { kind: 'timeout', summary: '시간 초과', retryAt: null, errorCode: 'TIMEOUT' },
      { kind: 'not_found', summary: '없음', retryAt: null, errorCode: 'CLI_NOT_FOUND' },
    ];
    const ctx = await setup([job(1), job(2), job(3)], async () => results.shift()!);
    for (let i = 0; i < 3; i++) await runOnce(ctx.deps);
    expect(ctx.jobs.finished.map(f => [f.outcome, f.error_code])).toEqual([
      ['failed', 'AUTH_EXPIRED'], ['failed', 'TIMEOUT'], ['failed', 'CLI_NOT_FOUND'],
    ]);
  });

  it('실행 중 취소 요청을 받으면 CLI를 멈추고 canceled로 보고한다', async () => {
    const ctx = await setup([job(1)], untilAborted);
    ctx.jobs.control.renew = count => ({ cancel_requested: count >= 2 });
    expect(await runOnce(ctx.deps, { leaseSeconds: 60 })).toBe('canceled');
    expect(ctx.jobs.finished.map(f => f.outcome)).toEqual(['canceled']);
    expect(ctx.jobs.calls.filter(call => call.startsWith('renew'))).toHaveLength(2);
    // 20초 쉬고 갱신, 갱신 응답은 임대가 끝날 시각(40초 뒤)까지만 기다린다.
    expect(ctx.clock.waits.slice(0, 4)).toEqual([20_000, 40_000, 20_000, 40_000]);
  });

  it('절전 뒤 임대가 끝났으면 CLI를 멈추고 결과를 보내지 않는다(중복 실행 방지)', async () => {
    const ctx = await setup([job(1)], untilAborted);
    ctx.jobs.control.renew = () => {
      ctx.clock.jump(30 * 60_000);
      return new AgentApiError('LEASE_EXPIRED');
    };
    expect(await runOnce(ctx.deps)).toBe('lost');
    expect(ctx.jobs.finished).toEqual([]);
    expect(await runningMarker.read(home)).toBeNull();
    expect(ctx.logs.at(-1)).toContain('임대를 잃어');
  });

  it('연결이 끊긴 채 임대 시각이 지나면 잃은 것으로 보고 멈춘다', async () => {
    const ctx = await setup([job(1)], untilAborted);
    ctx.jobs.control.renew = () => new AgentApiError('NETWORK');
    expect(await runOnce(ctx.deps, { leaseSeconds: 60 })).toBe('lost');
    // 20초마다 갱신을 시도하고, 두 번 실패한 뒤 60초가 되면 보내 봐야 늦었으므로 멈춘다.
    expect(ctx.jobs.calls.filter(call => call.startsWith('renew'))).toHaveLength(2);
  });

  it('갱신이 늦게 실패하면 다음 시도까지 임대가 남은 만큼만 기다린다', async () => {
    const ctx = await setup([job(1)], untilAborted);
    const start = ctx.clock.now();
    ctx.jobs.control.renew = count => {
      if (count === 1) return { cancel_requested: false }; // 20초에 갱신, 임대는 80초까지
      ctx.clock.jump(30_000); // 40초에 보낸 갱신이 30초 걸려 실패(70초)
      return new AgentApiError('NETWORK');
    };
    expect(await runOnce(ctx.deps, { leaseSeconds: 60 })).toBe('lost');
    // 20초를 다 쉬면 임대가 끝난 90초까지 실행하게 된다. 남은 10초만 쉬고 80초에 멈춘다.
    expect(ctx.clock.waits).toContain(10_000);
    expect(ctx.clock.now() - start).toBe(80_000);
  });

  it('갱신 요청이 응답 없이 걸려 있어도 임대 시각이 지나면 잃은 것으로 보고 멈춘다', async () => {
    const ctx = await setup([job(1)], untilAborted);
    ctx.jobs.control.renew = () => new Promise<never>(() => undefined);
    expect(await runOnce(ctx.deps, { leaseSeconds: 60 })).toBe('lost');
    expect(ctx.jobs.finished).toEqual([]);
    expect(ctx.jobs.calls.filter(call => call.startsWith('renew'))).toHaveLength(1);
  }, 2_000);

  it('갱신 요청이 걸려 있는 동안 CLI가 끝나면 기다리지 않고 결과를 보고한다', async () => {
    let finishCli: (result: CliResult) => void = () => undefined;
    const ctx = await setup([job(1)], () => new Promise<CliResult>(resolve => { finishCli = resolve; }));
    ctx.jobs.control.renew = () => { setImmediate(() => finishCli(ok)); return new Promise<never>(() => undefined); };
    ctx.clock.wait = async (ms, signal) => {
      // 갱신 마감 대기는 끝나지 않게 둬서(실제 시계처럼) stop()이 걸린 요청을 기다리는지 본다.
      ctx.clock.waits.push(ms);
      if (ms === 20_000) { await new Promise(resolve => setImmediate(resolve)); return; }
      await new Promise<void>(resolve => { if (signal?.aborted) resolve(); else signal?.addEventListener('abort', () => resolve(), { once: true }); });
    };
    expect(await runOnce(ctx.deps, { leaseSeconds: 60 })).toBe('succeeded');
    expect(ctx.jobs.finished.map(f => f.outcome)).toEqual(['succeeded']);
  }, 2_000);

  it('작업을 받는 사이에 실행기를 끄면 CLI를 띄우지 않고 AGENT_STOPPED로 보고한다', async () => {
    const stop = new AbortController();
    const ctx = await setup([job(1)], untilAborted);
    ctx.jobs.control.start = () => { stop.abort(); return null; };
    expect(await runOnce(ctx.deps, { stop: stop.signal })).toBe('failed');
    expect(ctx.cli).not.toHaveBeenCalled();
    expect(ctx.jobs.finished.map(f => [f.outcome, f.error_code])).toEqual([['failed', 'AGENT_STOPPED']]);
  }, 2_000);

  it('결과를 보내지 못하면 로컬에 남겼다가 다음 실행에서 먼저 보낸다', async () => {
    const ctx = await setup([job(1), job(2)], async () => ok);
    ctx.jobs.control.finish = () => new AgentApiError('NETWORK');
    expect(await runOnce(ctx.deps)).toBe('succeeded');
    expect(ctx.jobs.finished).toEqual([]);
    expect(ctx.logs.at(-2)).toContain('아직 보내지 못했습니다');
    const pending = JSON.parse(await readFile(join(home, 'pending-results.json'), 'utf8'));
    expect((await stat(join(home, 'pending-results.json'))).mode & 0o777).toBe(0o600);
    expect(Object.keys(pending.results)).toEqual([job(1).attempt_id]);

    ctx.jobs.control.finish = () => null;
    ctx.jobs.calls.length = 0;
    await runOnce(ctx.deps);
    expect(ctx.jobs.calls[0]).toBe(`finish ${job(1).attempt_id} succeeded`);
    expect(ctx.jobs.finished.map(f => f.attemptId)).toEqual([job(1).attempt_id, job(2).attempt_id]);
  });

  it('보내지 못한 결과가 있는 동안에는 새 작업을 받지 않는다', async () => {
    const ctx = await setup([job(1), job(2)], async () => ok);
    ctx.jobs.control.finish = () => new AgentApiError('NETWORK');
    await runOnce(ctx.deps);
    ctx.jobs.calls.length = 0;
    expect(await runOnce(ctx.deps)).toBe('skipped');
    expect(ctx.jobs.calls.filter(call => call === 'claim')).toEqual([]);
  });

  it('재부팅으로 결과 없이 끊긴 시도는 다시 실행하지 않고 알린다', async () => {
    const ctx = await setup([job(2)], async () => ok);
    await runningMarker.write(home, { job_id: job(1).job_id, attempt_id: job(1).attempt_id, started_at: '2026-12-11T23:00:00Z' });
    expect(await runOnce(ctx.deps)).toBe('succeeded');
    expect(ctx.logs[0]).toContain('결과 없이 끊겼습니다');
    expect(ctx.jobs.calls).not.toContain(`start ${job(1).attempt_id}`);
    expect(ctx.cli).toHaveBeenCalledTimes(1);
  });

  it('프로젝트를 찾을 수 없거나 공급자가 다르면 CLI를 부르지 않고 실패로 보고한다', async () => {
    const ctx = await setup([job(1, { project_id: '00000000-0000-4000-8000-0000000000a9' }), job(2, { provider: 'other' }), job(3)], async () => ok);
    await rm(projectPath, { recursive: true });
    for (let i = 0; i < 3; i++) await runOnce(ctx.deps);
    expect(ctx.jobs.finished.map(f => f.error_code)).toEqual(['PROJECT_MISSING', 'UNSUPPORTED_PROVIDER', 'PROJECT_MISSING']);
    expect(ctx.jobs.calls.filter(call => call.startsWith('start'))).toEqual([]);
    expect(ctx.cli).not.toHaveBeenCalled();
  });

  it('시작 응답이 임대 시간보다 늦게 오면 CLI를 띄우지 않고 잃은 것으로 둔다', async () => {
    const ctx = await setup([job(1)], async () => ok);
    ctx.jobs.control.start = () => { ctx.clock.jump(70_000); return null; };
    expect(await runOnce(ctx.deps, { leaseSeconds: 60 })).toBe('lost');
    expect(ctx.cli).not.toHaveBeenCalled();
    expect(ctx.jobs.finished).toEqual([]);
    expect(ctx.jobs.calls.some(call => call.startsWith('renew'))).toBe(false);
    expect(await runningMarker.read(home)).toBeNull();
  });

  it('시작 응답이 늦으면 임대 마감을 시작 요청을 보낸 시각부터 센다', async () => {
    const ctx = await setup([job(1)], untilAborted);
    const sent = ctx.clock.now();
    ctx.jobs.control.start = () => { ctx.clock.jump(30_000); return null; };
    ctx.jobs.control.renew = () => new AgentApiError('NETWORK');
    expect(await runOnce(ctx.deps, { leaseSeconds: 60 })).toBe('lost');
    expect(ctx.cli).toHaveBeenCalledTimes(1);
    // 응답 시각(30초)부터 세면 90초까지 돈다. 서버 기준 마감인 60초에 멈춘다.
    expect(ctx.clock.now() - sent).toBe(60_000);
  });

  it('시작 전에 취소되었으면 CLI를 부르지 않는다', async () => {
    const ctx = await setup([job(1)], async () => ok);
    ctx.jobs.control.start = () => new AgentApiError('CANCELED');
    expect(await runOnce(ctx.deps)).toBe('canceled');
    expect(ctx.cli).not.toHaveBeenCalled();
    expect(ctx.jobs.finished).toEqual([]);
  });

  it('실행기를 끄면 CLI를 멈추고 AGENT_STOPPED로 보고한다', async () => {
    const stop = new AbortController();
    const ctx = await setup([job(1)], request => { setImmediate(() => stop.abort()); return untilAborted(request); });
    expect(await runOnce(ctx.deps, { stop: stop.signal })).toBe('failed');
    expect(ctx.jobs.finished.map(f => [f.outcome, f.error_code])).toEqual([['failed', 'AGENT_STOPPED']]);
  });

  it('한 맥에서 실행 루프는 하나만 돈다. 끊겼던 동안 쌓인 작업은 루프가 이어서 받는다', async () => {
    const ctx = await setup([job(1), job(2)], async () => ok);
    await writeFile(join(home, 'runner.lock'), `${process.pid}\n`, { mode: 0o600 });
    await expect(runLoop(ctx.deps, { once: true })).rejects.toBeInstanceOf(RunnerBusyError);
    await rm(join(home, 'runner.lock'));

    // 강제로 꺼진 이전 루프의 잠금은 기다리지 않고 치운 뒤 바로 잡는다.
    await writeFile(join(home, 'runner.lock'), '999999999\n', { mode: 0o600 });
    await runLoop(ctx.deps, { once: true });
    expect(ctx.jobs.finished.map(f => f.attemptId)).toEqual([job(1).attempt_id]);
    await expect(stat(join(home, 'runner.lock'))).rejects.toThrow();

    const stop = new AbortController();
    ctx.deps.log = line => { if (line.includes('succeeded') && line.includes(job(2).job_id)) stop.abort(); };
    await runLoop(ctx.deps, { stop: stop.signal, pollMs: 1000 });
    expect(ctx.jobs.finished.map(f => f.attemptId)).toEqual([job(1).attempt_id, job(2).attempt_id]);
    await expect(stat(join(home, 'runner.lock'))).rejects.toThrow();
  });
});
