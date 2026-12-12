// 예약 작업 한 건을 받아 실행하고 결과를 보고한다. `dtsync-agent run`이 이것을 되풀이한다.
import { AgentApiError, type AgentApi, type ClaimedJob, type JobResult } from './api.js';
import { withFileLock } from './config.js';
import { keepLease, loadPending, runningMarker, savePending, type Clock, type LeaseEnd } from './lease.js';
import { credentials, type AgentDeps } from './pair.js';
import { resolveProject } from './projects.js';
import type { CliResult } from './providers/claude.js';

export interface CliRequest { cwd: string; prompt: string; sessionId: string | null; signal: AbortSignal; timeoutMs: number }

export interface RunnerDeps extends AgentDeps {
  clock: Clock;
  /** 공급자 CLI 실행. 기본은 providers/claude.ts의 runClaude. */
  cli(request: CliRequest): Promise<CliResult>;
  /** 작업 ID와 상태만 남긴다. 프롬프트·출력 원문은 넘기지 않는다. */
  log(line: string): void;
}

export interface RunOptions {
  leaseSeconds?: number;
  timeoutMs?: number;
  /** 실행기를 끌 때(Ctrl-C 등). 실행 중이면 CLI를 멈추고 AGENT_STOPPED로 보고한다. */
  stop?: AbortSignal;
}

export type RunOutcome = 'idle' | 'succeeded' | 'failed' | 'limited' | 'canceled' | 'lost' | 'skipped';

type Creds = Awaited<ReturnType<typeof credentials>>;

const DROP_ON = new Set(['ALREADY_FINISHED', 'STALE_ATTEMPT', 'ATTEMPT_NOT_FOUND', 'NOT_STARTED', 'CANCEL_NOT_REQUESTED']);

/** 보내지 못한 결과를 서버로 보낸다. 네트워크 오류면 남겨 두고 다음에 다시 보낸다. 남은 개수를 돌려준다. */
export async function flushPending(deps: RunnerDeps, creds: Creds): Promise<number> {
  const file = await loadPending(deps.home);
  for (const [attemptId, result] of Object.entries(file.results)) {
    const { job_id: _jobId, ...payload } = result;
    try {
      await creds.api.finishJob(creds.config.device!.id, creds.secret, attemptId, payload);
      deps.log(`작업 ${result.job_id}: ${result.outcome} 보고함`);
      delete file.results[attemptId];
    } catch (error) {
      const code = error instanceof AgentApiError ? error.code : 'SERVER';
      if (!DROP_ON.has(code)) break;
      deps.log(`작업 ${result.job_id}: 서버가 결과를 받지 않았습니다(${code}). 웹에서 상태를 확인하세요.`);
      delete file.results[attemptId];
    }
  }
  await savePending(deps.home, file);
  return Object.keys(file.results).length;
}

/** 결과를 먼저 로컬에 남긴 뒤 보낸다. 보내기 전에 꺼져도 다음 실행 때 보낸다. */
async function report(deps: RunnerDeps, creds: Creds, job: ClaimedJob, result: JobResult) {
  const file = await loadPending(deps.home);
  file.results[job.attempt_id] = { ...result, job_id: job.job_id };
  await savePending(deps.home, file);
  await runningMarker.clear(deps.home);
  for (let attempt = 1; attempt <= 3; attempt++) {
    if ((await flushPending(deps, creds)) === 0) return;
    await deps.clock.wait(2000 * attempt);
  }
  deps.log(`작업 ${job.job_id}: 결과를 아직 보내지 못했습니다. 연결되면 다시 보냅니다.`);
}

function failure(code: string, summary: string): JobResult {
  return { outcome: 'failed', summary, error_code: code, retry_at: null };
}

function toResult(cli: CliResult): JobResult {
  if (cli.kind === 'ok') return { outcome: 'succeeded', summary: cli.summary, error_code: null, retry_at: null };
  if (cli.kind === 'limited') return { outcome: 'limited', summary: cli.summary, error_code: cli.errorCode, retry_at: cli.retryAt?.toISOString() ?? null };
  return failure(cli.errorCode ?? 'CLI_ERROR', cli.summary ?? 'Claude Code가 오류로 끝났습니다.');
}

export async function runOnce(deps: RunnerDeps, options: RunOptions = {}): Promise<RunOutcome> {
  const leaseSeconds = options.leaseSeconds ?? 120;
  const creds = await credentials(deps);
  const deviceId = creds.config.device!.id;
  const api: AgentApi = creds.api;

  // 재부팅 등으로 결과 없이 끊긴 시도는 다시 실행하지 않는다. 서버가 임대 만료 뒤 확인 필요로 돌린다.
  const pending = await loadPending(deps.home);
  const marker = await runningMarker.read(deps.home);
  if (marker && !pending.results[marker.attempt_id]) {
    deps.log(`작업 ${marker.job_id}: 이전 실행이 결과 없이 끊겼습니다. 자동으로 다시 실행하지 않으니 웹에서 확인 후 재개하세요.`);
    await runningMarker.clear(deps.home);
  }
  if ((await flushPending(deps, creds)) > 0) return 'skipped';
  if (options.stop?.aborted) return 'skipped';

  const job = await api.claimJob(deviceId, creds.secret, leaseSeconds);
  if (!job) return 'idle';
  deps.log(`작업 ${job.job_id}: 받음`);

  if (job.provider !== 'claude') {
    await report(deps, creds, job, failure('UNSUPPORTED_PROVIDER', '이 실행기는 Claude Code만 실행합니다.'));
    return 'failed';
  }
  const cwd = job.project_id ? await resolveProject(creds.config, job.project_id) : null;
  if (!cwd) {
    await report(deps, creds, job, failure('PROJECT_MISSING', '이 맥에서 프로젝트 폴더를 찾지 못했습니다. project list로 확인하세요.'));
    return 'failed';
  }

  // 서버는 요청을 처리한 시각부터 임대를 센다. 응답이 늦게 와도 넘치지 않게 보내기 직전 시각을 임대 시작으로 잡는다.
  const startSentAt = deps.clock.now();
  try {
    await api.startJob(deviceId, creds.secret, job.attempt_id, leaseSeconds);
  } catch (error) {
    if (error instanceof AgentApiError && (error.code === 'CANCELED' || error.code === 'STALE_ATTEMPT')) {
      deps.log(`작업 ${job.job_id}: 시작 전에 취소되었거나 다른 시도로 넘어갔습니다.`);
      return 'canceled';
    }
    throw error;
  }
  if (deps.clock.now() >= startSentAt + leaseSeconds * 1000) {
    // 시작 응답이 임대 시간보다 늦게 왔다. 서버는 이미 이 시도를 끝난 것으로 볼 수 있으니 CLI를 띄우지 않는다.
    deps.log(`작업 ${job.job_id}: 시작 응답이 늦어 임대가 끝났습니다. 실행하지 않았으니 웹에서 확인 후 재개하세요.`);
    return 'lost';
  }
  await runningMarker.write(deps.home, { job_id: job.job_id, attempt_id: job.attempt_id, started_at: new Date(deps.clock.now()).toISOString() });
  deps.log(`작업 ${job.job_id}: 실행 시작`);

  const abort = new AbortController();
  let leaseEnd: LeaseEnd = null;
  const lease = keepLease({
    api, deviceId, secret: creds.secret, attemptId: job.attempt_id, leaseSeconds,
    startedAt: startSentAt, clock: deps.clock,
    onEnd(reason) { leaseEnd = reason; abort.abort(); },
  });
  const onStop = () => abort.abort();
  options.stop?.addEventListener('abort', onStop, { once: true });
  // 받기·시작 요청을 기다리는 사이에 이미 중지 신호가 왔으면 abort 이벤트가 다시 오지 않으므로 여기서 바로 멈춘다.
  if (options.stop?.aborted) abort.abort();
  let cli: CliResult;
  try {
    cli = abort.signal.aborted
      ? { kind: 'aborted', summary: null, retryAt: null, errorCode: null }
      : await deps.cli({ cwd, prompt: job.prompt, sessionId: job.session_id, signal: abort.signal, timeoutMs: options.timeoutMs ?? 30 * 60_000 });
  } finally {
    options.stop?.removeEventListener('abort', onStop);
    await lease.stop();
  }

  const ended = leaseEnd as LeaseEnd;
  if (ended === 'lost') {
    // 서버가 이 시도를 더는 인정하지 않는다. 결과를 보내지 않고, 사용자가 웹에서 확인하게 둔다.
    await runningMarker.clear(deps.home);
    deps.log(`작업 ${job.job_id}: 임대를 잃어 멈췄습니다. 웹에서 확인 후 재개하세요.`);
    return 'lost';
  }
  let result: JobResult;
  if (ended === 'cancel-requested') result = { outcome: 'canceled', summary: '요청대로 실행을 멈췄습니다.', error_code: null, retry_at: null };
  else if (cli.kind === 'aborted') result = failure('AGENT_STOPPED', '맥의 실행기가 꺼져 실행을 멈췄습니다.');
  else result = toResult(cli);
  await report(deps, creds, job, result);
  deps.log(`작업 ${job.job_id}: ${result.outcome}${result.error_code ? ` (${result.error_code})` : ''}`);
  return result.outcome;
}

export class RunnerBusyError extends Error {
  readonly code = 'RUNNER_BUSY';
  constructor() { super('이 맥에서 dtsync-agent run이 이미 돌고 있습니다.'); }
}

/** 작업을 계속 기다리며 하나씩 실행한다. 한 맥에서 한 루프만 돈다. */
export async function runLoop(deps: RunnerDeps, options: RunOptions & { pollMs?: number; once?: boolean } = {}) {
  return withFileLock(deps.home, 'runner.lock', async () => {
    let backoff = 0;
    for (;;) {
      if (options.stop?.aborted) return;
      let outcome: RunOutcome;
      try {
        outcome = await runOnce(deps, options);
        backoff = 0;
      } catch (error) {
        if (!(error instanceof AgentApiError) || (error.code !== 'NETWORK' && error.code !== 'SERVER')) throw error;
        backoff = Math.min(backoff ? backoff * 2 : 5000, 5 * 60_000);
        deps.log(`서버에 연결하지 못했습니다. ${Math.round(backoff / 1000)}초 뒤 다시 시도합니다.`);
        await deps.clock.wait(backoff, options.stop);
        continue;
      }
      if (options.once) return;
      // 할 일이 없으면 잠시 쉰다. 끊겼던 동안의 queued 작업은 다음 claim에서 받는다.
      if (outcome === 'idle' || outcome === 'skipped') await deps.clock.wait(options.pollMs ?? 30_000, options.stop);
    }
  }, { waitMs: 0 }, () => new RunnerBusyError());
}
