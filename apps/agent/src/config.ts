// 실행기 설정 파일. 기기 ID·프로젝트 경로는 여기에, 기기 비밀은 SecretStore에 둔다.
import { mkdir, readFile, rename, writeFile, chmod, open, stat, unlink } from 'node:fs/promises';
import { homedir, platform } from 'node:os';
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

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * 설정을 읽고, 서버에 등록하고, 다시 쓰는 과정 전체를 다른 dtsync-agent 프로세스와 겹치지 않게 한다.
 * 잠금 파일은 O_EXCL로 만들고, 만든 프로세스가 사라졌거나 너무 오래된 잠금은 지우고 다시 잡는다.
 */
export async function withConfigLock<T>(
  home: string,
  fn: () => Promise<T>,
  options: { waitMs?: number; staleMs?: number; pollMs?: number } = {},
): Promise<T> {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const path = join(home, LOCK);
  const deadline = Date.now() + (options.waitMs ?? 15_000);
  for (;;) {
    try {
      const handle = await open(path, 'wx', 0o600);
      try {
        await handle.writeFile(`${process.pid}\n`);
      } finally {
        await handle.close();
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const [owner, info] = await Promise.all([
      readFile(path, 'utf8').catch(() => ''),
      stat(path).catch(() => null),
    ]);
    const stale = info !== null && (Date.now() - info.mtimeMs > (options.staleMs ?? 120_000) || (owner.trim() !== '' && !processAlive(Number(owner.trim()))));
    if (stale) {
      await unlink(path).catch(() => undefined);
      continue;
    }
    if (Date.now() >= deadline) throw new ConfigBusyError();
    await new Promise(resolve => setTimeout(resolve, options.pollMs ?? 100));
  }
  try {
    return await fn();
  } finally {
    await unlink(path).catch(() => undefined);
  }
}
