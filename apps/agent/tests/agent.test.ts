import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir, uptime } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentApiError } from '../src/api';
import { main } from '../src/cli';
import { ConfigBusyError, loadConfig, withConfigLock } from '../src/config';
import { AgentError, normalizeCode, pair, unpair, type AgentDeps } from '../src/pair';
import { addProject, canonicalProjectPath, listProjects, removeProject, resolveProject } from '../src/projects';
import { fileStore, keychainStore, memoryStore, type RunCommand } from '../src/secrets';
import { fakeServer } from './fakeServer';

const CODE = 'ABCD-EFGH-JKMN';
let root: string;
let home: string;
let work: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dtsync-agent-'));
  home = join(root, 'agent-home');
  work = join(root, 'work');
  await mkdir(join(work, 'dtsync'), { recursive: true });
  await mkdir(join(work, 'notes'), { recursive: true });
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function setup() {
  const server = fakeServer();
  const store = memoryStore();
  const deps: AgentDeps = { home, store, api: () => server.api };
  return { server, store, deps };
}

async function paired() {
  const ctx = setup();
  ctx.server.issue(CODE);
  await pair({ code: CODE, name: '가짜 맥북', url: 'https://fake.supabase.example.test', key: 'sb_publishable_fake' }, ctx.deps);
  return ctx;
}

describe('등록', () => {
  it('코드를 바꿔 기기 ID는 설정에, 비밀은 보관소에 둔다', async () => {
    const { store, deps } = await paired();
    const config = await loadConfig(home);
    expect(config.device?.name).toBe('가짜 맥북');
    expect(store.data.get(config.device!.id)).toMatch(/^[0-9a-f]{64}$/);
    const raw = await readFile(join(home, 'config.json'), 'utf8');
    expect(raw).not.toContain(store.data.get(config.device!.id));
    expect((await stat(join(home, 'config.json'))).mode & 0o777).toBe(0o600);
    expect((await stat(home)).mode & 0o777).toBe(0o700);
    await expect(pair({ code: CODE }, deps)).rejects.toMatchObject({ code: 'ALREADY_PAIRED' });
  });

  it('같은 코드를 동시에 바꾸면 한 쪽만 등록된다', async () => {
    const { server } = setup();
    server.issue(CODE);
    const homes = [join(root, 'mac-a'), join(root, 'mac-b')];
    const results = await Promise.allSettled(homes.map(dir =>
      pair({ code: CODE, name: dir, url: 'https://fake.supabase.example.test', key: 'k' }, { home: dir, store: memoryStore(), api: () => server.api })));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(server.devices.size).toBe(1);
    const failed = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
    expect(failed.reason).toMatchObject({ code: 'INVALID_CODE' });
    const configs = await Promise.all(homes.map(dir => loadConfig(dir)));
    expect(configs.filter(config => config.device)).toHaveLength(1);
  });

  it('만료되거나 모양이 틀린 코드는 기기를 만들지 않는다', async () => {
    const { server, deps } = setup();
    server.issue(CODE, true);
    await expect(pair({ code: CODE, url: 'u', key: 'k' }, deps)).rejects.toMatchObject({ code: 'INVALID_CODE' });
    await expect(pair({ code: 'ABCD-EFGH', url: 'u', key: 'k' }, deps)).rejects.toBeInstanceOf(AgentError);
    expect((await loadConfig(home)).device).toBeNull();
    expect(normalizeCode(' abcd efgh-jkmn ')).toBe(CODE);
    expect(normalizeCode('ABCD-EFGH-JKMO')).toBeNull();
  });

  it('비밀을 보관하지 못하면 설정에 기기를 남기지 않는다', async () => {
    const { server, deps } = setup();
    server.issue(CODE);
    deps.store.set = async () => { throw new Error('keychain locked'); };
    await expect(pair({ code: CODE, url: 'u', key: 'k' }, deps)).rejects.toThrow('keychain locked');
    expect((await loadConfig(home)).device).toBeNull();
  });

  it('해지된 기기는 서버 호출이 거절되고, unpair는 로컬 정보를 지운다', async () => {
    const { server, store, deps } = await paired();
    const id = (await loadConfig(home)).device!.id;
    server.devices.get(id)!.revoked = true;
    await expect(listProjects(deps)).rejects.toMatchObject({ code: 'DEVICE_UNAUTHORIZED' });
    await unpair(deps);
    expect(store.data.size).toBe(0);
    expect((await loadConfig(home)).device).toBeNull();
    await expect(listProjects(deps)).rejects.toMatchObject({ code: 'NOT_PAIRED' });
  });
});

describe('프로젝트', () => {
  it('폴더를 별칭으로 등록하고, 서버에는 경로를 보내지 않는다', async () => {
    const { server, deps } = await paired();
    const project = await addProject({ path: 'dtsync', cwd: work, home: root }, deps);
    expect(project.alias).toBe('dtsync');
    expect(server.calls.join('\n')).not.toContain(work);
    const config = await loadConfig(home);
    expect(config.projects[project.id].path).toBe(await import('node:fs/promises').then(fs => fs.realpath(join(work, 'dtsync'))));
    expect(await resolveProject(config, project.id)).toBe(config.projects[project.id].path);
  });

  it('없는 폴더·파일·루트·홈·중복 경로는 받지 않는다', async () => {
    const { deps } = await paired();
    await writeFile(join(work, 'file.txt'), 'x');
    await expect(addProject({ path: 'missing', cwd: work, home: root }, deps)).rejects.toMatchObject({ code: 'NOT_DIRECTORY' });
    await expect(addProject({ path: 'file.txt', cwd: work, home: root }, deps)).rejects.toMatchObject({ code: 'NOT_DIRECTORY' });
    await expect(canonicalProjectPath('/', work, root)).rejects.toMatchObject({ code: 'TOO_BROAD' });
    await expect(canonicalProjectPath(root, work, root)).rejects.toMatchObject({ code: 'TOO_BROAD' });
    await addProject({ path: 'notes', cwd: work, home: root }, deps);
    await symlink(join(work, 'notes'), join(work, 'notes-link'));
    await expect(addProject({ path: 'notes-link', alias: '다른 이름', cwd: work, home: root }, deps)).rejects.toMatchObject({ code: 'ALREADY_ADDED' });
  });

  it('서버가 보낸 ID나 경로 문자열은 로컬 등록이 없으면 경로로 바뀌지 않는다', async () => {
    const { server, deps } = await paired();
    const config = await loadConfig(home);
    const remote = await server.api.addProject(config.device!.id, (await deps.store.get(config.device!.id))!, '서버에서만');
    expect(await resolveProject(config, remote.id)).toBeNull();
    expect(await resolveProject(config, join(work, 'dtsync'))).toBeNull();
    expect(await resolveProject(config, '__proto__')).toBeNull();
    const { projects } = await listProjects(deps);
    expect(projects).toEqual([{ id: remote.id, alias: '서버에서만', path: null, state: 'not-on-this-mac' }]);
  });

  it('등록 뒤 폴더가 다른 곳을 가리키게 바뀌면 실행 경로로 쓰지 않는다', async () => {
    const { deps } = await paired();
    await symlink(join(work, 'notes'), join(work, 'swap'));
    const project = await addProject({ path: 'dtsync', cwd: work, home: root }, deps);
    const config = await loadConfig(home);
    await rm(join(work, 'dtsync'), { recursive: true });
    await symlink(join(work, 'notes'), join(work, 'dtsync'));
    expect(await resolveProject(config, project.id)).toBeNull();
    expect((await listProjects(deps)).projects[0].state).toBe('missing-folder');
  });

  it('ID나 별칭으로 등록을 지우면 로컬과 서버에서 함께 빠진다', async () => {
    const { server, deps } = await paired();
    const project = await addProject({ path: 'notes', cwd: work, home: root }, deps);
    await removeProject('notes', deps);
    expect((await loadConfig(home)).projects).toEqual({});
    expect(server.calls).toContain(`remove ${project.id}`);
    await expect(removeProject('notes', deps)).rejects.toMatchObject({ code: 'UNKNOWN_PROJECT' });
  });

  it('서버 등록 뒤 응답을 잃어도 다시 add 하면 같은 등록을 잇고, 서버에만 남은 등록은 remove로 지운다', async () => {
    const { server, deps } = await paired();
    const original = server.api.addProject;
    server.api.addProject = async (...args) => {
      await original(...args);
      throw new AgentApiError('NETWORK');
    };
    await expect(addProject({ path: 'dtsync', cwd: work, home: root }, deps)).rejects.toMatchObject({ code: 'NETWORK' });
    expect((await listProjects(deps)).projects.map(row => row.state)).toEqual(['not-on-this-mac']);
    server.api.addProject = original;

    const adopted = await addProject({ path: 'dtsync', cwd: work, home: root }, deps);
    expect(adopted.adopted).toBe(true);
    expect(server.calls.filter(call => call.startsWith('add '))).toHaveLength(1);
    expect((await listProjects(deps)).projects.map(row => [row.id, row.state])).toEqual([[adopted.id, 'ready']]);

    // 다른 맥 설정에서 잃은 것처럼 서버에만 남은 등록을 만들고 지운다.
    const [device] = server.devices.values();
    device.projects.push({ id: '00000000-0000-4000-8000-0000000000b1', alias: 'orphan', created_at: new Date().toISOString() });
    const removed = await removeProject('orphan', deps);
    expect(removed).toMatchObject({ id: '00000000-0000-4000-8000-0000000000b1', path: null });
    expect(server.calls).toContain('remove 00000000-0000-4000-8000-0000000000b1');
    await expect(removeProject('no-such', deps)).rejects.toMatchObject({ code: 'UNKNOWN_PROJECT' });
  });
});

describe('설정 잠금', () => {
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

  function slowAdds(ctx: Awaited<ReturnType<typeof paired>>) {
    const api = ctx.server.api;
    ctx.deps.api = () => ({ ...api, async addProject(...args: Parameters<typeof api.addProject>) { await sleep(40); return api.addProject(...args); } });
  }

  it('겹쳐 실행한 project add 두 개가 서로의 등록을 덮어쓰지 않는다', async () => {
    const ctx = await paired();
    slowAdds(ctx);
    const [a, b] = await Promise.all([
      addProject({ path: 'dtsync', cwd: work, home: root }, ctx.deps),
      addProject({ path: 'notes', cwd: work, home: root }, ctx.deps),
    ]);
    const config = await loadConfig(home);
    expect(Object.keys(config.projects).sort()).toEqual([a.id, b.id].sort());
  });

  it('같은 폴더를 다른 별칭으로 동시에 등록하면 하나만 서버에 올라간다', async () => {
    const ctx = await paired();
    slowAdds(ctx);
    const results = await Promise.allSettled([
      addProject({ path: 'dtsync', alias: 'one', cwd: work, home: root }, ctx.deps),
      addProject({ path: 'dtsync', alias: 'two', cwd: work, home: root }, ctx.deps),
    ]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(r => r.status === 'rejected')).toMatchObject({ reason: { code: 'ALREADY_ADDED' } });
    expect(ctx.server.calls.filter(call => call.startsWith('add '))).toHaveLength(1);
    expect(Object.keys((await loadConfig(home)).projects)).toHaveLength(1);
  });

  it('살아 있는 다른 명령의 잠금은 기다리다 알리고, 끝난 프로세스의 잠금은 넘겨받는다', async () => {
    await mkdir(home, { recursive: true });
    await writeFile(join(home, 'config.lock'), `${process.pid}\n`);
    await expect(withConfigLock(home, async () => 'x', { waitMs: 150, pollMs: 20 })).rejects.toBeInstanceOf(ConfigBusyError);
    await writeFile(join(home, 'config.lock'), '999999999\n');
    await expect(withConfigLock(home, async () => 'taken', { waitMs: 150, pollMs: 20 })).resolves.toBe('taken');
    await expect(stat(join(home, 'config.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('살아 있는 명령의 잠금은 오래돼도 넘겨받지 않는다', async () => {
    await mkdir(home, { recursive: true });
    const lock = join(home, 'config.lock');
    const boot = Math.round(Date.now() - uptime() * 1000);
    await writeFile(lock, `${process.pid} live-owner ${boot}\n`);
    const hourAgo = new Date(Date.now() - 60 * 60_000);
    await utimes(lock, hourAgo, hourAgo);
    await expect(withConfigLock(home, async () => 'x', { waitMs: 150, pollMs: 20 })).rejects.toBeInstanceOf(ConfigBusyError);
    expect((await readFile(lock, 'utf8')).trim()).toBe(`${process.pid} live-owner ${boot}`);
  });

  it('재부팅 전에 남은 잠금은 같은 프로세스 번호가 살아 있어도 넘겨받는다', async () => {
    await mkdir(home, { recursive: true });
    const before = Math.round(Date.now() - uptime() * 1000) - 3 * 24 * 60 * 60_000;
    await writeFile(join(home, 'config.lock'), `${process.pid} before-reboot ${before}\n`);
    await expect(withConfigLock(home, async () => 'taken', { waitMs: 150, pollMs: 20 })).resolves.toBe('taken');
  });

  it('기다리지 않는 잠금도 끝난 프로세스의 잠금을 치운 뒤 바로 잡는다', async () => {
    await mkdir(home, { recursive: true });
    await writeFile(join(home, 'config.lock'), '999999999\n');
    await expect(withConfigLock(home, async () => 'now', { waitMs: 0 })).resolves.toBe('now');
    await writeFile(join(home, 'config.lock'), `${process.pid}\n`);
    await expect(withConfigLock(home, async () => 'x', { waitMs: 0 })).rejects.toBeInstanceOf(ConfigBusyError);
  });

  it('끝난 프로세스의 잠금을 여러 프로세스가 동시에 넘겨받으려 해도 한 번에 하나만 들어간다', async () => {
    await mkdir(home, { recursive: true });
    const worker = fileURLToPath(new URL('./fixtures/lock-worker.mjs', import.meta.url));
    const runWorker = (startAt: number) => new Promise<string>((resolve, reject) => {
      execFile(process.execPath, [worker, home, String(startAt)], (error, stdout) => (error ? reject(error) : resolve(stdout.trim())));
    });
    for (let round = 0; round < 8; round += 1) {
      await writeFile(join(home, 'config.lock'), '999999999\n');
      const startAt = Date.now() + 400;
      const results = await Promise.all(Array.from({ length: 6 }, () => runWorker(startAt)));
      expect(results).toEqual(Array(6).fill('ok'));
    }
    const left = (await readdir(home)).filter(name => name.startsWith('config.lock') || name === 'inside');
    expect(left).toEqual([]);
  }, 60_000);
});

describe('비밀 보관소', () => {
  it('파일 보관소는 본인만 읽는다', async () => {
    const store = fileStore(home);
    const id = '00000000-0000-4000-8000-000000000016';
    await store.set(id, 'a'.repeat(64));
    expect((await stat(join(home, 'secrets.json'))).mode & 0o777).toBe(0o600);
    expect(await store.get(id)).toBe('a'.repeat(64));
    await store.remove(id);
    expect(await store.get(id)).toBeNull();
  });

  it('키체인에는 비밀을 명령 인자가 아닌 표준입력으로 넘긴다', async () => {
    const runs: Array<{ args: string[]; stdin?: string }> = [];
    const run: RunCommand = async (_file, args, stdin) => { runs.push({ args, stdin }); return { code: 0, stdout: `${'b'.repeat(64)}\n` }; };
    const store = keychainStore(run);
    const id = '00000000-0000-4000-8000-000000000016';
    await store.set(id, 'b'.repeat(64));
    expect(runs[0].args.join(' ')).not.toContain('b'.repeat(64));
    expect(runs[0].stdin).toContain('b'.repeat(64));
    expect(await store.get(id)).toBe('b'.repeat(64));
    await expect(store.set('not-a-uuid; rm -rf', 'b'.repeat(64))).rejects.toThrow();
    await expect(store.set(id, 'x -w other')).rejects.toThrow();
  });
});

describe('명령줄', () => {
  it('등록·프로젝트 추가·목록을 사람이 읽는 문구로 알린다', async () => {
    const { server, deps } = setup();
    server.issue(CODE);
    const lines: string[] = [];
    const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(`ERR ${line}`), cwd: work,
      env: { DTSYNC_SUPABASE_URL: 'https://fake.supabase.example.test', DTSYNC_PUBLISHABLE_KEY: 'sb_publishable_fake' } };
    expect(await main(['pair', 'abcd-efgh-jkmn', '--name', '가짜 맥북'], deps, io)).toBe(0);
    expect(await main(['project', 'add', 'notes', '--alias', '메모'], deps, io)).toBe(0);
    expect(await main(['project', 'list'], deps, io)).toBe(0);
    expect(await main(['pair', 'abcd-efgh-jkmn'], deps, io)).toBe(1);
    expect(lines.join('\n')).toContain('메모');
    expect(lines.join('\n')).toContain('사용 가능');
    expect(lines.join('\n')).toContain('이미');
    const secret = [...(deps.store as ReturnType<typeof memoryStore>).data.values()][0];
    expect(lines.join('\n')).not.toContain(secret);
  });
});
