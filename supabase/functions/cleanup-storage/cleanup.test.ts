import { describe, expect, it } from 'vitest';
import { runCleanup, type CleanupDeps } from './cleanup';

/** DB 정리 함수와 Storage를 흉내 내는 가상 환경. 시각은 테스트가 움직인다. */
function fakeWorld() {
  let now = 0;
  const lease = 10;
  const objects = new Set<string>();
  const rows: Array<{ key: string; state: 'ready' | 'deleted'; nextAt: number; attempts: number; removed: boolean; error?: string }> = [];
  const brokenKeys = new Set<string>();
  const faults = { completeLost: 0, removeLostAfterDelete: 0 };
  /** 탈퇴한 계정이 남긴 객체 키 대기열(PR-24). 계정 행은 이미 없다. */
  const erased: Array<{ key: string; nextAt: number; attempts: number; error?: string }> = [];
  let cursor = '';

  const deps: CleanupDeps = {
    async rpc<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
      if (name === 'cleanup_expire_pending') return 0 as T;
      if (name === 'cleanup_claim_deleted') {
        const limit = Number(args.p_limit);
        const due = rows.filter(row => row.state === 'deleted' && !row.removed && row.nextAt <= now).slice(0, limit);
        for (const row of due) {
          row.nextAt = now + lease * 2 ** Math.min(row.attempts, 8);
          row.attempts += 1;
        }
        return due.map(row => ({ id: row.key, object_key: row.key, attempts: row.attempts })) as T;
      }
      if (name === 'cleanup_complete') {
        // 완료 기록이 커밋되지 못한 경우를 흉내 낸다.
        if (faults.completeLost > 0) { faults.completeLost -= 1; throw new TypeError('connection reset'); }
        let count = 0;
        for (const key of args.p_keys as string[]) {
          const row = rows.find(candidate => candidate.key === key);
          if (row && !row.removed && row.state === 'deleted' && !objects.has(key)) { row.removed = true; count += 1; }
        }
        return count as T;
      }
      if (name === 'cleanup_fail') {
        const row = rows.find(candidate => candidate.key === args.p_key)!;
        row.error = String(args.p_error);
        return undefined as T;
      }
      if (name === 'cleanup_scan_orphans') {
        const names = [...objects].sort().filter(key => key > cursor).slice(0, Number(args.p_limit));
        cursor = names.length < Number(args.p_limit) ? '' : names.at(-1)!;
        return names.filter(key => !rows.some(row => row.key === key && (row.state === 'ready' || !row.removed))) as T;
      }
      if (name === 'cleanup_purge_markers') return 0 as T;
      if (name === 'cleanup_claim_erased') {
        const due = erased.filter(row => row.nextAt <= now).slice(0, Number(args.p_limit));
        for (const row of due) {
          row.nextAt = now + lease * 2 ** Math.min(row.attempts, 8);
          row.attempts += 1;
        }
        return due.map(row => ({ object_key: row.key, attempts: row.attempts })) as T;
      }
      if (name === 'cleanup_complete_erased') {
        let count = 0;
        for (const key of args.p_keys as string[]) {
          const index = erased.findIndex(row => row.key === key);
          if (index >= 0 && !objects.has(key)) { erased.splice(index, 1); count += 1; }
        }
        return count as T;
      }
      if (name === 'cleanup_fail_erased') {
        const row = erased.find(candidate => candidate.key === args.p_key)!;
        row.error = String(args.p_error);
        return undefined as T;
      }
      if (name === 'cleanup_purge_erasures') return 0 as T;
      throw new Error(`unexpected rpc ${name}`);
    },
    async remove(keys) {
      if (keys.some(key => brokenKeys.has(key))) throw new Error('storage backend unavailable');
      for (const key of keys) objects.delete(key);
      if (faults.removeLostAfterDelete > 0) { faults.removeLostAfterDelete -= 1; throw new TypeError('response lost'); }
    },
  };

  return {
    deps, objects, rows, brokenKeys, faults, erased,
    /** 계정을 지운 직후의 상태: 객체는 Storage에 남고 키만 대기열에 있다. */
    addErased(key: string) {
      objects.add(key);
      erased.push({ key, nextAt: 0, attempts: 0 });
    },
    addFile(key: string, state: 'ready' | 'deleted') {
      objects.add(key);
      rows.push({ key, state, nextAt: 0, attempts: 0, removed: false });
    },
    addOrphan(key: string) { objects.add(key); },
    advance(by: number) { now += by; },
  };
}

describe('runCleanup', () => {
  it('삭제한 파일만 지우고 ready 파일은 남긴다', async () => {
    const world = fakeWorld();
    world.addFile('a/ready', 'ready');
    world.addFile('a/gone-1', 'deleted');
    world.addFile('a/gone-2', 'deleted');
    const report = await runCleanup(world.deps);
    expect(report).toMatchObject({ claimed: 2, removed: 2, failed: [] });
    expect([...world.objects]).toEqual(['a/ready']);
    expect(world.rows.filter(row => row.removed).map(row => row.key)).toEqual(['a/gone-1', 'a/gone-2']);
  });

  it('Storage 삭제 응답이나 완료 기록을 잃어도 임대가 끝난 다음 실행에서 마무리한다', async () => {
    const world = fakeWorld();
    world.addFile('a/lost', 'deleted');
    // 묶음 삭제와 한 개씩 재시도 모두 객체는 지웠지만 응답을 잃었다.
    world.faults.removeLostAfterDelete = 2;
    const first = await runCleanup(world.deps);
    expect(first.failed).toEqual(['a/lost']);
    expect(world.objects.has('a/lost')).toBe(false);
    expect(world.rows[0].removed).toBe(false);

    // 임대 중에는 다시 잡지 않는다.
    expect((await runCleanup(world.deps)).claimed).toBe(0);

    world.advance(1000);
    world.faults.completeLost = 1;
    await expect(runCleanup(world.deps)).rejects.toThrow('connection reset');
    expect(world.rows[0].removed).toBe(false);

    world.advance(1000);
    const last = await runCleanup(world.deps);
    expect(last).toMatchObject({ claimed: 1, removed: 1, failed: [] });
    expect(world.rows[0].removed).toBe(true);
  });

  it('계속 실패하는 객체는 기록만 남기고 나머지와 고아 객체를 처리한다', async () => {
    const world = fakeWorld();
    world.addFile('a/broken', 'deleted');
    world.addFile('a/fine', 'deleted');
    world.addOrphan('a/late-upload');
    world.addFile('a/live', 'ready');
    world.brokenKeys.add('a/broken');

    const first = await runCleanup(world.deps);
    expect(first.failed).toEqual(['a/broken']);
    expect(first.removed).toBe(1);
    expect(first.orphansRemoved).toBe(1);
    expect(world.rows.find(row => row.key === 'a/broken')).toMatchObject({ removed: false, error: 'storage backend unavailable' });
    expect(world.objects).toEqual(new Set(['a/broken', 'a/live']));

    // 실패한 키는 간격이 늘어나 곧바로 다시 잡지 않는다.
    const second = await runCleanup(world.deps);
    expect(second.claimed).toBe(0);
    world.brokenKeys.clear();
    world.advance(1000);
    const third = await runCleanup(world.deps);
    expect(third.removed).toBe(1);
    expect(world.objects).toEqual(new Set(['a/live']));
  });

  it('고아 객체는 페이지 단위로 훑고 끝나면 처음으로 돌아간다', async () => {
    const world = fakeWorld();
    for (const key of ['o/1', 'o/2', 'o/3']) world.addOrphan(key);
    world.addFile('o/0-live', 'ready');
    const first = await runCleanup(world.deps, { orphanPage: 2 });
    const second = await runCleanup(world.deps, { orphanPage: 2 });
    expect(first.orphansRemoved + second.orphansRemoved).toBe(3);
    expect(world.objects).toEqual(new Set(['o/0-live']));
  });

  it('탈퇴한 계정의 객체를 지우고, 실패한 키는 다음 실행에서 마무리한다', async () => {
    const world = fakeWorld();
    world.addErased('gone-user/a');
    world.addErased('gone-user/b');
    world.addErased('gone-user/already-removed');
    world.objects.delete('gone-user/already-removed');
    world.addFile('other-user/a', 'ready');
    world.brokenKeys.add('gone-user/b');

    const first = await runCleanup(world.deps);
    expect(first).toMatchObject({ erasedClaimed: 3, erasedRemoved: 2, erasedFailed: ['gone-user/b'] });
    expect(world.erased).toEqual([expect.objectContaining({ key: 'gone-user/b', error: 'storage backend unavailable' })]);
    // 다른 계정의 같은 이름 객체는 남는다.
    expect(world.objects.has('other-user/a')).toBe(true);

    // 실패한 키는 간격이 늘어나 곧바로 다시 잡지 않는다.
    expect((await runCleanup(world.deps)).erasedClaimed).toBe(0);
    world.brokenKeys.clear();
    world.advance(1000);
    const last = await runCleanup(world.deps);
    expect(last).toMatchObject({ erasedClaimed: 1, erasedRemoved: 1, erasedFailed: [] });
    expect(world.erased).toEqual([]);
    expect(world.objects).toEqual(new Set(['other-user/a']));
  });
});
