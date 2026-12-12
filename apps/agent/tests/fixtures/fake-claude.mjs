#!/usr/bin/env node
// 테스트용 가짜 Claude Code CLI. 받은 인자·폴더·환경·표준입력을 기록하고, 모드에 맞는 출력을 낸다.
import { writeFileSync } from 'node:fs';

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
});
