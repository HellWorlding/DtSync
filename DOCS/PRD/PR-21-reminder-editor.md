# PR-21 · 웹에서 알람 시각과 대상 편집

| 상위 작업 | 선행 PR | 예상 변경량 | 상태 |
|---|---|---:|---|
| S1 | [PR-20](PR-20-reminder-model.md) | 약 350줄 | PR 열림 · 구현 완료, 리뷰 대기 |

## 사용자에게 생기는 변화

내가 정한 기기에서 언제 어떤 창이 뜰지 웹에서 보고 바꾼다.

## 변경할 코드

| 예정 경로 | 담당 동작 | 예상 줄 |
|---|---|---:|
| `apps/extension/src/reminders/register.ts`, `apps/extension/entrypoints/popup/App.tsx` | 알람 받을 설치 등록과 별칭 | 90 |
| `apps/web/src/reminders/{ReminderForm.tsx,ReminderList.tsx}`, `apps/web/src/App.tsx` | 일정 생성·수정·삭제, 알림/팝업 선택, 다음 시각 | 160 |
| `apps/web/tests/reminder-editor.test.tsx` | 등록 기기 없음·반복 규칙·편집·삭제 | 100 |

## 구현 계약

기기 목록이 비면 확장을 여는 방법을 표시한다. 같은 계정의 여러 Chrome 설치를 구별한다. UTC 저장 시각을 화면에서는 일정의 시간대와 함께 표시한다.

## 완료 조건

- [x] 일회·평일 반복 일정을 만들고 시간을 바꾸면 다음 발생이 바뀐다. 지정 기기를 바꾸면 이전 설치는 예정 목록에서 빠진다.
- [x] 삭제한 일정의 오래된 발생 ID로 완료를 시도해도 되살아나지 않는다.

## 구현 메모 (2026-12-12)

- 실제 경로: 마이그레이션 `supabase/migrations/20261212001800_reminder_editor.sql`, pgTAP `supabase/tests/reminder_editor.sql`(plan 7), 공용 RPC 래퍼 `packages/shared/src/reminders/api.ts`, 웹 `apps/web/src/reminders/{Reminders,ReminderForm,ReminderList}.tsx`·`targetLabel.ts`, 확장 `apps/extension/src/reminders/register.ts`와 팝업 `ReminderSetup`. 웹 테스트는 이 저장소의 웹 테스트 자리(`src/**`)에 맞춰 `apps/web/src/reminders/reminderEditor.test.tsx`에 두었다.
- 기능 플래그: 웹은 `VITE_REMINDERS_ENABLED=true`일 때만 알람 패널을 그린다(`publicFlags.ts`에 등록). 확장도 같은 이름의 빌드 변수가 `true`일 때만 팝업에 등록 영역을 보인다. 값은 HK가 배포 환경에서 켠다.
- 수정(`update_reminder`): 제목·보여 줄 방식(알림/팝업 창)만 바꾸면 열린 발생 건과 연기를 그대로 둔다. 설치·규칙·시각·시간대를 바꾸면 열린 발생 건을 닫는다(이미 울릴 시각이 지났으면 missed, 아니면 지움) 그리고 새 규칙으로 다음 발생을 연다. 끝난 일회 알람도 앞으로의 시각으로 고치면 다시 켜지고, 지난 시각이면 `PAST_TIME`.
- 설치를 바꾸면 이전 설치의 `reminder_target_due`에서 빠지고, 이전 설치가 들고 있던 발생 ID로 `reminder_act`를 불러도 `applied=false`·`next=null`이다. 이를 위해 `reminder_act`의 `next`를 그 설치의 발생 건으로만 좁혔다(새 설치의 발생 ID가 이전 설치로 새지 않게).
- 삭제한 알람: 발생 건이 함께 지워져 오래된 발생 ID로 완료하면 `NOT_FOUND`이고 알람이 되살아나지 않는다(pgTAP 6).
- 설치 이름: `rename_reminder_target`(1~40자). 같은 이름의 설치가 여럿이면 웹에서 `이름 (등록 12월 10일 10:00)`처럼 등록 시각을 붙이고, 설치 목록에 마지막 확인 시각을 보인다.
- 시간대: 저장은 UTC 발생 시각이지만 화면은 알람의 시간대로 `12월 14일 (월) 14:00 (Asia/Seoul)`처럼 보인다. 웹 테스트는 보는 기기를 로스앤젤레스로 두고 서울 알람을 확인한다. 만들기 전에 같은 계산으로 ‘다음 알람’을 미리 보인다.
- 확장 등록: 계정별 키 `dtsync.reminders.<userId>`에 64자 16진 비밀·이름·설치 ID를 둔다. 서버를 부르기 전에 비밀을 먼저 저장해 응답을 못 받고 다시 눌러도 같은 설치가 돌아온다. 웹에서 해제된 설치(`TARGET_UNAUTHORIZED`)면 기록을 지우고 다음 등록은 새 비밀을 쓴다. 팝업을 열 때는 저장소만 읽고 서버는 부르지 않는다.
- 요청 ID: 웹의 만들기는 입력이 같으면 실패 뒤 다시 보내도 같은 request_id, 입력을 바꾸면 새 ID. PR-20 리뷰 반영으로 지운 알람의 request_id는 `REMINDER_DELETED`를 받으므로, 다시 만드는 `create_reminder`에도 같은 확인을 넣었고 웹은 그 응답을 알린 뒤 다음 누름에서 새 ID를 쓴다.
- 검증: pgTAP 7건(이름 바꾸기, 보여 줄 방식, 시간·요일 변경 시 새 다음 발생, 제목만 고치면 연기 유지, 설치 변경, 끝난 일회 재개·지난 시각·삭제 뒤 오래된 ID, 다른 계정·익명 거부). PR-20 `reminders.sql` 8건도 이 마이그레이션 위에서 통과. 웹 vitest 8건, 확장 vitest 7건(전체 확장 31건). 변형 검사: SQL(규칙 변경 무시, 울린 발생 지움, next 설치 필터 제거, 시간 비교 제거), 웹(요청 ID 항상 새로·항상 유지, 지우기 확인 생략, 같은 이름 구별 제거), 확장(비밀 매번 새로, 호출 전 저장 생략, 해제 시 기록 유지, 계정 공용 키)이 각각 테스트에 걸린다.
- 리뷰 반영(Codex): ① 이미 울린(연기 중 포함) 일회 알람은 다음 시각이 없어 제목·보여 줄 방식만 고쳐도 ‘지난 시각’으로 막혔다 → 켜진 알람의 설치·규칙·시각·시간대가 그대로면 시각 검사를 건너뛴다(서버도 이때 열린 발생 건과 연기를 유지). ② 창 포커스로 시작한 다시 읽기가 만들기·고치기·지우기 뒤에 도착하면 낡은 목록으로 덮었다 → 다시 읽기마다 번호를 매기고, 변경이 성공하면 진행 중이던 읽기를 버린다. 웹 알람 테스트 10건, 두 수정을 되돌린 변형은 각각 테스트에 걸린다.
- 남은 일(HK): `supabase db push`, 두 플래그 켜기, 실제 Chrome 두 곳 등록 확인. 알림·팝업 창을 실제로 띄우는 일은 PR-22에서 한다.

**리뷰에 남길 증거** · 두 설치를 등록한 가상 계정의 일정 생성·편집 결과.

[전체 PR 기획서](README.md) · [후속 기능 설계](../ROADMAP.md)
