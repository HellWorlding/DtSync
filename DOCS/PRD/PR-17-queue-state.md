# PR-17 · 작업 예약과 단일 실행권 관리

| 상위 작업 | 선행 PR | 예상 변경량 | 상태 |
|---|---|---:|---|
| Q1 | [PR-16](PR-16-agent-pairing.md) | 약 455줄 | 초안 PR 열림 · 구현 예정 |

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

- [ ] 지정 시각 전이나 다른 기기에서 claim할 수 없다. 두 실행기가 경쟁해도 한 시도만 선점한다.
- [ ] 실행 중 연결 실패·오래된 시도의 완료·중복 결과·취소와 시작의 경합에서 추가 CLI 호출을 예약하지 않는다.

**리뷰에 남길 증거** · 시간을 고정한 전이 테스트와 각 상태의 사용자 표시값.

[전체 PR 기획서](README.md) · [후속 기능 설계](../ROADMAP.md)
