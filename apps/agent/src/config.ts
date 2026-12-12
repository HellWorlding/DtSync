// 실행기 설정 파일. 기기 ID·프로젝트 경로는 여기에, 기기 비밀은 SecretStore에 둔다.
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile, chmod, link, stat, unlink } from 'node:fs/promises';
import { homedir, platform, uptime } from 'node:os';
import { join } from 'node:path';

export interface LocalProject { alias: string; path: string }

export interface AgentConfig {
  version: 1;
  supabaseUrl: string | null;
  publishableKey: string | null;
  device: { id: string; name: string } | null;
  /** 서버 프로젝트 ID → 로컬 경로. 서버에는 경로를 보내지 않는다. */
  projects: Record<string, LocalProject>;
}

export function emptyConfig(): AgentConfig {
  return { version: 1, supabaseUrl: null, publishableKey: null, device: null, projects: {} };
}

/** 설정 폴더. DTSYNC_AGENT_HOME이 있으면 그곳, 맥은 Application Support, 그 밖은 ~/.config. */
export function agentHome(env: NodeJS.ProcessEnv = process.env): string {
  if (env.DTSYNC_AGENT_HOME) return env.DTSYNC_AGENT_HOME;
  if (platform() === 'darwin') return join(homedir(), 'Library', 'Application Support', 'DTSync Agent');
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'dtsync-agent');
}

const FILE = 'config.json';

export async function loadConfig(home: string): Promise<AgentConfig> {
  let raw: string;
  try {
    raw = await readFile(join(home, FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyConfig();
    throw error;
  }
  const parsed = JSON.parse(raw) as Partial<AgentConfig>;
  if (parsed.version !== 1) throw new Error('설정 파일 형식을 알 수 없습니다.');
  return { ...emptyConfig(), ...parsed, projects: { ...(parsed.projects ?? {}) } };
}

/** 본인만 읽고 쓰는 권한으로, 중간에 끊겨도 반쯤 쓴 파일이 남지 않게 바꿔 쓴다. */
export async function saveConfig(home: string, config: AgentConfig): Promise<void> {
  await mkdir(home, { recursive: true, mode: 0o700 });
  await chmod(home, 0o700);
  const target = join(home, FILE);
  const temp = `${target}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await rename(temp, target);
}

export class ConfigBusyError extends Error {
  readonly code = 'CONFIG_BUSY';
  constructor() {
    super('다른 dtsync-agent 명령이 설정을 바꾸는 중입니다. 잠시 뒤 다시 실행하세요.');
  }
}

const LOCK = 'config.lock';
const GUARD_STALE_MS = 30_000;
const GUARD_TIMEOUT = Symbol('guard-timeout');

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** 내용이 다 채워진 잠금 파일을 한 번에 만든다. 이미 있으면 false. */
async function createLockFile(path: string, token: string): Promise<boolean> {
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, `${token}\n`, { mode: 0o600, flag: 'wx' });
  try {
    await link(temp, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally {
    await unlink(temp).catch(() => undefined);
  }
}

async function readLock(path: string): Promise<{ token: string; mtimeMs: number } | null> {
  try {
    const [token, info] = await Promise.all([readFile(path, 'utf8'), stat(path)]);
    return { token: token.trim(), mtimeMs: info.mtimeMs };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** 이번 부팅 시각(ms). 잠금 표식에 넣어, 재부팅 전에 남은 잠금을 같은 번호의 다른 프로세스로 착각하지 않게 한다. */
function bootTime(): number {
  return Math.round(Date.now() - uptime() * 1000);
}

/**
 * 주인이 사라진 잠금인지. 살아 있는 주인의 잠금은 아무리 오래 잡고 있어도 넘기지 않는다
 * (서버 응답이나 키체인 확인을 오래 기다리는 중일 수 있다). 재부팅 전에 만든 잠금은 주인이 없는 것으로 본다.
 * maxAgeMs는 아주 짧게만 잡는 보조 잠금에서만 쓴다.
 */
function lockIsStale(lock: { token: string; mtimeMs: number }, maxAgeMs = Number.POSITIVE_INFINITY): boolean {
  const [pidText, , bootText] = lock.token.split(/\s+/);
  if (Date.now() - lock.mtimeMs > maxAgeMs) return true;
  const boot = Number(bootText);
  if (bootText && Number.isFinite(boot) && Math.abs(boot - bootTime()) > 60_000) return true;
  return !processAlive(Number(pidText));
}

/**
 * 잠금을 지우는 일(낡은 잠금 회수, 내 잠금 해제)은 모두 이 짧은 보조 잠금 안에서 한다.
 * 그래서 두 대기자가 같은 낡은 잠금을 보고 차례로 지우다 새 주인의 잠금까지 지우는 일이 없다.
 * 보조 잠금의 주인이 그 짧은 사이에 죽었을 때만 이름을 바꿔 치우고, 치운 것이 산 주인 것이면 되돌린다.
 */
async function withGuard<T>(path: string, token: string, fn: () => Promise<T>, deadline: number): Promise<T | typeof GUARD_TIMEOUT> {
  const guard = `${path}.guard`;
  for (;;) {
    if (await createLockFile(guard, token)) break;
    const held = await readLock(guard);
    if (held && lockIsStale(held, GUARD_STALE_MS)) {
      const moved = `${guard}.${randomUUID()}.stale`;
      try {
        await rename(guard, moved);
        const taken = await readLock(moved);
        if (taken && taken.token !== held.token) await link(moved, guard).catch(() => undefined);
      } catch {
        // 다른 대기자가 먼저 치웠다.
      } finally {
        await unlink(moved).catch(() => undefined);
      }
      continue;
    }
    if (Date.now() >= deadline) return GUARD_TIMEOUT;
    await sleep(5);
  }
  try {
    return await fn();
  } finally {
    const mine = await readLock(guard).catch(() => null);
    if (mine?.token === token) await unlink(guard).catch(() => undefined);
  }
}


/**
 * 설정을 읽고, 서버에 등록하고, 다시 쓰는 과정 전체를 다른 dtsync-agent 프로세스와 겹치지 않게 한다.
 * 잠금 파일은 내용(프로세스 번호와 일회용 표식)을 채운 뒤 link로 한 번에 만든다.
 * 만든 프로세스가 사라진 잠금만 보조 잠금 안에서 다시 확인한 뒤에 지운다. 살아 있는 명령의 잠금은 오래돼도 기다린다.
 */
export async function withConfigLock<T>(
  home: string,
  fn: () => Promise<T>,
  options: { waitMs?: number; pollMs?: number } = {},
): Promise<T> {
  return withFileLock(home, LOCK, fn, options, () => new ConfigBusyError());
}

/** withConfigLock과 같은 방식의 잠금. 주인 프로세스가 살아 있는 동안은 넘기지 않는다. */
export async function withFileLock<T>(
  home: string,
  name: string,
  fn: () => Promise<T>,
  options: { waitMs?: number; pollMs?: number },
  busy: () => Error,
): Promise<T> {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const path = join(home, name);
  const token = `${process.pid} ${randomUUID()} ${bootTime()}`;
  const deadline = Date.now() + (options.waitMs ?? 15_000);
  // 주인 없는 잠금을 치운 직후에는 기다릴 시간이 다 됐어도(waitMs 0 포함) 다시 잡아 본다. 무한히 돌지 않게 횟수는 제한한다.
  let retriesAfterReclaim = 3;
  for (;;) {
    if (await createLockFile(path, token)) break;
    const held = await readLock(path);
    if (held && lockIsStale(held)) {
      let removed = false;
      await withGuard(path, token, async () => {
        const again = await readLock(path);
        if (again && again.token === held.token && lockIsStale(again)) {
          await unlink(path).catch(() => undefined);
          removed = true;
        }
      }, Math.max(deadline, Date.now() + 1_000));
      if (Date.now() < deadline) continue;
      if (removed && retriesAfterReclaim > 0) { retriesAfterReclaim -= 1; continue; }
    }
    if (Date.now() >= deadline) throw busy();
    await sleep(options.pollMs ?? 100);
  }
  try {
    return await fn();
  } finally {
    // 해제도 보조 잠금 안에서, 지금 파일이 내 것일 때만 지운다.
    const released = await withGuard(path, token, async () => {
      const current = await readLock(path).catch(() => null);
      if (current?.token === token) await unlink(path).catch(() => undefined);
    }, Date.now() + 5_000);
    if (released === GUARD_TIMEOUT) {
      const current = await readLock(path).catch(() => null);
      if (current?.token === token) await unlink(path).catch(() => undefined);
    }
  }
}
