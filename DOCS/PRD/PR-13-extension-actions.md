# PR-13 · 단축키와 우클릭으로 빠르게 전송

| 상위 작업 | 선행 PR | 예상 변경량 | 상태 |
|---|---|---:|---|
| E1 | [PR-12](PR-12-extension-popup.md) | 약 330줄 | 코드·테스트 완료 · 실제 Chrome 검수 대기 |

## 사용자에게 생기는 변화

입력창을 단축키로 열고, 웹페이지에서 선택한 문장은 우클릭 한 번으로 보낸다.

## 변경할 코드

| 예정 경로 | 담당 동작 | 예상 줄 |
|---|---|---:|
| `apps/extension/{wxt.config.ts,entrypoints/background.ts}` | 명령·컨텍스트 메뉴 등록과 재시작 복구 | 120 |
| `apps/extension/src/selection.ts` | 선택 영역 확인·계정 전송·결과 표시 | 110 |
| `apps/extension/tests/selection.test.ts` | 명령 충돌, 세션 만료, 빈 선택·재시도 | 100 |

## 구현 계약

선택 영역 메뉴는 이벤트에 담긴 텍스트만 읽는다. 단축키는 먼저 Chrome 안에서 제공하며 할당 실패 시 툴바 접근과 단축키 설정 위치를 표시한다.

## 완료 조건

- [ ] 맥과 Windows에서 페이지 선택 영역만 원문 그대로 전송되며 주변 본문은 보내지 않는다.
- [ ] 단축키 충돌·세션 만료 시 실패 이유가 보인다. 작업자 재시작 후 메뉴가 중복 등록되지 않는다.

**리뷰에 남길 증거** · OS별 단축키 확인과 실제 요청에 담긴 가상 선택 텍스트.

[전체 PR 기획서](README.md) · [후속 기능 설계](../ROADMAP.md)

## 구현 메모 (2026-12-12)

- 권한은 PR-12의 `identity`, `storage`에 `contextMenus` 하나를 더했다. 페이지 스크립트(`scripting`, `activeTab`, 콘텐츠 스크립트)는 없다. CI가 `apps/extension/scripts/check-manifest.mjs`로 빌드한 manifest를 검사한다.
- 단축키는 `_execute_action`(팝업 열기)이고 제안 키는 Windows `Ctrl+Shift+Y`, 맥 `Command+Shift+Y`다. 다른 확장과 겹쳐 지정되지 않으면 팝업 위쪽에 툴바 아이콘과 `chrome://extensions/shortcuts`를 안내한다. 실제 두 OS에서 겹침 여부는 확인하지 않았다.
- 우클릭 메뉴는 설치·업데이트 때 `removeAll` 후 하나만 만든다. 리스너는 작업자가 깰 때마다 최상위에서 붙는다.
- 결과는 아이콘 배지(✓/!)와 툴팁, 다음 팝업 위쪽 알림으로 보인다. 실패한 같은 선택을 10분 안에 다시 보내면 같은 요청 ID를 쓴다.
- 주의: 계약대로 `info.selectionText`만 쓰므로, Chrome이 이 값에서 줄바꿈을 공백으로 바꾸는 경우가 있다. 여러 줄 코드의 줄바꿈까지 지켜야 하면 `activeTab`+`scripting`으로 클릭한 프레임의 선택만 읽는 방식을 따로 정해야 한다(권한이 늘어난다).
