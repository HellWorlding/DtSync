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
  expired: number;
  claimed: number;
  removed: number;
  failed: string[];
  orphansRemoved: number;
  orphansFailed: number;
  purged: number;
}

interface ClaimedRow { id: string; object_key: string; attempts: number }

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

export async function runCleanup(deps: CleanupDeps, options: CleanupOptions = {}): Promise<CleanupReport> {
  const batchSize = options.batchSize ?? 50;
  const maxBatches = options.maxBatches ?? 20;
  const report: CleanupReport = { expired: 0, claimed: 0, removed: 0, failed: [], orphansRemoved: 0, orphansFailed: 0, purged: 0 };

  report.expired = await deps.rpc<number>('cleanup_expire_pending', {});

  for (let batch = 0; batch < maxBatches; batch += 1) {
    const claimed = await deps.rpc<ClaimedRow[]>('cleanup_claim_deleted', { p_limit: batchSize }) ?? [];
    if (claimed.length === 0) break;
    report.claimed += claimed.length;
    const keys = claimed.map(row => row.object_key);
    const failures = await removeIsolated(deps, keys);
    for (const [key, message] of failures) {
      report.failed.push(key);
      await deps.rpc('cleanup_fail', { p_key: key, p_error: message });
    }
    // DB가 Storage에서 사라진 것을 확인한 키만 완료로 표시한다.
    report.removed += await deps.rpc<number>('cleanup_complete', { p_keys: keys.filter(key => !failures.has(key)) });
    if (claimed.length < batchSize) break;
  }

  const orphans = await deps.rpc<string[]>('cleanup_scan_orphans', { p_limit: options.orphanPage ?? 200 }) ?? [];
  const orphanFailures = await removeIsolated(deps, orphans);
  report.orphansRemoved = orphans.length - orphanFailures.size;
  report.orphansFailed = orphanFailures.size;

  report.purged = await deps.rpc<number>('cleanup_purge_markers', {});
  return report;
}
