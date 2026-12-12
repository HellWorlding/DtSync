# PR-20 · 지정 기기 알람과 발생 기록

| 상위 작업 | 선행 PR | 예상 변경량 | 상태 |
|---|---|---:|---|
| S1 | [PR-12](PR-12-extension-popup.md) | 약 405줄 | 초안 PR 열림 · 구현 예정 |

## 사용자에게 생기는 변화

일회 또는 요일별 일정이 지정된 Chrome 설치 한 곳에 배정된다.

## 변경할 코드

| 예정 경로 | 담당 동작 | 예상 줄 |
|---|---|---:|
| `supabase/migrations/016_reminders.sql` | 알람용 설치 ID 등록, 일정·발생 ID·소유권, 완료·연기 | 175 |
| `packages/shared/src/reminders/schedule.ts` | IANA 시간대로 다음 발생 계산과 복구 기준 | 100 |
| `supabase/tests/reminders.sql`, `packages/shared/tests/schedule.test.ts` | DST 경계·대상 기기·완료/연기 경합 | 130 |

## 구현 계약

알람 대상은 계정에 등록한 확장 설치 ID다. CLI 러너를 요구하지 않는다. 일정은 현지 시각·시간대·요일을 보존한다. 같은 현지 시각이 두 번 나타나면 첫 시각을 사용하고 사라지는 시각은 그날의 다음 유효 시각으로 정한다.

## 완료 조건

- [x] 서울 평일 14시 일정을 주말·시간대가 다른 PC에서 조회해도 원래 지역 기준으로 표시한다.
- [x] 동일 발생 ID의 완료·10분 연기를 여러 번 제출해도 한 동작만 확정되고 다른 계정·다른 대상 설치는 발생 건을 소비할 수 없다.

## 구현 메모 (2026-12-12)

- 실제 경로: 마이그레이션 `supabase/migrations/20261212001700_reminders.sql`(저장소의 시각 번호 규칙을 따름), `packages/shared/src/reminders/schedule.ts`. 테스트는 `supabase/tests/reminders.sql`(pgTAP plan 7), 공용 코드 테스트 자리인 `apps/web/src/reminders/schedule.test.ts`, 경합 스크립트 `supabase/tests/race/reminder_act_race.sh`(CI storage-integration 단계).
- 대상 설치: 확장이 로그인한 사용자 세션으로 `register_reminder_target(name, secret)`을 부른다. 비밀(64자 16진)은 확장이 만들어 로컬에만 두고 서버는 SHA-256만 둔다. 같은 비밀로 다시 부르면 같은 설치, 남의 설치 비밀이면 `TARGET_UNAUTHORIZED`, 계정당 10곳(`TOO_MANY_TARGETS`). CLI 러너는 필요 없다.
- 일정: 제목(80자), 일회 날짜 또는 ISO 요일(월=1 … 일=7, 비트로 저장), 분 단위 현지 시각, IANA 시간대(`posix/`·`right/` 제외)를 그대로 둔다. 같은 request_id는 같은 알람, 지난 일회 시각은 `PAST_TIME`, 진행 중 알람 계정당 100.
- 서머타임: 두 번 나오는 현지 시각은 앞 시각, 사라지는 시각은 그날의 다음 유효 시각(예: 뉴욕 02:30 → 03:00 EDT, 로드하우섬 30분 전환 포함). SQL과 TS가 같은 표로 테스트한다.
- 발생 건: 알람마다 열린 발생 건은 하나(고유 ID, 일정 시각, 실제 울릴 시각, fire_seq). 확장이 `reminder_target_due`를 부를 때 지난 발생 뒤로 더 새 발생 시각도 지났으면 앞의 것을 missed로 닫고 가장 최근 한 건만 연다(‘놓친 알람’ 기준).
- 완료·10분 연기: `reminder_act(target, secret, occurrence, fire_seq, done|snooze)`. 알람 행과 발생 행을 잠그고 fire_seq가 지금 값과 같을 때만 확정한다. 다시 내거나 다른 버튼을 동시에 눌러도 `applied=false`와 지금 상태를 돌려준다. 연기한 시각 전 완료는 `NOT_DUE`. 다른 계정은 `TARGET_UNAUTHORIZED`, 같은 계정의 다른 설치는 `NOT_FOUND`.
- 검증: pgTAP 7건(서머타임 표, 등록, 원래 지역 기준 다음 발생, 대상 설치만 조회, 한 동작만 확정, 놓친 알람 모음, 일회 종료·해지), 경합 스크립트(동시 6건 중 1건만 확정), TS 6건(로스앤젤레스 시간대에서 토요일에 조회해도 ‘12월 14일 (월) 14:00’). 변형 검사로 fire_seq 무시, 중복 시각 뒤 것 선택, 놓친 알람 안 모음, 잠금·설치 확인 제거, 건너뛴 시각 처리 제거, 기준일 무시가 각각 테스트에 걸린다.
- 리뷰 반영(Codex): ① 울릴 시각 1분 전부터 완료·연기를 받아, 09:10으로 연기한 건을 09:09에 완료하면 다시 울리기 전에 끝나 버렸다 → 울릴 시각(fire_at) 전에는 여유 없이 `NOT_DUE`. 연기 시각 1초 전 완료·연기가 막히는지 pgTAP에 넣었고, 1분 여유로 되돌리면 실패한다. 확장이 조금 일찍 울려 `NOT_DUE`를 받으면 그 시각에 다시 보내는 일은 PR-22에서 다룬다. ② 알람을 지우면 request_id 기록도 함께 사라져, 응답을 못 받고 늦게 다시 보낸 만들기가 지운 알람을 새로 만들어 다시 울렸다 → 지울 때 request_id를 `reminder_deleted_requests`에 남기고(직접 읽기·쓰기 권한 없음, 계정 삭제 시 함께 지움), 같은 request_id 만들기는 `REMINDER_DELETED`. 지우기도 만들기와 같은 계정 잠금으로 차례를 세운다. pgTAP 8건, 확인을 없앤 변형은 테스트에 걸린다.
- 남은 일(HK): `supabase db push`. 확장의 등록·알림 화면은 PR-21·PR-22에서 붙인다.

**리뷰에 남길 증거** · 가상 시계 기준의 발생 일정표와 동시 요청 결과.

[전체 PR 기획서](README.md) · [후속 기능 설계](../ROADMAP.md)
