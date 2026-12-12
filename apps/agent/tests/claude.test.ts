import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claudeArgs, cliEnv, interpretClaudeOutput, parseRetryAt, runClaude } from '../src/providers/claude';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
let dir: string;
beforeEach(async () => { dir = await realpath(await mkdtemp(join(tmpdir(), 'dtsync-cli-'))); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

function run(mode: string, extra: { timeoutMs?: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {}) {
  const record = join(dir, 'record.json');
  return {
    record,
    result: runClaude({
      cliPath: process.execPath,
      prefixArgs: [FAKE],
      cwd: dir,
      prompt: '가짜 프롬프트: README를 읽고 요약해 줘 --tools Bash',
      sessionId: null,
      env: { PATH: process.env.PATH, HOME: dir, CLAUDE_FAKE_MODE: mode, CLAUDE_FAKE_RECORD: record, DTSYNC_FAKE_SECRET: 'x', ...extra.env },
      signal: extra.signal ?? new AbortController().signal,
      timeoutMs: extra.timeoutMs ?? 10_000,
      killGraceMs: 200,
    }),
  };
}

/** 살아 있는지. 컨테이너의 PID 1이 거두지 않은 좀비는 끝난 것으로 본다. */
function alive(pid: number): boolean {
  try { process.kill(pid, 0); } catch { return false; }
  try { return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8')); } catch { return true; }
}

describe('Claude CLI 실행', () => {
  it('프롬프트는 표준입력으로만 넘기고 읽기 전용 도구만 허용한다', async () => {
    const { record, result } = run('ok');
    expect(await result).toMatchObject({ kind: 'ok', errorCode: null });
    const seen = JSON.parse(await readFile(record, 'utf8'));
    expect(seen.stdin).toBe('가짜 프롬프트: README를 읽고 요약해 줘 --tools Bash');
    expect(seen.argv.join(' ')).not.toContain('가짜 프롬프트');
    expect(seen.argv).toEqual(claudeArgs(null));
    expect(seen.argv).toEqual(expect.arrayContaining(['--tools', 'Read,Grep,Glob', '--permission-mode', 'dontAsk']));
    expect(seen.cwd).toBe(dir);
    expect(seen.env).not.toContain('DTSYNC_FAKE_SECRET');
    expect(seen.env).toContain('HOME');
  });

  it('세션이 있으면 이어서 실행한다', () => {
    expect(claudeArgs('11111111-1111-4111-8111-111111111111').slice(-2)).toEqual(['--resume', '11111111-1111-4111-8111-111111111111']);
  });

  it('제한 응답은 풀리는 시각과 함께, 인증 만료와 읽을 수 없는 출력은 실패로 해석한다', async () => {
    const reset = Math.floor(Date.now() / 1000) + 3600;
    const limited = await run('limit', { env: { CLAUDE_FAKE_RESET: String(reset) } }).result;
    expect(limited).toMatchObject({ kind: 'limited', errorCode: 'USAGE_LIMIT' });
    expect(limited.retryAt?.getTime()).toBe(reset * 1000);
    expect(await run('auth').result).toMatchObject({ kind: 'auth', errorCode: 'AUTH_EXPIRED' });
    expect(await run('garbage').result).toMatchObject({ kind: 'error', errorCode: 'CLI_OUTPUT_UNREADABLE' });
  });

  it('시간 초과면 프로세스를 끄고 TIMEOUT으로 돌려준다', async () => {
    const { record, result } = run('hang', { timeoutMs: 300 });
    expect(await result).toMatchObject({ kind: 'timeout', errorCode: 'TIMEOUT' });
    const { pid } = JSON.parse(await readFile(record, 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it('CLI 부모가 먼저 끝나도 SIGTERM을 무시한 자손까지 유예 뒤 끈다', async () => {
    const { record, result } = run('orphan', { timeoutMs: 400 });
    let childPid = 0;
    try {
      expect(await result).toMatchObject({ kind: 'timeout', errorCode: 'TIMEOUT' });
      childPid = Number(await readFile(`${record}.child`, 'utf8'));
      expect(childPid).toBeGreaterThan(0);
      await new Promise(resolve => setTimeout(resolve, 600));
      expect(alive(childPid)).toBe(false);
    } finally {
      try { if (childPid) process.kill(childPid, 'SIGKILL'); } catch { /* 이미 끝남 */ }
    }
  });

  it('실행한 에이전트 프로세스가 결과를 받고 할 일이 없어도 유예 뒤 SIGKILL까지 보내고 끝난다', async () => {
    const record = join(dir, 'record.json');
    const source = fileURLToPath(new URL('../src/providers/claude.ts', import.meta.url));
    const script = `
      const { runClaude } = await import(${JSON.stringify(source)});
      const result = await runClaude({
        cliPath: process.execPath, prefixArgs: [${JSON.stringify(FAKE)}], cwd: ${JSON.stringify(dir)},
        prompt: '가짜 프롬프트', sessionId: null, signal: new AbortController().signal,
        timeoutMs: 400, killGraceMs: 400,
        env: { PATH: process.env.PATH, HOME: ${JSON.stringify(dir)}, CLAUDE_FAKE_MODE: 'orphan', CLAUDE_FAKE_RECORD: ${JSON.stringify(record)} },
      });
      process.stdout.write(result.kind);
    `;
    const agent = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    agent.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
    let childPid = 0;
    try {
      await new Promise<void>(resolve => agent.on('close', () => resolve()));
      expect(out).toBe('timeout');
      childPid = Number(await readFile(`${record}.child`, 'utf8'));
      expect(childPid).toBeGreaterThan(0);
      expect(alive(childPid)).toBe(false);
    } finally {
      try { if (childPid) process.kill(childPid, 'SIGKILL'); } catch { /* 이미 끝남 */ }
      try { agent.kill('SIGKILL'); } catch { /* 이미 끝남 */ }
    }
  });

  it('요약을 자를 때 이모지를 반으로 가르지 않는다', async () => {
    const result = await run('emoji').result;
    expect(result.kind).toBe('ok');
    expect(result.summary).toBe(`${'a'.repeat(1998)}😀…`);
    expect(result.summary).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
    expect(Array.from(result.summary!)).toHaveLength(2000);
  });

  it('중단 신호를 받으면 프로세스를 끄고 aborted로 돌려준다', async () => {
    const abort = new AbortController();
    const { result } = run('hang', { signal: abort.signal });
    setTimeout(() => abort.abort(), 200);
    expect(await result).toMatchObject({ kind: 'aborted' });
  });

  it('CLI가 없으면 CLI_NOT_FOUND', async () => {
    const result = await runClaude({
      cliPath: join(dir, 'no-such-claude'), cwd: dir, prompt: 'x', sessionId: null, env: {}, signal: new AbortController().signal, timeoutMs: 1000,
    });
    expect(result).toMatchObject({ kind: 'not_found', errorCode: 'CLI_NOT_FOUND' });
  });

  it('해석 규칙', () => {
    const now = Date.parse('2026-12-12T00:00:00Z');
    const inHour = now / 1000 + 3600;
    expect(parseRetryAt(`limit|${inHour}`, now)).toEqual(new Date(inHour * 1000));
    expect(parseRetryAt(`limit|${now / 1000 - 60}`, now)).toBeNull();
    expect(parseRetryAt(`limit|${now / 1000 + 30 * 86_400}`, now)).toBeNull();
    expect(parseRetryAt('limit resets 3pm', now)).toBeNull();
    expect(interpretClaudeOutput('{"type":"result","subtype":"success","is_error":false,"result":"' + 'a'.repeat(3000) + '"}', '', 0).summary).toHaveLength(2000);
    expect(interpretClaudeOutput('', "You've hit your limit · resets 3pm", 1, now)).toMatchObject({ kind: 'limited', retryAt: null });
    expect(interpretClaudeOutput('{"type":"result","subtype":"error_max_turns","is_error":true,"result":"x"}', '', 1)).toMatchObject({ kind: 'error', errorCode: 'CLI_ERROR' });
    expect(cliEnv({ PATH: '/bin', ANTHROPIC_API_KEY: 'k', DTSYNC_SUPABASE_URL: 'u', AWS_SECRET_ACCESS_KEY: 's' })).toEqual({ PATH: '/bin', ANTHROPIC_API_KEY: 'k' });
  });
});
