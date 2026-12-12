# PR-12 · Chrome 팝업에서 보내고 복사

| 상위 작업 | 선행 PR | 예상 변경량 | 상태 |
|---|---|---:|---|
| E1 | [PR-11](PR-11-personal-release.md) | 약 430줄 | 코드·테스트 완료 · 실제 Chrome 검수 대기 |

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

## 구현 메모 (2026-12-12)

- 권한은 `identity`, `storage`만 쓴다. 서비스 호출은 CORS가 열린 HTTPS라 호스트 권한이 필요 없어 계획의 ‘서비스 호스트 권한’은 넣지 않았다.
- 로그인: 웹 확인 화면(`apps/web/src/auth/ExtensionConnect.tsx`) → 일회성 코드(`20261212001100_extension_links.sql`) → 교환 함수(`supabase/functions/extension-exchange`) → 확장 전용 새 세션.
- 빌드: `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`, `VITE_DTSYNC_WEB_URL`을 셸 환경 변수로 주고 `npm run build -w @dtsync/extension`. 결과는 `apps/extension/.output/chrome-mv3`(Chrome ‘압축해제된 확장 프로그램 로드’).
- 소유자 할 일: `supabase functions deploy extension-exchange`, 웹 배포 주소를 빌드 변수로 넣어 두 PC의 별도 Chrome 프로필에서 로드·연결·왕복 확인.
