#!/usr/bin/env node
// 테스트용 가짜 Claude Code CLI. 받은 인자·폴더·환경·표준입력을 기록하고, 모드에 맞는 출력을 낸다.
import { writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';

const mode = process.env.CLAUDE_FAKE_MODE ?? 'ok';
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
  if (process.env.CLAUDE_FAKE_RECORD) {
    writeFileSync(process.env.CLAUDE_FAKE_RECORD, JSON.stringify({
      argv: process.argv.slice(2), cwd: process.cwd(), env: Object.keys(process.env), stdin: input, pid: process.pid,
    }));
  }
  const result = (text, extra = {}) => process.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: '11111111-1111-4111-8111-111111111111', ...extra })}\n`);
  if (mode === 'ok') { result(`읽기 완료: ${input.length}자 받음`); return; }
  if (mode === 'limit') { result(`Claude AI usage limit reached|${process.env.CLAUDE_FAKE_RESET}`, { is_error: true }); process.exitCode = 1; return; }
  if (mode === 'auth') { result('Invalid API key · Please run /login', { is_error: true }); process.exitCode = 1; return; }
  if (mode === 'garbage') { process.stdout.write('not json\n'); return; }
  if (mode === 'hang') { setInterval(() => undefined, 1000); return; }
  if (mode === 'emoji') { result(`${'a'.repeat(1998)}😀 뒤에 더 있음`); return; }
  if (mode === 'orphan') {
    // SIGTERM을 무시하고 표준입출력을 따로 쓰는 자손을 남긴다. 부모는 SIGTERM에 바로 끝난다.
    const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: 'ignore' });
    writeFileSync(`${process.env.CLAUDE_FAKE_RECORD}.child`, String(child.pid));
    setInterval(() => undefined, 1000);
    return;
  }
});
