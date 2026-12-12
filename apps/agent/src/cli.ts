#!/usr/bin/env node
// dtsync-agent: 이 맥을 DTSync 실행기로 등록하고 프로젝트 폴더를 고른다.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { AgentApiError, createAgentApi } from './api.js';
import { agentHome, ConfigBusyError, type AgentConfig } from './config.js';
import { AgentError, pair, unpair, credentials, type AgentDeps } from './pair.js';
import { addProject, listProjects, ProjectError, removeProject } from './projects.js';
import { realClock } from './lease.js';
import { runClaude } from './providers/claude.js';
import { runLoop, RunnerBusyError, type RunnerDeps } from './runner.js';
import { defaultStore } from './secrets.js';

const USAGE = `사용법:
  dtsync-agent pair <코드> [--name 이름] [--url 서버주소] [--key 공개키]
  dtsync-agent status
  dtsync-agent project add <폴더> [--alias 별칭]
  dtsync-agent project list
  dtsync-agent project remove <ID 또는 별칭>
  dtsync-agent run [--once] [--timeout-minutes 30]
  dtsync-agent unpair`;

const API_MESSAGES: Record<string, string> = {
  INVALID_CODE: '코드가 맞지 않거나 만료되었거나 이미 쓰였습니다. 웹에서 새 코드를 만드세요.',
  INVALID_NAME: '기기 이름은 1~40자 한 줄이어야 합니다.',
  DEVICE_UNAUTHORIZED: '이 기기의 등록이 해지되었거나 비밀이 맞지 않습니다. unpair 뒤 다시 등록하세요.',
  ALIAS_TAKEN: '같은 별칭의 프로젝트가 이미 있습니다. --alias로 다른 이름을 주세요.',
  INVALID_ALIAS: '별칭은 1~40자이며 / \\ 와 줄바꿈을 쓸 수 없고 .으로 시작할 수 없습니다.',
  TOO_MANY_PROJECTS: '한 기기에 프로젝트는 50개까지입니다.',
  NETWORK: '서버에 연결하지 못했습니다. 네트워크를 확인하세요.',
  SERVER: '서버가 요청을 처리하지 못했습니다.',
};

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  args.splice(index, 2);
  return value;
}

export interface Io { out(line: string): void; err(line: string): void; cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal }

type MainDeps = AgentDeps & Partial<Pick<RunnerDeps, 'clock' | 'cli'>>;

export async function main(argv: string[], deps: MainDeps, io: Io): Promise<number> {
  const args = [...argv];
  try {
    const command = args.shift();
    if (command === 'pair') {
      const name = option(args, '--name');
      const url = option(args, '--url') ?? io.env.DTSYNC_SUPABASE_URL;
      const key = option(args, '--key') ?? io.env.DTSYNC_PUBLISHABLE_KEY;
      if (!args[0]) { io.err(USAGE); return 2; }
      const device = await pair({ code: args[0], name, url, key }, deps);
      io.out(`'${device.name}'으로 등록했습니다. 이제 project add로 폴더를 고르세요.`);
      return 0;
    }
    if (command === 'status') {
      const { device } = await listProjects(deps);
      io.out(`기기: ${device.name} (${device.id})`);
      io.out(`비밀 보관: ${deps.store.kind === 'keychain' ? '키체인' : deps.store.kind === 'file' ? '본인 전용 파일' : '메모리'}`);
      return 0;
    }
    if (command === 'project') {
      const sub = args.shift();
      if (sub === 'add' && args[0]) {
        const alias = option(args, '--alias');
        const project = await addProject({ path: args[0], alias, cwd: io.cwd }, deps);
        io.out(project.adopted
          ? `서버에만 남아 있던 '${project.alias}' 등록을 이 폴더에 이었습니다 (${project.id})`
          : `등록했습니다: ${project.alias} (${project.id})`);
        return 0;
      }
      if (sub === 'list') {
        const { projects } = await listProjects(deps);
        if (projects.length === 0) io.out('등록한 프로젝트가 없습니다.');
        const label = { 'ready': '사용 가능', 'missing-folder': '폴더 없음', 'not-on-server': '서버에 없음', 'not-on-this-mac': '이 맥에 경로 없음(같은 별칭으로 project add 하면 잇고, project remove로 지움)' };
        for (const project of projects) io.out(`${project.alias}\t${project.id}\t${label[project.state]}\t${project.path ?? '-'}`);
        return 0;
      }
      if (sub === 'remove' && args[0]) {
        const removed = await removeProject(args[0], deps);
        io.out(`등록을 지웠습니다: ${removed.alias}`);
        return 0;
      }
      io.err(USAGE);
      return 2;
    }
    if (command === 'run') {
      const once = args.includes('--once');
      const minutes = Number(option(args, '--timeout-minutes') ?? io.env.DTSYNC_TIMEOUT_MINUTES ?? 30);
      if (!Number.isFinite(minutes) || minutes < 1 || minutes > 240) { io.err('--timeout-minutes는 1~240 사이여야 합니다.'); return 2; }
      const runner: RunnerDeps = {
        ...deps,
        clock: deps.clock ?? realClock,
        cli: deps.cli ?? (request => runClaude({ ...request, cliPath: io.env.DTSYNC_CLAUDE_PATH || 'claude', env: io.env })),
        log: line => io.out(`${new Date().toISOString()} ${line}`),
      };
      io.out(once ? '작업이 있으면 한 건 실행합니다.' : '작업을 기다립니다. 멈추려면 Ctrl-C를 누르세요.');
      await runLoop(runner, { once, timeoutMs: minutes * 60_000, stop: io.signal });
      return 0;
    }
    if (command === 'unpair') {
      const device = await unpair(deps);
      io.out(device ? `이 맥의 등록 정보를 지웠습니다. 웹의 실행 기기 목록에서 '${device.name}'을 해지하세요.` : '등록된 기기가 없습니다.');
      return 0;
    }
    io.err(USAGE);
    return command ? 2 : 0;
  } catch (error) {
    if (error instanceof AgentApiError) { io.err(API_MESSAGES[error.code] ?? API_MESSAGES.SERVER); return 1; }
    if (error instanceof AgentError || error instanceof ProjectError || error instanceof ConfigBusyError || error instanceof RunnerBusyError) { io.err(error.message); return 1; }
    throw error;
  }
}

export function defaultDeps(env: NodeJS.ProcessEnv = process.env): AgentDeps {
  const home = agentHome(env);
  return {
    home,
    store: defaultStore(home),
    api: (config: AgentConfig) => createAgentApi(config.supabaseUrl!, config.publishableKey!),
  };
}

// 직접 실행할 때만 동작한다(테스트에서 import해도 실행되지 않는다).
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const stop = new AbortController();
  process.once('SIGINT', () => stop.abort());
  process.once('SIGTERM', () => stop.abort());
  main(process.argv.slice(2), defaultDeps(), {
    signal: stop.signal,
    out: line => process.stdout.write(`${line}\n`),
    err: line => process.stderr.write(`${line}\n`),
    cwd: process.cwd(),
    env: process.env,
  }).then(code => { process.exitCode = code; }, error => {
    process.stderr.write(`예상하지 못한 오류: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}

export { credentials };
