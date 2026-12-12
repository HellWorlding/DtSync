// 기기 비밀 보관. 맥은 키체인, 그 밖에서는 본인만 읽는 파일(0600)에 둔다.
import { execFile, spawn } from 'node:child_process';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface SecretStore {
  readonly kind: 'keychain' | 'file' | 'memory';
  get(deviceId: string): Promise<string | null>;
  set(deviceId: string, secret: string): Promise<void>;
  remove(deviceId: string): Promise<void>;
}

const SERVICE = 'dtsync-agent';
const DEVICE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SECRET = /^[0-9a-f]{64}$/;

function check(deviceId: string, secret?: string) {
  if (!DEVICE_ID.test(deviceId)) throw new Error('기기 ID 형식이 아닙니다.');
  if (secret !== undefined && !SECRET.test(secret)) throw new Error('기기 비밀 형식이 아닙니다.');
}

export interface CommandResult { code: number; stdout: string }
export type RunCommand = (file: string, args: string[], stdin?: string) => Promise<CommandResult>;

const runCommand: RunCommand = (file, args, stdin) => new Promise((resolve, reject) => {
  if (stdin === undefined) {
    execFile(file, args, (error, stdout) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      if (error && typeof error.code !== 'number') reject(error); else resolve({ code, stdout });
    });
    return;
  }
  const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'ignore'] });
  let stdout = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.on('error', reject);
  child.on('close', code => resolve({ code: code ?? 1, stdout }));
  child.stdin.end(stdin);
});

/**
 * macOS 키체인. 비밀을 명령 인자에 두면 다른 프로세스 목록에 보이므로, 추가할 때는 `security -i`의 표준입력으로 넘긴다.
 * 값은 형식을 검사한 UUID와 16진수만 쓰므로 명령 줄을 깨뜨릴 수 없다.
 */
export function keychainStore(run: RunCommand = runCommand): SecretStore {
  return {
    kind: 'keychain',
    async get(deviceId) {
      check(deviceId);
      const result = await run('/usr/bin/security', ['find-generic-password', '-a', deviceId, '-s', SERVICE, '-w']);
      if (result.code !== 0) return null;
      const secret = result.stdout.trim();
      return SECRET.test(secret) ? secret : null;
    },
    async set(deviceId, secret) {
      check(deviceId, secret);
      const result = await run('/usr/bin/security', ['-i'],
        `add-generic-password -U -a ${deviceId} -s ${SERVICE} -l "DTSync Agent" -w ${secret}\n`);
      if (result.code !== 0) throw new Error('키체인에 기기 비밀을 저장하지 못했습니다.');
    },
    async remove(deviceId) {
      check(deviceId);
      await run('/usr/bin/security', ['delete-generic-password', '-a', deviceId, '-s', SERVICE]);
    },
  };
}

/** 키체인이 없는 환경용. 실행기 폴더 안 secrets.json을 본인만 읽게 둔다. */
export function fileStore(home: string): SecretStore {
  const file = join(home, 'secrets.json');
  async function read(): Promise<Record<string, string>> {
    try {
      return JSON.parse(await readFile(file, 'utf8')) as Record<string, string>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
  }
  async function write(all: Record<string, string>) {
    await mkdir(home, { recursive: true, mode: 0o700 });
    if (Object.keys(all).length === 0) { await rm(file, { force: true }); return; }
    await writeFile(file, JSON.stringify(all), { mode: 0o600 });
    await chmod(file, 0o600);
  }
  return {
    kind: 'file',
    async get(deviceId) { check(deviceId); return (await read())[deviceId] ?? null; },
    async set(deviceId, secret) { check(deviceId, secret); await write({ ...(await read()), [deviceId]: secret }); },
    async remove(deviceId) { check(deviceId); const all = await read(); delete all[deviceId]; await write(all); },
  };
}

export function memoryStore(): SecretStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    kind: 'memory', data,
    async get(deviceId) { return data.get(deviceId) ?? null; },
    async set(deviceId, secret) { check(deviceId, secret); data.set(deviceId, secret); },
    async remove(deviceId) { data.delete(deviceId); },
  };
}

export function defaultStore(home: string, os: NodeJS.Platform = process.platform): SecretStore {
  return os === 'darwin' ? keychainStore() : fileStore(home);
}
