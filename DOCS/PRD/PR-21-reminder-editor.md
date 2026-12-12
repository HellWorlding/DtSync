# PR-21 · 웹에서 알람 시각과 대상 편집

| 상위 작업 | 선행 PR | 예상 변경량 | 상태 |
|---|---|---:|---|
| S1 | [PR-20](PR-20-reminder-model.md) | 약 350줄 | 초안 PR 열림 · 구현 예정 |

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

- [ ] 일회·평일 반복 일정을 만들고 시간을 바꾸면 다음 발생이 바뀐다. 지정 기기를 바꾸면 이전 설치는 예정 목록에서 빠진다.
- [ ] 삭제한 일정의 오래된 발생 ID로 완료를 시도해도 되살아나지 않는다.

**리뷰에 남길 증거** · 두 설치를 등록한 가상 계정의 일정 생성·편집 결과.

[전체 PR 기획서](README.md) · [후속 기능 설계](../ROADMAP.md)
