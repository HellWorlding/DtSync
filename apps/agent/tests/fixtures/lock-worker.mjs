// 여러 프로세스가 같은 설정 잠금을 잡을 때 겹치는지 보는 테스트용 작업자.
// 사용: node lock-worker.mjs <home> <startAt(ms)>
import { open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { withConfigLock } from '../../src/config.ts';

const [home, startAt] = process.argv.slice(2);
await new Promise(resolve => setTimeout(resolve, Math.max(0, Number(startAt) - Date.now())));
let overlapped = false;
await withConfigLock(home, async () => {
  const marker = join(home, 'inside');
  try {
    await (await open(marker, 'wx')).close();
  } catch {
    overlapped = true;
    return;
  }
  await new Promise(resolve => setTimeout(resolve, 3));
  await unlink(marker);
}, { waitMs: 20_000, pollMs: 2 });
process.stdout.write(overlapped ? 'overlap\n' : 'ok\n');
