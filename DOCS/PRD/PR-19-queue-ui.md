# PR-19 · 웹에서 예약·상태 확인·취소

| 상위 작업 | 선행 PR | 예상 변경량 | 상태 |
|---|---|---:|---|
| Q1 | [PR-18](PR-18-mac-cli-runner.md) | 약 340줄 | 코드·테스트 완료 · 실제 맥 왕복 확인 대기 |

## 사용자에게 생기는 변화

사용자는 웹에서 맥·프로젝트·프롬프트·희망 시각을 골라 예약하고 실제 실행 결과를 확인한다.

## 변경할 코드

| 예정 경로 | 담당 동작 | 예상 줄 |
|---|---|---:|
| `apps/web/src/automation/{JobForm.tsx,JobList.tsx}` | 예약 입력, 대상 시각·상태·최근 결과 | 165 |
| `packages/shared/src/automation/jobs.ts`, `apps/web/src/App.tsx` | 예약·취소·사용자 재개, 진입점 연결 | 75 |
| `apps/web/tests/jobs-flow.test.tsx` | 오프라인·제한·중복 요청·취소 UI | 100 |

## 구현 계약

예약 시각은 현지 입력을 UTC로 변환한다. waiting_limit에는 공급자가 알려준 다음 시각 또는 수동 재개를 보여준다. needs_review는 실행 기록을 먼저 열고 사용자가 새 시도를 선택할 수 있게 한다.

## 완료 조건

- [ ] 예약한 작업이 지정한 맥의 프로젝트에서 실행되고 실제 시작·종료·짧은 결과가 보인다. (화면·서버는 완료, 실제 맥 왕복은 HK)
- [x] 맥 오프라인·기한 전 취소·해제 시각 불명·이미 끝난 작업 취소에 맞는 상태를 표시한다.

## 구현 메모 (2026-12-12)

- 실제 경로: `apps/web/src/automation/{Jobs,JobForm,JobList}.tsx`, `jobs.css`, `packages/shared/src/automation/jobs.ts`, `App.tsx`(실행 기기 아래, `VITE_AUTOMATION_ENABLED`일 때만). 테스트는 다른 화면 테스트와 같은 곳인 `apps/web/src/automation/jobs.test.tsx`.
- 서버: 마이그레이션 `20261212001600_agent_job_history.sql`의 `list_agent_job_attempts(job_id)`(본인 작업만, 시도 번호·상태·기기·시각·이유, 프롬프트 제외, authenticated만). pgTAP `supabase/tests/agent_job_history.sql` plan 3.
- 예약: 맥(해지 안 됨·프로젝트 있음)과 프로젝트, 프롬프트(2만 자), ‘바로’ 또는 ‘시각 지정’. `datetime-local` 현지 시각을 `localInputToUtc`로 UTC ISO로 바꾸고, 없는 날짜·서머타임으로 밀리는 시각·지난 시각은 받지 않는다. 요청 ID는 성공할 때까지 유지해 두 번 누르거나 연결 실패 뒤 다시 보내도 한 건만 생긴다.
- 목록: `describeAgentJob`으로 상태·이유를 보이고, 결과 요약(2000자)을 그대로 보인다. 시각이 지난 queued는 ‘맥 연결 대기’(맥 오프라인), 해제 시각 불명은 재개 대기로 보인다. 진행 중인 작업이 있을 때만 10초마다, 창으로 돌아오면 바로 다시 읽는다.
- 취소·재개: 끝난 작업 취소는 서버가 그대로 돌려주므로 ‘이미 끝난 작업이라 취소하지 않았습니다’로 알린다. ‘확인 필요’는 실행 기록을 연 뒤에만 ‘다시 실행’이 눌린다.
- 검증: 웹 vitest 10건(바로 예약·요청 ID 유지·중복 제출·현지→UTC(서울 시간대)·상태 표시·취소·끝난 작업 취소·기록 먼저·폴링·준비 안내), 웹 전체 100건, 빌드. 변형 검사로 실패 때 요청 ID 바꿈, 기록 확인 생략, 중복 제출 허용, UTC 그대로, 끝난 작업 안내 생략이 각각 테스트에 걸린다. pgTAP 3건 로컬 통과, anon 권한을 열면 실패한다.
- 남은 일(HK): `supabase db push`, `VITE_AUTOMATION_ENABLED=true`로 웹 예약 → 실제 맥 `dtsync-agent run` → 완료까지 한 건의 이력 기록.

**리뷰에 남길 증거** · 웹 예약부터 완료까지 한 건의 이력.

[전체 PR 기획서](README.md) · [후속 기능 설계](../ROADMAP.md)
