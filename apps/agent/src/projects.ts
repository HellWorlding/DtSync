// 이 맥의 프로젝트 등록. 서버에는 별칭만 올리고, 경로는 로컬 설정에만 둔다.
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, parse, resolve } from 'node:path';
import { loadConfig, saveConfig, withConfigLock, type AgentConfig } from './config.js';
import { AgentError, credentials, type AgentDeps } from './pair.js';

export class ProjectError extends Error {
  constructor(readonly code: 'NOT_DIRECTORY' | 'TOO_BROAD' | 'ALREADY_ADDED' | 'UNKNOWN_PROJECT', message: string) {
    super(message);
  }
}

/** 실제 폴더 경로를 구한다. 심볼릭 링크를 풀고, 루트·홈 폴더처럼 너무 넓은 곳은 받지 않는다. */
export async function canonicalProjectPath(input: string, cwd: string, home = homedir()): Promise<string> {
  let real: string;
  try {
    real = await realpath(resolve(cwd, input));
  } catch {
    throw new ProjectError('NOT_DIRECTORY', `폴더를 찾을 수 없습니다: ${input}`);
  }
  if (!(await stat(real)).isDirectory()) throw new ProjectError('NOT_DIRECTORY', `폴더가 아닙니다: ${input}`);
  const realHome = await realpath(home).catch(() => home);
  if (real === parse(real).root || real === realHome) {
    throw new ProjectError('TOO_BROAD', '루트나 홈 폴더 전체는 등록할 수 없습니다. 프로젝트 폴더를 고르세요.');
  }
  return real;
}

export async function addProject(input: { path: string; alias?: string; cwd: string; home?: string }, deps: AgentDeps) {
  const path = await canonicalProjectPath(input.path, input.cwd, input.home);
  // 설정 읽기·중복 검사·서버 등록·저장을 한 잠금 안에서 한다. 겹친 명령이 서로의 등록을 덮어쓰지 않는다.
  return withConfigLock(deps.home, async () => {
    const { config, secret, api } = await credentials(deps);
    const existing = Object.entries(config.projects).find(([, project]) => project.path === path);
    if (existing) throw new ProjectError('ALREADY_ADDED', `이미 '${existing[1].alias}'(으)로 등록된 폴더입니다.`);
    const alias = (input.alias ?? basename(path)).trim();
    // 지난번 등록이 서버에만 남았으면(응답 유실·설정 저장 실패) 새로 만들지 않고 이 폴더에 잇는다.
    const server = await api.whoami(config.device!.id, secret);
    const orphan = server.projects.find(project => project.alias === alias && !Object.hasOwn(config.projects, project.id));
    const created = orphan ?? await api.addProject(config.device!.id, secret, alias);
    config.projects[created.id] = { alias: created.alias, path };
    await saveConfig(deps.home, config);
    return { id: created.id, alias: created.alias, path, adopted: Boolean(orphan) };
  });
}

function findLocal(config: AgentConfig, idOrAlias: string) {
  return Object.entries(config.projects).find(([id, project]) => id === idOrAlias || project.alias === idOrAlias);
}

export async function removeProject(idOrAlias: string, deps: AgentDeps) {
  return withConfigLock(deps.home, async () => {
    const { config, secret, api } = await credentials(deps);
    const found = findLocal(config, idOrAlias);
    if (!found) {
      // 이 맥 설정에는 없고 서버에만 남은 등록도 지울 수 있게 한다.
      const server = await api.whoami(config.device!.id, secret);
      const remote = server.projects.find(project => project.id === idOrAlias || project.alias === idOrAlias);
      if (!remote) throw new ProjectError('UNKNOWN_PROJECT', `등록된 프로젝트가 아닙니다: ${idOrAlias}`);
      await api.removeProject(config.device!.id, secret, remote.id);
      return { id: remote.id, alias: remote.alias, path: null };
    }
    await api.removeProject(config.device!.id, secret, found[0]);
    delete config.projects[found[0]];
    await saveConfig(deps.home, config);
    return { id: found[0], ...found[1] };
  });
}

export type ProjectState = 'ready' | 'missing-folder' | 'not-on-server' | 'not-on-this-mac';

/** 로컬 등록과 서버 등록을 맞춰 본다. 서버에만 있는 항목은 경로가 없으므로 실행할 수 없다. */
export async function listProjects(deps: AgentDeps) {
  const { config, secret, api } = await credentials(deps);
  const server = await api.whoami(config.device!.id, secret);
  const serverIds = new Set(server.projects.map(project => project.id));
  const rows: Array<{ id: string; alias: string; path: string | null; state: ProjectState }> = [];
  for (const [id, project] of Object.entries(config.projects)) {
    const path = await resolveProject(config, id);
    rows.push({ id, alias: project.alias, path: project.path, state: !serverIds.has(id) ? 'not-on-server' : path ? 'ready' : 'missing-folder' });
  }
  for (const project of server.projects) {
    if (!config.projects[project.id]) rows.push({ id: project.id, alias: project.alias, path: null, state: 'not-on-this-mac' });
  }
  return { device: server, projects: rows };
}

/**
 * 서버가 준 프로젝트 ID를 로컬 경로로 바꾼다(작업 실행에서 쓴다).
 * 로컬에 등록된 ID만, 등록 때의 실제 경로가 그대로 폴더일 때만 돌려준다. 그 밖의 값은 경로로 해석하지 않는다.
 */
export async function resolveProject(config: AgentConfig, projectId: string): Promise<string | null> {
  if (!Object.hasOwn(config.projects, projectId)) return null;
  const { path } = config.projects[projectId];
  if (!isAbsolute(path)) return null;
  try {
    const real = await realpath(path);
    return real === path && (await stat(real)).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

export { AgentError };
