# PR-12 · Chrome 팝업에서 보내고 복사

| 상위 작업 | 선행 PR | 예상 변경량 | 상태 |
|---|---|---:|---|
| E1 | [PR-11](PR-11-personal-release.md) | 약 430줄 | 초안 PR 열림 · 구현 예정 |

## 사용자에게 생기는 변화

브라우저 탭을 찾지 않고 툴바 아이콘으로 입력과 최근 항목을 연다.

## 변경할 코드

| 예정 경로 | 담당 동작 | 예상 줄 |
|---|---|---:|
| `apps/extension/{package.json,wxt.config.ts,entrypoints/popup/index.html}` | WXT·MV3 진입점과 서비스 호스트 권한 | 65 |
| `apps/extension/src/auth.ts` | 확장 세션 연결·만료·로그아웃 | 115 |
| `apps/extension/entrypoints/popup/App.tsx` | 입력·최근 목록·원문 복사, 공통 RPC 호출 | 150 |
| `apps/extension/tests/popup.test.ts` | 재시작, 복사 실패, 계정 격리 | 100 |

## 구현 계약

팝업은 열릴 때 저장된 확장 세션을 복원하고 최신 목록을 읽는다. 로그인은 확장에 등록한 리디렉션과 일회성 인증 교환을 사용한다. 웹과 같은 요청 ID·본문 계약을 쓴다.

## 완료 조건

- [ ] 팝업에서 보낸 내용이 다른 PC 웹에 뜨고, 팝업을 닫았다 열면 반대편에서 보낸 항목이 보인다.
- [ ] 세션 만료·로그아웃 후 이전 목록이 남지 않고 필요한 권한만 선언한 빌드를 두 OS Chrome에서 로드할 수 있다.

**리뷰에 남길 증거** · 확장 로컬 빌드와 별도 프로필 두 개의 동작 기록.

[전체 PR 기획서](README.md) · [후속 기능 설계](../ROADMAP.md)
