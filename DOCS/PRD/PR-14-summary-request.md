# PR-14 · 선택한 텍스트의 AI 설명 요청

| 상위 작업 | 선행 PR | 예상 변경량 | 상태 |
|---|---|---:|---|
| A1 | [PR-11](PR-11-personal-release.md) | 약 375줄 | 코드·테스트 완료 · 운영 화면은 PR-15에서 켬 |

## 사용자에게 생기는 변화

사용자가 자신의 텍스트 하나에 ‘설명 만들기’를 눌러 원문이 외부 모델로 전송되는 작업을 명시적으로 요청한다.

## 변경할 코드

| 예정 경로 | 담당 동작 | 예상 줄 |
|---|---|---:|
| `supabase/migrations/20261212001200_summary_jobs.sql` | 요약 작업·결과 스키마, 소유권, 입력 해시별 작업 합치기 | 155 |
| `apps/web/src/inbox/SummaryAction.tsx` | 원문 전송 안내, 요청·대기·실패·결과 상태 | 115 |
| `packages/shared/src/inbox/summary.ts`, `supabase/tests/summary_request.sql` | 요청 계약과 격리·중복 검증 | 105 |

## 구현 계약

request_summary(item_id)는 소유자·ready·text 상태를 확인하고 현재 입력 해시의 기존 작업 또는 새 job_id를 반환한다. 운영 화면 노출은 처리기가 준비된 PR-15에서 켠다.

## 완료 조건

- [x] 같은 항목으로 두 번 요청해도 작업이 한 건이고 다른 계정·파일·삭제 항목은 요청할 수 없다.
- [x] 가짜 작업 응답으로 대기·실패·성공 상태를 표시하며 원문 복사가 계속 된다.

## 구현 메모 (2026-12-12)

- `public.summary_jobs`는 RLS를 켜고 직접 권한을 모두 회수했다. 사용자는 `request_summary(p_item_id)`, `get_summary(p_item_id)` 두 함수로만 접근한다.
- 입력 해시는 원문 UTF-8의 SHA-256이고 `(item_id, input_hash)`가 유일하다. 같은 원문으로 다시 요청하면 기존 작업을 돌려주고, 실패한 작업은 사용자가 다시 요청할 때만 같은 작업을 `queued`로 되돌린다(자동 재시도는 PR-15에서 정한다).
- 다른 계정·없는 항목·삭제 항목은 모두 `NOT_FOUND`로 같게 거절해 존재 여부를 드러내지 않는다. 파일은 `SUMMARY_TEXT_ONLY`다.
- 항목이 `deleted`가 되면 트리거가 그 항목의 작업을 지운다. 처리기가 늦게 돌아와도 결과를 남길 행이 없다.
- 결과 열의 상한(제목 80자, 설명 400자, 태그 3개)은 PR-15 처리기 출력 형식에 맞춰 바꿀 수 있다.
- `VITE_SUMMARY_ENABLED`는 `envPrefix`(`VITE_SUPABASE_`) 밖에 두고 `vite.config.ts`의 `define`으로 `'true'`/`'false'`만 넣는다(`src/config/publicFlags.ts`). 다른 값은 번들에 들어가지 않는다.
- 화면은 `VITE_SUMMARY_ENABLED=true`일 때만 텍스트 행에 ‘설명 만들기’를 보인다. 누르면 원문이 외부 AI 모델로 간다는 확인을 먼저 띄우고, 확인한 뒤에만 요청한다. 대기·처리 중에는 3초마다 상태를 다시 읽는다.
- 검증: pgTAP `supabase/tests/summary_request.sql`(plan 5), vitest `apps/web/src/inbox/summary.test.tsx` 6건. 변형 검사로 삭제 트리거 제거, 실패 재요청 제거, 확인 단계 생략, 폴링 제거, 파일 행 노출이 각각 테스트에 걸리는 것을 확인했다.

**리뷰에 남길 증거** · 작업 큐와 화면을 가상 응답으로 연결한 결과.

[전체 PR 기획서](README.md) · [후속 기능 설계](../ROADMAP.md)
