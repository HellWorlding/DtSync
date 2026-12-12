# PR-17 · 작업 예약과 단일 실행권 관리

| 상위 작업 | 선행 PR | 예상 변경량 | 상태 |
|---|---|---:|---|
| Q1 | [PR-16](PR-16-agent-pairing.md) | 약 455줄 | 코드·테스트 완료 · 운영 DB 적용 대기 |

## 사용자에게 생기는 변화

정해진 시각이 된 작업 하나를 지정한 기기만 선점한다.

## 변경할 코드

| 예정 경로 | 담당 동작 | 예상 줄 |
|---|---|---:|
| `supabase/migrations/014_jobs.sql` | 작업·시도·임대 스키마, 사용자 예약·취소 | 115 |
| `supabase/functions/agent-jobs/index.ts`, `supabase/migrations/015_job_transitions.sql` | 기기 인증, claim·시작·갱신·완료·제한 대기·복구 | 195 |
| `supabase/tests/job_transitions.sql` | 동시 claim, 임대 만료, 늦은 완료·취소 경합 | 145 |

## 구현 계약

queued → leased → running 순서이며 갱신·완료에는 attempt_id를 요구한다. 실행 전 만료는 재할당하고 실행 여부가 불명확하면 needs_review에 둔다. 제한 해제 시각을 알면 not_before에 반영한다.

## 완료 조건

- [x] 지정 시각 전이나 다른 기기에서 claim할 수 없다. 두 실행기가 경쟁해도 한 시도만 선점한다.
- [x] 실행 중 연결 실패·오래된 시도의 완료·중복 결과·취소와 시작의 경합에서 추가 CLI 호출을 예약하지 않는다.

## 구현 메모 (2026-12-12)

- 실제 경로: `supabase/migrations/20261212001500_agent_jobs.sql`(계획의 014·015를 한 파일로), `packages/shared/src/automation/jobStatus.ts`(상태 표시값). 테스트 `supabase/tests/agent_jobs.sql`(plan 9), `supabase/tests/agent_jobs_schedule.sql`(CI 전용, pg_cron), `supabase/tests/race/job_claim_race.sh`(실제 연결 경합), `apps/web/src/automation/jobStatus.test.ts`.
- Edge Function `agent-jobs`는 만들지 않았다. PR-16과 같이 실행기 RPC가 매번 기기 ID·비밀을 받아 DB 함수 안에서 인증하므로 중간 함수가 필요 없다.
- 상태: `queued → leased → running → succeeded/failed/canceled`, 그리고 `waiting_limit`, `needs_review`. 시도는 `agent_job_attempts`에 한 줄씩 남고, 갱신·시작·완료는 모두 attempt_id를 받는다.
- 단일 실행권: 실행기 호출은 기기 행을 잠그므로 같은 기기의 claim이 줄을 서고, 한 기기는 leased·running 작업을 하나만 가진다(부분 유일 인덱스로도 막음). 다른 기기의 시도는 `ATTEMPT_NOT_FOUND`.
- CLI는 `agent_start_job`이 성공한 뒤에만 부른다. 시작 전에 임대가 끝나면 시도는 `expired`, 작업은 다시 queued(새 시도로 재배정). 시작 뒤 임대가 끝나면 시도는 `lost`, 작업은 `needs_review`이며 다시 나눠주지 않는다. 그 시도의 늦은 결과는 받아서 확정한다. 정리는 매분 pg_cron과 실행기 claim 때 돈다.
- 추가 CLI 호출을 예약하는 경로는 두 가지뿐이다: 시작 전 임대 만료, 그리고 `limited` 보고에 해제 시각이 있을 때(그 시각 뒤 한 번). 해제 시각이 없거나 시도가 10번을 넘으면 사용자 재개(`resume_agent_job`)를 기다린다. 실패·취소·중복 결과·오래된 시도의 보고는 새 시도를 만들지 않는다.
- 취소: 시작 전(queued·leased·waiting_limit·needs_review)은 바로 canceled, 실행 중은 취소 요청만 남기고 실행기가 `agent_renew_job` 응답의 `cancel_requested`로 알고 멈춘 뒤 canceled를 보고한다. 끝난 작업 취소는 그대로 돌려준다.
- 프로젝트 등록을 지우거나 기기를 해지하면 대기 작업은 정리 때 `PROJECT_REMOVED`·`DEVICE_REVOKED` 실패로 닫힌다.
- 시계: 모든 비교는 `private.agent_now()`를 거친다. pgTAP 테스트는 트랜잭션 안에서 이 함수를 고정 시계로 바꿔 시각을 직접 넘긴다.
- 사용자 표시값(`describeAgentJob`): 예약됨(시각), 맥 연결 대기, 실행 준비 중, 실행 중, 취소 중, 제한 해제 대기(시각 또는 재개 필요), 확인 필요, 완료, 실패(이유), 취소됨. 화면 연결은 PR-19.
- 검증: 로컬 Postgres에서 pgTAP 9/9, 경합 스크립트 통과(붙든 claim이 커밋할 때까지 두 번째 claim이 기다렸다가 빈손, 동시 claim 5개 중 1개만 실행권), 웹 vitest 6건. 변형 검사로 시각 무시, 실행 중 만료를 재배정, 오래된 시도 보고 허용, 시작이 취소 무시, 해제 시각 무시, 중복 결과로 덮어쓰기, 다른 기기 시도 허용, 한 기기 두 작업 허용이 각각 테스트에 걸리는 것을 확인했다.
- 남은 일(HK): `supabase db push`로 운영 DB에 적용.

**리뷰에 남길 증거** · 시간을 고정한 전이 테스트와 각 상태의 사용자 표시값.

[전체 PR 기획서](README.md) · [후속 기능 설계](../ROADMAP.md)
