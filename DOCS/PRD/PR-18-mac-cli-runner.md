# PR-18 · 맥에서 예약 프롬프트 한 건 실행

| 상위 작업 | 선행 PR | 예상 변경량 | 상태 |
|---|---|---:|---|
| Q1 | [PR-17](PR-17-queue-state.md) | 약 410줄 | 초안 PR 열림 · 구현 예정 |

## 사용자에게 생기는 변화

등록된 프로젝트에서 허용한 공식 CLI 읽기 전용 작업을 한 번 수행하고 상태를 돌려준다.

## 변경할 코드

| 예정 경로 | 담당 동작 | 예상 줄 |
|---|---|---:|
| `apps/agent/src/{runner.ts,lease.ts}` | 작업 가져오기, 실행 시작 수락, 임대 갱신·중단·결과 보고 | 150 |
| `apps/agent/src/providers/claude.ts` | 단일 공급자의 구조화 인자, 표준입력, 출력·제한 응답 해석 | 120 |
| `apps/agent/tests/runner.test.ts` | 가짜 CLI·시계로 절전, 오류, 취소·시간 초과 검증 | 140 |

## 구현 계약

등록된 프로젝트 ID를 로컬에서 조회한다. 비대화식 CLI에 프롬프트를 데이터로 전달하고 읽기 전용 권한을 적용한다. 재시도 시각이 없으면 수동 재개에 둔다. 일반 출력에 자격증명이나 원문 전체를 기록하지 않는다.

## 완료 조건

- [x] 가짜 CLI로 제한 응답·인증 만료·취소를 검증한다. (설치된 공식 CLI로 읽기 전용 샘플 한 건 실행은 HK가 실제 맥에서)
- [x] running 기록 뒤 재부팅해도 같은 프롬프트가 자동 중복 실행되지 않는다. PC가 꺼진 동안의 queued 작업은 다음 연결 때 처리한다.

## 구현 메모 (2026-12-12)

- 실제 경로: `apps/agent/src/{runner,lease}.ts`, `apps/agent/src/providers/claude.ts`, 명령 `dtsync-agent run [--once] [--timeout-minutes 30]`. 테스트 `apps/agent/tests/{runner,claude}.test.ts`, 가짜 CLI `apps/agent/tests/fixtures/fake-claude.mjs`.
- 순서: 남은 결과 보내기 → `agent_claim_job` → 공급자·프로젝트 확인(실패면 CLI 없이 failed) → `agent_start_job` 성공 뒤에만 CLI 실행 → 임대의 1/3마다 `agent_renew_job` → `agent_finish_job`.
- Claude 실행: `claude -p --output-format json --tools Read,Grep,Glob --allowedTools Read,Grep,Glob --permission-mode dontAsk [--resume 세션]`. 프롬프트는 표준입력으로만 넘기고 인자에 넣지 않는다. 작업 폴더는 로컬 설정에 등록된 실제 경로만 쓴다. CLI 환경에는 PATH·HOME·언어 설정과 `CLAUDE_*`·`ANTHROPIC_*`만 넘기고 `DTSYNC_*` 등은 넘기지 않는다. 시간 초과(기본 30분)나 중단이면 프로세스 그룹 전체에 SIGTERM, 5초 뒤 SIGKILL.
- 결과 해석: 성공 JSON → succeeded(결과 2000자까지). 사용량 제한 문구 → limited, `|초단위시각`이 있을 때만 retry_at(없으면 재개 대기). 로그인 만료 문구 → AUTH_EXPIRED, 그 밖 CLI_ERROR·CLI_OUTPUT_UNREADABLE·CLI_NOT_FOUND·TIMEOUT. 문구 판별은 CLI 버전에 따라 바뀔 수 있어 실제 맥에서 확인이 필요하다.
- 취소·임대: 갱신 응답이 cancel_requested면 CLI를 멈추고 canceled. 갱신이 LEASE_EXPIRED·STALE_ATTEMPT 등이거나, 연결이 끊긴 채 임대 시각이 지나면(절전 포함) CLI를 멈추고 결과를 보내지 않는다. 서버가 그 작업을 확인 필요(LEASE_LOST)로 돌리므로 자동으로 다시 실행되지 않는다. 실행기를 끄면(Ctrl-C) AGENT_STOPPED로 보고한다.
- 재부팅: CLI 직전에 `running.json`(0600)을 남기고 결과를 `pending-results.json`(0600)에 먼저 적은 뒤 보낸다. 다음 실행 때 결과 없는 표시는 끊긴 시도로 알리고 다시 실행하지 않으며, 못 보낸 결과는 새 작업보다 먼저 보낸다. 로그에는 작업 ID와 상태만 남기고 프롬프트·출력 원문은 남기지 않는다. 한 맥에서 `run` 루프는 `runner.lock`으로 하나만 돈다.
- 검증: 실행기 vitest 36건(가짜 CLI로 표준입력·읽기 전용 인자·환경 필터·제한·인증·시간 초과·중단·CLI 없음, 가상 시계로 갱신·취소·절전·연결 끊김·보고 실패·재부팅). 변형 검사로 임대 잃은 뒤 보고, 남은 결과 무시, 임대 시각 무시, 취소 무시, 환경 그대로 넘김, 결과 로컬 보관 생략이 각각 테스트에 걸리는 것을 확인했다.
- 리뷰 반영(Codex): ① 갱신 요청이 응답 없이 걸리면 임대 시각이 지나도 CLI가 계속 돌고, 종료·결과 보고도 그 요청을 기다렸다 → 갱신 응답은 임대가 끝날 시각까지만 기다리고 넘으면 잃은 것으로 보고 멈춘다. 새 마감은 요청을 보낸 시각부터 잡는다. 멈출 때는 걸린 요청을 기다리지 않는다. ② 작업을 받거나 시작하는 사이에 Ctrl-C·SIGTERM이 오면 그 신호를 놓쳐 CLI를 끝까지 돌렸다 → 이미 중지 신호가 와 있으면 CLI를 띄우지 않고 `AGENT_STOPPED`로 보고한다. ③ 갱신이 늦게 실패하면 다음 시도까지 20초를 다 쉬어 임대가 끝난 뒤에도 CLI가 돌 수 있었다 → 쉬는 시간을 임대가 남은 만큼으로 줄여, 끝날 시각에 멈춘다. ④ 강제로 꺼진 이전 루프의 `runner.lock`이 남으면, 기다리지 않는 잠금이라 치우기만 하고 바로 `RUNNER_BUSY`로 끝났다 → 주인 없는 잠금을 치운 직후에는 한 번 더 잡아 본다(PR-16 잠금 코드). ⑤ 시작 응답이 늦게 오면 응답 받은 시각부터 임대를 새로 세어, 서버에서는 끝난 시도를 그대로 실행할 수 있었다 → 시작 요청을 보내기 직전 시각을 임대 시작으로 잡고, 응답을 받았을 때 이미 지났으면 CLI를 띄우지 않는다. ⑥ CLI 부모가 SIGTERM에 먼저 끝나면 SIGKILL 예약을 지워, SIGTERM을 무시한 자손이 남았다 → 결과를 돌려준 뒤에도 유예가 지나면 프로세스 그룹 전체에 SIGKILL을 보낸다. ⑦ 요약을 UTF-16 단위로 잘라 이모지가 반으로 갈리면 서버가 결과 보고를 거부하고, 보고를 못 한 결과 때문에 다음 작업도 막혔다 → 코드 포인트로 자른다. 실행기 vitest 49건, 각 수정을 되돌린 변형은 각각 테스트에 걸린다. ⑧ SIGKILL 예약을 `unref()`해, `--once`처럼 할 일이 끝난 에이전트 프로세스는 예약이 실행되기 전에 꺼졌고 SIGTERM을 무시한 자손이 남았다 → 예약은 프로세스를 붙잡아 두고, 그룹이 먼저 사라지면 따로 도는 감시가 예약을 일찍 지운다. 별도 Node 프로세스에서 실행해 결과를 받은 뒤 바로 끝나도 자손이 꺼지는지 확인하는 테스트를 더했다(실행기 vitest 50건, `unref()`를 되살린 변형은 이 테스트에 걸린다).
- 남은 일(HK): 실제 맥에서 `dtsync-agent run --once`로 공식 Claude Code CLI 읽기 전용 샘플 한 건(CLI 버전과 결과 기록), 로그인 만료·사용량 제한 때 실제 문구가 위 판별에 맞는지 확인.

**리뷰에 남길 증거** · 검증한 CLI·버전과 실제 실행 결과. 두 번째 공급자와 Windows 실행기는 후속이다.

[전체 PR 기획서](README.md) · [후속 기능 설계](../ROADMAP.md)
