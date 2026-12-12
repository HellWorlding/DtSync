// 실행기 설정 파일. 기기 ID·프로젝트 경로는 여기에, 기기 비밀은 SecretStore에 둔다.
import { mkdir, readFile, rename, writeFile, chmod } from 'node:fs/promises';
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
