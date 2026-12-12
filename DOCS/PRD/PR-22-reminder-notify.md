# PR-22 · 알람 창·10분 연기·절전 복구

| 상위 작업 | 선행 PR | 예상 변경량 | 상태 |
|---|---|---:|---|
| S1 | [PR-21](PR-21-reminder-editor.md) | 약 415줄 | PR 열림 · 구현 완료, 리뷰 대기 |

## 사용자에게 생기는 변화

시간이 되면 지정 PC에 OS 알림 또는 팝업이 뜨고 사용자가 완료하거나 10분 미룬다.

## 변경할 코드

| 예정 경로 | 담당 동작 | 예상 줄 |
|---|---|---:|
| `apps/extension/src/reminders/{delivery.ts,reconcile.ts}` | 로컬 예약 동기화, 발생 ID 처리, 절전·재시작 복구 | 165 |
| `apps/extension/entrypoints/{background.ts,reminder/App.tsx}`, `apps/extension/wxt.config.ts` | 선택한 알림 또는 창, 완료·연기·권한 상태 | 135 |
| `apps/extension/tests/reminder-delivery.test.ts` | 권한 거절, 늦은 발생·중복 이벤트·기기 변경 | 115 |

## 구현 계약

표시 직전 서버에서 발생 ID·대상·상태를 확인한다. 오프라인이면 재연결 뒤 최신 미완료 건으로 대조한다. Chrome 완전 종료 중에는 다음 시작 시 놓친 일정으로 표시한다.

## 완료 조건

- [x] 정상 상태에서 일회·반복 알람이 선택한 기기 한 곳에 뜨고 완료·10분 연기 후 중복 창이 남지 않는다.
- [x] 절전 중 여러 시각이 지나도 복귀 후 최신 미완료 한 건만 알린다. 권한 거절 시 화면에서 해결 방법과 놓친 일정을 볼 수 있다.

## 구현 메모 (2026-12-12)

- 실제 경로: 동기화·표시·완료/연기는 `apps/extension/src/reminders/delivery.ts` 한 파일에 두었다(기획서의 `reconcile.ts`는 따로 만들지 않음). 목록 UI `src/reminders/ActiveReminders.tsx`를 팝업과 알람 창(`entrypoints/reminder/`)이 같이 쓴다. 백그라운드 연결 `entrypoints/background.ts`, 권한 `wxt.config.ts`·`scripts/check-manifest.mjs`(alarms·notifications 추가), 알림 아이콘 `public/icon-128.png`. 테스트 `tests/reminder-delivery.test.tsx`(팝업을 함께 그려 `.tsx`).
- 띄울지 판단: 서버 `reminder_target_due`가 `overdue=true`라고 한 건만 띄운다. 아직인 건은 발생마다 `chrome.alarms`를 그 시각에 걸고, PC 시계로는 지났는데 서버가 아직이라고 하면 30초 뒤에 다시 묻는다. 5분마다, Chrome 시작·설치 때, 연결이 돌아올 때(`online`), 팝업을 열 때도 묻는다.
- 한 번만: 동기화를 한 줄로 세워(약속 체인) 알람·시작·메시지가 겹쳐도 같은 (발생 ID, fire_seq)는 한 번만 띄운다. 띄우기 전에 기록부터 남긴다. 서버 목록에서 빠졌거나 순번이 바뀐 표시(완료·연기·다른 설치로 옮김·삭제)는 다음 동기화에서 닫는다. 연기 뒤 동기화를 못 하고 시각이 지나도 이전 순번 알림은 닫고 새 순번으로 띄운다.
- 절전·종료 복구: 서버가 알람마다 가장 최근 미완료 한 건만 열어 두므로(PR-20) 깨어난 뒤 한 건만 뜬다. 울릴 시각보다 5분 넘게 늦게 띄우면 ‘놓친 알람’으로 표시한다. 연결이 끊긴 동안은 떠 있는 것을 두고 새로 띄우지 않으며, 다시 연결되면 남은 건을 띄운다.
- 권한: `chrome.notifications.getPermissionLevel()`이 denied면 알림 대신 작은 창으로 띄우고, 팝업에 macOS·Windows 알림 설정 위치를 보인다. OS 쪽에서만 꺼진 경우는 Chrome이 알려 주지 않으므로 실제 기기 확인이 필요하다. 알림을 놓치거나 창을 닫아도 팝업 목록에서 완료·10분 연기를 할 수 있다.
- 계정·설치: 계정이 바뀌면 이전 계정의 표시를 닫는다. 설치가 해제되면(`TARGET_UNAUTHORIZED`) 모두 닫고 팝업은 다시 등록을 안내한다.
- 검증(시뮬레이션): 확장 vitest 15건(전체 46건), tsc, `wxt build`, manifest 검사. 변형 검사로 중복 제거·직렬화·서버 판단·권한 대체·순번 변경 닫기·오프라인 유지·계정 전환·놓친 표시·30초 하한을 하나씩 빼면 각각 테스트가 실패한다.
- 리뷰 반영(Codex): 알림 본문을 눌러 연 창을 기록하지 않아, 다른 곳에서 처리돼도 낡은 창이 남고 여러 번 누르면 창이 겹쳤다 → `openFromNotification`이 지금 띄운 (발생, 순번)일 때만 창을 열고 `windowId`를 기록한다. 이미 연 창이 있으면 앞으로 가져오고, 사용자가 닫았으면 새로 연다. 동기화가 표시를 닫을 때 알림과 창을 모두 닫는다. 이미 처리한 건의 알림을 누르면 알림만 닫는다. 확장 vitest 16건(전체 47건), 각 부분을 되돌린 변형 5개가 모두 테스트에 걸린다.
- 남은 일(HK): 두 OS에서 실제 알림·창, 절전 복귀, 알림 권한 끄기 확인. `VITE_REMINDERS_ENABLED=true` 빌드. 새 권한(알림 표시)이 설치 화면에 경고로 뜬다.

**리뷰에 남길 증거** · 두 OS에서 실제 알림/팝업 및 절전 복귀 확인.

[전체 PR 기획서](README.md) · [후속 기능 설계](../ROADMAP.md)
