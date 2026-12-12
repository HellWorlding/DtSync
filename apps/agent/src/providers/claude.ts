// Claude Code CLI 한 번 실행. 프롬프트는 표준입력으로만 넘기고, 읽기 전용 도구만 허용한다.
import { spawn } from 'node:child_process';

export type CliKind = 'ok' | 'limited' | 'auth' | 'error' | 'timeout' | 'aborted' | 'not_found';

export interface CliResult {
  kind: CliKind;
  /** 서버에 올릴 짧은 결과(최대 2000자). 실패면 원문 대신 이유만 담는다. */
  summary: string | null;
  /** 사용량 제한이 풀리는 시각을 CLI가 알려 준 경우에만. 모르면 null(사용자 재개를 기다린다). */
  retryAt: Date | null;
  errorCode: string | null;
}

export interface CliRun {
  cliPath: string;
  /** cliPath 앞에 붙일 인자(테스트에서 node 스크립트를 가짜 CLI로 쓸 때). */
  prefixArgs?: string[];
  cwd: string;
  prompt: string;
  sessionId: string | null;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  timeoutMs: number;
  /** 종료 신호 뒤 강제 종료까지 기다리는 시간. */
  killGraceMs?: number;
}

/** 읽기 전용: 파일 읽기·찾기만 쓰고, 그 밖의 도구는 묻지 않고 거절한다. 프롬프트는 인자에 넣지 않는다. */
export const READ_ONLY_TOOLS = 'Read,Grep,Glob';

export function claudeArgs(sessionId: string | null): string[] {
  const args = [
    '-p', '--output-format', 'json',
    '--tools', READ_ONLY_TOOLS,
    '--allowedTools', READ_ONLY_TOOLS,
    '--permission-mode', 'dontAsk',
  ];
  if (sessionId) args.push('--resume', sessionId);
  return args;
}

/** CLI에 넘길 환경. 실행기 설정(DTSYNC_*)이나 셸에 있던 다른 비밀은 넘기지 않는다. */
export function cliEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keep = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TERM'];
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (keep.includes(key) || /^(CLAUDE|ANTHROPIC)_[A-Z0-9_]+$/.test(key)) out[key] = value;
  }
  return out;
}

const LIMIT = /usage limit|rate limit|hit your limit|limit reached|limit will reset|resets at/i;
const AUTH = /invalid api key|please run \/login|oauth token (has )?expired|not logged in|authentication (failed|error)|unauthori[sz]ed/i;

/** 서버 한도(char_length 2000)에 맞춰 코드 포인트로 자른다. UTF-16 단위로 자르면 이모지가 반으로 갈려 JSON이 거부된다. */
function clip(text: string): string {
  const trimmed = text.trim();
  const chars = Array.from(trimmed);
  return chars.length > 2000 ? `${chars.slice(0, 1999).join('')}…` : trimmed;
}

/** "...|1767225600" 모양의 초 단위 시각만 믿는다. 그 밖의 문장("3pm에 풀림")은 시간대를 알 수 없어 쓰지 않는다. */
export function parseRetryAt(text: string, now: number): Date | null {
  const match = /\|(\d{10})\b/.exec(text);
  if (!match) return null;
  const at = Number(match[1]) * 1000;
  // 지났거나 8일 넘게 뒤라면 잘못 읽은 값으로 본다.
  return at > now && at - now < 8 * 86_400_000 ? new Date(at) : null;
}

export function interpretClaudeOutput(stdout: string, stderr: string, exitCode: number | null, now = Date.now()): CliResult {
  let parsed: { type?: unknown; subtype?: unknown; is_error?: unknown; result?: unknown } | null = null;
  const lastLine = stdout.trim().split('\n').at(-1) ?? '';
  try {
    const value = JSON.parse(lastLine);
    if (value && typeof value === 'object') parsed = value;
  } catch {
    parsed = null;
  }
  const text = parsed && typeof parsed.result === 'string' ? parsed.result : '';
  const success = parsed?.type === 'result' && parsed.subtype === 'success' && parsed.is_error !== true && exitCode === 0;
  if (success) return { kind: 'ok', summary: clip(text) || null, retryAt: null, errorCode: null };
  const evidence = `${text}\n${stderr}`;
  if (LIMIT.test(evidence)) {
    const retryAt = parseRetryAt(evidence, now);
    return { kind: 'limited', summary: retryAt ? '사용량 제한으로 멈췄습니다. 풀리는 시각에 다시 시도합니다.' : '사용량 제한으로 멈췄습니다. 풀린 뒤 다시 실행하세요.', retryAt, errorCode: 'USAGE_LIMIT' };
  }
  if (AUTH.test(evidence)) {
    return { kind: 'auth', summary: '맥의 Claude Code 로그인이 만료되었습니다. 맥에서 claude를 열어 다시 로그인하세요.', retryAt: null, errorCode: 'AUTH_EXPIRED' };
  }
  return {
    kind: 'error',
    summary: parsed ? 'Claude Code가 오류로 끝났습니다.' : 'Claude Code의 출력을 읽지 못했습니다.',
    retryAt: null,
    errorCode: parsed ? 'CLI_ERROR' : 'CLI_OUTPUT_UNREADABLE',
  };
}

const MAX_STDOUT = 4 * 1024 * 1024;
const MAX_STDERR = 64 * 1024;

/** CLI를 실행하고 끝날 때까지 기다린다. 시간 초과나 중단 신호면 프로세스 그룹 전체를 끈다. */
export function runClaude(run: CliRun): Promise<CliResult> {
  return new Promise(resolve => {
    if (run.signal.aborted) { resolve({ kind: 'aborted', summary: null, retryAt: null, errorCode: null }); return; }
    let stdout = '';
    let stderr = '';
    let stopped: 'timeout' | 'aborted' | null = null;
    let settled = false;
    const child = spawn(run.cliPath, [...(run.prefixArgs ?? []), ...claudeArgs(run.sessionId)], {
      cwd: run.cwd,
      env: cliEnv(run.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    const stop = (reason: 'timeout' | 'aborted') => {
      if (stopped || settled) return;
      stopped = reason;
      const signalGroup = (signal: NodeJS.Signals) => {
        try { if (child.pid) process.kill(-child.pid, signal); } catch { /* 이미 끝남 */ }
      };
      const groupAlive = () => {
        try { if (child.pid) process.kill(-child.pid, 0); return true; } catch { return false; }
      };
      signalGroup('SIGTERM');
      // SIGKILL 타이머는 unref하지 않는다. 에이전트가 할 일을 마쳐도 SIGTERM을 무시한 자손을 끌 때까지
      // 이벤트 루프를 붙잡아 둔다. 그룹이 먼저 사라지면 감시(unref)가 두 타이머를 일찍 지운다.
      const watch = setInterval(() => {
        if (groupAlive()) return;
        clearInterval(watch);
        clearTimeout(kill);
      }, 100).unref();
      const kill = setTimeout(() => {
        clearInterval(watch);
        signalGroup('SIGKILL');
      }, run.killGraceMs ?? 5000);
    };
    const timer = setTimeout(() => stop('timeout'), run.timeoutMs);
    const onAbort = () => stop('aborted');
    run.signal.addEventListener('abort', onAbort, { once: true });
    const finish = (result: CliResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // SIGKILL 타이머는 지우지 않는다. 부모 CLI가 먼저 끝나도 SIGTERM을 무시한 자손이 남아 있을 수 있어
      // 그룹이 사라지거나 유예가 지나 그룹 전체에 SIGKILL을 보낼 때까지 둔다.
      run.signal.removeEventListener('abort', onAbort);
      resolve(result);
    };
    child.stdout.setEncoding('utf8').on('data', chunk => { if (stdout.length < MAX_STDOUT) stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { if (stderr.length < MAX_STDERR) stderr += chunk; });
    child.stdin.on('error', () => undefined);
    child.on('error', error => {
      const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
      finish({ kind: missing ? 'not_found' : 'error', summary: missing ? '이 맥에서 Claude Code CLI를 찾지 못했습니다.' : 'Claude Code를 시작하지 못했습니다.', retryAt: null, errorCode: missing ? 'CLI_NOT_FOUND' : 'CLI_SPAWN_FAILED' });
    });
    child.on('close', code => {
      if (stopped === 'timeout') finish({ kind: 'timeout', summary: '정해진 시간 안에 끝나지 않아 멈췄습니다.', retryAt: null, errorCode: 'TIMEOUT' });
      else if (stopped === 'aborted') finish({ kind: 'aborted', summary: null, retryAt: null, errorCode: null });
      else finish(interpretClaudeOutput(stdout, stderr, code));
    });
    child.stdin.end(run.prompt);
  });
}
