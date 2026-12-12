// 정리 작업의 순서와 실패 처리. Deno 함수(index.ts)와 Node 테스트가 함께 쓴다.

export interface CleanupDeps {
  /** service_role 권한의 RPC 호출. 오류면 예외를 던진다. */
  rpc<T>(name: string, args?: Record<string, unknown>): Promise<T>;
  /** Storage API로 객체를 지운다. 없는 객체는 성공으로 본다. 실패면 예외를 던진다. */
  remove(keys: string[]): Promise<void>;
}

export interface CleanupOptions {
  batchSize?: number;
  maxBatches?: number;
  orphanPage?: number;
}

export interface CleanupReport {
  /** 탈퇴한 계정의 객체(PR-24). */
  erasedClaimed: number;
  erasedRemoved: number;
  erasedFailed: string[];
  erasuresPurged: number;
  expired: number;
  claimed: number;
  removed: number;
  failed: string[];
  orphansRemoved: number;
  orphansFailed: number;
  purged: number;
}

interface ClaimedRow { object_key: string; attempts: number }

/** 선점·완료·실패 기록 RPC 이름. 삭제 파일과 탈퇴 계정 객체가 같은 순서로 정리된다. */
interface Queue { claim: string; complete: string; fail: string }
const DELETED: Queue = { claim: 'cleanup_claim_deleted', complete: 'cleanup_complete', fail: 'cleanup_fail' };
const ERASED: Queue = { claim: 'cleanup_claim_erased', complete: 'cleanup_complete_erased', fail: 'cleanup_fail_erased' };

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'object' && error !== null && 'message' in error) return String((error as { message: unknown }).message);
  return String(error);
}

/** 묶음 삭제가 실패하면 한 개씩 다시 시도해, 계속 실패하는 키가 나머지를 막지 않게 한다. */
async function removeIsolated(deps: CleanupDeps, keys: string[]): Promise<Map<string, string>> {
  const failures = new Map<string, string>();
  if (keys.length === 0) return failures;
  try {
    await deps.remove(keys);
    return failures;
  } catch {
    for (const key of keys) {
      try {
        await deps.remove([key]);
      } catch (error) {
        failures.set(key, messageOf(error));
      }
    }
    return failures;
  }
}

/** 선점한 키를 지우고, 실패는 기록하고, Storage에서 사라진 것을 DB가 확인한 키만 완료로 표시한다. */
async function drain(deps: CleanupDeps, queue: Queue, batchSize: number, maxBatches: number) {
  const result = { claimed: 0, removed: 0, failed: [] as string[] };
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const claimed = await deps.rpc<ClaimedRow[]>(queue.claim, { p_limit: batchSize }) ?? [];
    if (claimed.length === 0) break;
    result.claimed += claimed.length;
    const keys = claimed.map(row => row.object_key);
    const failures = await removeIsolated(deps, keys);
    for (const [key, message] of failures) {
      result.failed.push(key);
      await deps.rpc(queue.fail, { p_key: key, p_error: message });
    }
    result.removed += await deps.rpc<number>(queue.complete, { p_keys: keys.filter(key => !failures.has(key)) });
    if (claimed.length < batchSize) break;
  }
  return result;
}

export async function runCleanup(deps: CleanupDeps, options: CleanupOptions = {}): Promise<CleanupReport> {
  const batchSize = options.batchSize ?? 50;
  const maxBatches = options.maxBatches ?? 20;
  const report: CleanupReport = {
    erasedClaimed: 0, erasedRemoved: 0, erasedFailed: [], erasuresPurged: 0,
    expired: 0, claimed: 0, removed: 0, failed: [], orphansRemoved: 0, orphansFailed: 0, purged: 0,
  };

  // 탈퇴한 계정의 원본을 먼저 지운다. 이미 없는 객체는 완료로 본다.
  const erased = await drain(deps, ERASED, batchSize, maxBatches);
  report.erasedClaimed = erased.claimed;
  report.erasedRemoved = erased.removed;
  report.erasedFailed = erased.failed;

  report.expired = await deps.rpc<number>('cleanup_expire_pending', {});

  const deleted = await drain(deps, DELETED, batchSize, maxBatches);
  report.claimed = deleted.claimed;
  report.removed = deleted.removed;
  report.failed = deleted.failed;

  const orphans = await deps.rpc<string[]>('cleanup_scan_orphans', { p_limit: options.orphanPage ?? 200 }) ?? [];
  const orphanFailures = await removeIsolated(deps, orphans);
  report.orphansRemoved = orphans.length - orphanFailures.size;
  report.orphansFailed = orphanFailures.size;

  report.purged = await deps.rpc<number>('cleanup_purge_markers', {});
  report.erasuresPurged = await deps.rpc<number>('cleanup_purge_erasures', {});
  return report;
}
