// 실행 중 임대 갱신과, 서버에 아직 못 보낸 결과의 로컬 보관.
import { readFile, rename, unlink, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { AgentApiError, type AgentApi, type JobResult } from './api.js';

export interface Clock {
  now(): number;
  /** ms 동안 기다린다. signal이 끊기면 바로 돌아온다. */
  wait(ms: number, signal?: AbortSignal): Promise<void>;
}

export const realClock: Clock = {
  now: () => Date.now(),
  wait: (ms, signal) => new Promise(resolve => {
    if (signal?.aborted) { resolve(); return; }
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); }
    signal?.addEventListener('abort', done, { once: true });
  }),
};

export type LeaseEnd = 'cancel-requested' | 'lost' | null;

const EXPIRED = Symbol('lease-expired');

/** promise가 ms 안에 끝나지 않거나 signal이 끊기면 EXPIRED를 돌려준다. 늦게 끝난 promise의 결과는 버린다. */
async function untilDeadline<T>(promise: Promise<T>, clock: Clock, ms: number, signal: AbortSignal): Promise<T | typeof EXPIRED> {
  const timer = new AbortController();
  const onStop = () => timer.abort();
  signal.addEventListener('abort', onStop, { once: true });
  promise.catch(() => undefined);
  try {
    return await Promise.race([promise, clock.wait(Math.max(0, ms), timer.signal).then((): typeof EXPIRED => EXPIRED)]);
  } finally {
    timer.abort();
    signal.removeEventListener('abort', onStop);
  }
}

/**
 * 실행하는 동안 임대를 늘린다. 취소 요청을 받거나 임대를 잃으면 onEnd로 알린다.
 * 절전 등으로 로컬 시계가 임대 만료를 넘겼는데 서버에 확인하지 못하면 잃은 것으로 본다(다른 시도와 겹치지 않게).
 */
export function keepLease(input: {
  api: AgentApi; deviceId: string; secret: string; attemptId: string;
  leaseSeconds: number; startedAt: number; clock: Clock; onEnd(reason: Exclude<LeaseEnd, null>): void;
}) {
  const stop = new AbortController();
  const every = Math.max(1000, Math.floor((input.leaseSeconds * 1000) / 3));
  let deadline = input.startedAt + input.leaseSeconds * 1000;
  const loop = (async () => {
    while (!stop.signal.aborted) {
      // 실패한 뒤에도 임대가 끝날 시각을 넘겨 쉬지 않는다. 그 시각이 되면 아래에서 잃은 것으로 보고 멈춘다.
      await input.clock.wait(Math.max(0, Math.min(every, deadline - input.clock.now())), stop.signal);
      if (stop.signal.aborted) return;
      if (input.clock.now() >= deadline) { input.onEnd('lost'); return; }
      try {
        // 갱신 요청이 걸려 있어도 임대가 끝날 시각이 되면 기다리지 않고 잃은 것으로 보고, stop()도 바로 돌아오게 한다.
        const sentAt = input.clock.now();
        const renewed = await untilDeadline(
          input.api.renewJob(input.deviceId, input.secret, input.attemptId, input.leaseSeconds),
          input.clock, deadline - sentAt, stop.signal,
        );
        if (stop.signal.aborted) return;
        if (renewed === EXPIRED) { input.onEnd('lost'); return; }
        // 서버는 요청을 받은 시각부터 늘리므로, 보낸 시각을 기준으로 잡아 늦게 온 응답으로 마감을 늘려 잡지 않는다.
        deadline = sentAt + input.leaseSeconds * 1000;
        if (renewed.cancel_requested) { input.onEnd('cancel-requested'); return; }
      } catch (error) {
        if (stop.signal.aborted) return;
        const code = error instanceof AgentApiError ? error.code : 'SERVER';
        if (code === 'LEASE_EXPIRED' || code === 'STALE_ATTEMPT' || code === 'CANCELED' || code === 'ATTEMPT_NOT_FOUND' || code === 'DEVICE_UNAUTHORIZED') {
          input.onEnd('lost');
          return;
        }
        // 네트워크·서버 오류는 다음 주기에 다시 시도하되, 임대가 끝났을 시각이면 멈춘다.
        if (input.clock.now() >= deadline) { input.onEnd('lost'); return; }
      }
    }
  })();
  return {
    async stop() { stop.abort(); await loop; },
  };
}

interface PendingFile { version: 1; results: Record<string, JobResult & { job_id: string }> }

const PENDING = 'pending-results.json';
const RUNNING = 'running.json';

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function writeJson(home: string, name: string, value: unknown) {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const target = join(home, name);
  const temp = `${target}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  await rename(temp, target);
}

export async function loadPending(home: string): Promise<PendingFile> {
  return (await readJson<PendingFile>(join(home, PENDING))) ?? { version: 1, results: {} };
}

export async function savePending(home: string, file: PendingFile) {
  if (Object.keys(file.results).length === 0) await unlink(join(home, PENDING)).catch(() => undefined);
  else await writeJson(home, PENDING, file);
}

/** CLI를 부르기 직전에 남기는 표시. 재부팅 뒤 이 표시만 남아 있으면 그 시도는 결과 없이 끊긴 것이다. */
export interface RunningMarker { job_id: string; attempt_id: string; started_at: string }

export const runningMarker = {
  read: (home: string) => readJson<RunningMarker>(join(home, RUNNING)),
  write: (home: string, marker: RunningMarker) => writeJson(home, RUNNING, marker),
  clear: (home: string) => unlink(join(home, RUNNING)).catch(() => undefined),
};
