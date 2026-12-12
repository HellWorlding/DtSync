# 다음 세션에 넘길 내용

**현재 상태 · PR-01 부분 착수 · 인증 구현과 검증 미완료**

**2026-12-12 · PR-01 코드 보강 (GitHub PR #1, 브랜치 `pr/01-web-session`)**

로그인 화면을 `apps/web/src/auth/SignIn.tsx`, 기기 이름을 `apps/web/src/auth/DeviceName.tsx`로 분리했다. `session.ts`의 `signOutHere`는 실시간 구독을 모두 끊은 뒤 이 기기 세션만 지운다. 기기 이름은 앞뒤 공백 제거·80자 제한이며 빈 이름은 저장소에서 지운다. `apps/web/vite.config.ts`는 `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY` 외의 `VITE_SUPABASE_*` 변수가 있으면 빌드를 멈춘다. 단위 테스트 `apps/web/src/auth/session.test.ts`(vitest 6건)와 GitHub Actions `web` 워크플로(빌드·단위·Playwright 모의 테스트)를 추가했다. 클라우드 세션에서는 빌드와 단위 테스트만 직접 통과시켰고 Playwright는 CI 결과로 확인한다. 관리자 생성 테스트 계정으로 실제 로그인, 공개 가입 차단, 실기기(맥·Windows·아이폰 Safari·시크릿 창) 확인은 남아 있다.

**2026-12-12 · PR-02 (GitHub PR #2, 브랜치 `pr/02-text-write`, PR-01 위에 쌓음)**

`supabase/tests/send_text.sql`, `inbox_reads.sql`을 pgTAP 형식(`plan`·`pass`·`finish`)으로 바꿨다. 실패 검사는 예외로 중단되어 계획 개수를 채우지 못하므로 `supabase test db`가 실패로 보고한다. 직접 UPDATE로 본문·revision을 바꾸는 시도의 거절도 추가했다. GitHub Actions `db` 워크플로가 로컬 Supabase DB에 마이그레이션 4개를 적용하고 두 파일을 실행해 통과했다(Files=2, Tests=4). 클라우드 세션의 임시 PostgreSQL 16(인증 스키마 흉내)에서 기존 사용자 revision 0 백필, 두 연결 동시 요청의 같은 id·revision 1, 같은 키 다른 본문의 REQUEST_CONFLICT를 확인했다. 128 KiB 경계를 1바이트 줄인 변형 마이그레이션에서는 테스트가 BODY_TOO_LARGE로 실패하는 것도 확인했다.

**2026-12-12 · PR-03 (GitHub PR #3, 브랜치 `pr/03-inbox-read-delete`, PR-02 위에 쌓음)**

send_text의 비인증 오류 코드를 `AUTH_REQUIRED`에서 다른 RPC와 같은 `UNAUTHENTICATED`로 맞췄다. `packages/shared/src/inbox/types.ts`가 목록·상세·전송 결과와 전체 오류 코드를 갖고 `text.ts`는 이를 가져다 쓴다. 파일 항목처럼 본문이 없는 상세는 복사하지 않는다. `inbox_reads.sql`에 삭제 후 같은 요청 키 재전송(되살아나지 않음, revision 불변), limit 0·101과 잘못된 커서 거절, 비인증 목록·상세·삭제 거절을 추가했다(plan 3).

**2026-12-12 · PR-04 (GitHub PR #4, 브랜치 `pr/04-text-roundtrip`, PR-03 위에 쌓음)**

**2026-12-12 · PR-05 (GitHub PR #5, 브랜치 `pr/05-file-contract`, PR-04 위에 쌓음)**

파일 예약·확정 계약을 추가했다. 마이그레이션 `20261212000500_file_items.sql`(파일 열과 텍스트·파일 배타 제약, 조회·삭제 RPC의 파일 처리), `20261212000600_file_upload.sql`(begin_file·finish_file), `20261212000700_storage_policies.sql`(비공개 `inbox-files` 버킷 20 MiB, pending 예약 경로 생성·ready 읽기 정책, 갱신·삭제 정책 없음). pgTAP `supabase/tests/file_access.sql` 6건은 가상 사용자 A/B로 잘못된 경로·다른 계정·다른 소유자·덮어쓰기·20 MiB 초과·크기 불일치·업로드 전 확정·중복 확정·삭제 직후 읽기를 검사한다. Storage 업로드는 SQL에서 storage.objects 행 삽입으로 흉내 냈으므로, 실제 Storage API로 A/B 업로드·다운로드를 직접 요청한 결과는 리뷰 증거로 남겨야 한다. 클라이언트 업로드·다운로드는 PR-06, 만료·삭제 객체 정리는 PR-08에서 한다.

**2026-12-12 · PR-06 (GitHub PR #6, 브랜치 `pr/06-file-transport`, PR-05 위에 쌓음)**

`packages/shared/src/inbox/files.ts`(예약·확정·인증 다운로드), `apps/web/src/files/upload.ts`(6 MiB까지 HTTP, 넘으면 TUS, 업로드를 시작한 재시도는 finish_file로 먼저 확인, 409는 이미 올라간 것으로 보고 확정, 계정별 전송 묶음을 닫으면 진행 중 요청과 콜백 폐기), `resumable.ts`(tus-js-client 4.3.1, 지문을 객체 키로 고정, 요청마다 새 토큰). 단위 테스트 `upload.test.ts` 9건. `storage.integration.test.ts`는 CI `storage-integration` 작업에서 `supabase start`로 띄운 로컬 Supabase의 실제 Storage API에 가상 사용자 A/B로 요청한다(작은 파일 HTTP, 20 MiB TUS 중단·재개, SHA-256 비교, 다른 계정·잘못된 경로·덮어쓰기·upsert·크기 불일치·상한 초과·삭제 후 읽기 거절). 화면 연결은 PR-07이다.

**2026-12-12 · PR-07 (GitHub PR #7, 브랜치 `pr/07-file-ui`, PR-06 위에 쌓음)**

인박스 화면에 파일 보내기와 내려받기를 붙였다. `apps/web/src/files/useFileInput.ts`(파일 하나만, 20 MiB 사전 검사, 붙여넣은 `image.png`는 시각 이름으로 바꿈, 이미지 미리보기), `FileComposer.tsx`(끌어 놓기·선택·진행률·다시 전송·취소), `useFileTransfer.ts`(전송 묶음을 화면 수명에 묶어 로그아웃·계정 전환 때 폐기, 내려받기는 get_item → 인증 다운로드 → 원래 이름으로 저장), `inbox/FileActions.tsx`, `InboxList.tsx`(파일 행 크기 표시). 붙여넣기는 파일이 있을 때만 가로채고 텍스트는 기존 입력으로 간다. 저장됨 알림은 finish_file의 ready 뒤에만 뜬다. `file-flow.test.tsx` 5건. 맥·Windows 양방향으로 스크린샷 붙여넣기와 한글·공백 이름 ZIP을 보내 받은 이름과 해시를 확인하는 일은 남아 있다.

**2026-12-12 · PR-08 (GitHub PR #8, 브랜치 `pr/08-file-cleanup`, PR-07 위에 쌓음)**

만료 업로드와 삭제 파일 정리를 추가했다. `20261212000800_cleanup.sql`은 정리 열(deleted_at, object_removed_at, 시도 횟수·다음 시각·오류)과 service_role 전용 함수 6개를 둔다: 24시간 지난 pending 만료(`for update skip locked`로 확정 중인 행은 건너뜀), 삭제 파일 배치 선점(10분 임대, 실패 시 간격을 늘려 최대 1일), 객체가 실제로 사라진 키만 완료 기록, 실패 기록, 행 없거나 정리 끝난 객체를 1시간 유예 뒤 고아로 대조(진행 위치 `private.cleanup_cursor`), 7일 지난 표식 중 정리 끝난 것만 삭제. `20261212000900_schedule_cleanup.sql`은 pg_cron으로 매시간 17분에 Edge Function `cleanup-storage`를 부른다. 주소와 호출 비밀은 Vault(`dtsync_project_url`, `dtsync_cleanup_secret`)에서 읽고 없으면 아무것도 하지 않는다. 함수는 Bearer 비밀을 상수 시간으로 비교하고 결과 수만 돌려준다.

검증: pgTAP `cleanup.sql` 6건(로컬 Postgres 16 흉내 환경 통과, 유예 무시·저장소 확인 생략 변이를 잡음), `cleanup_schedule.sql` 3건(CI에서만), `cleanup.test.ts` 4건, `race/cleanup_race.sh` 두 연결 경합 검사(로컬 통과, SKIP LOCKED 제거·finish_file 잠금 제거 변이를 잡음, CI storage-integration에서도 실행). 운영에서 켜려면 소유자가 Vault 비밀 두 개와 함수 비밀 `CLEANUP_SECRET`(같은 값)을 넣고 함수를 배포해야 한다. 배포와 비밀 설정은 하지 않았다.

**2026-12-12 · PR-09 (GitHub PR #9, 브랜치 `pr/09-live-inbox`, PR-08 위에 쌓음)**

열린 다른 기기 화면에 실시간 반영을 붙였다. `20261212001000_publish_versions.sql`은 `inbox_versions`만 `supabase_realtime`으로 내보낸다(본문 있는 items는 제외, 구독자는 자기 행 정책을 거침). `apps/web/src/inbox/live.ts`의 `startLiveInbox`는 구독이 성립하면 한 번 다시 읽고, revision 신호마다 다시 읽고, 연결을 잃으면 보이는 동안 15초마다 읽고, 포커스·온라인 복귀 때 읽는다. 화면이 사라지면 구독·타이머·리스너를 모두 정리한다. `useInbox.signal`은 이미 반영했거나 읽는 중인 revision 신호를 건너뛰고, 겹친 조회는 마지막에 시작한 응답만 반영하며 반영한 것보다 오래된 목록은 버린다. 테스트: `live-inbox.test.tsx` 7건(변이 5종을 모두 잡음), `live_publication.sql`, CI에서 실제 Realtime으로 같은 계정 두 클라이언트·다른 계정 차단을 확인하는 `realtime.integration.test.ts`. 실기기 맥·Windows 확인은 남아 있다.

**2026-12-12 · PR-10 (GitHub PR #10, 브랜치 `pr/10-inbox-search`, PR-09 위에 쌓음)**

검색과 더 보기를 붙였다. `InboxSearch.tsx`는 입력을 멈추고 250ms 뒤(한글 조합 중에는 조합이 끝난 뒤) 검색한다. `useInbox`는 검색어마다 첫 쪽부터 읽고 `next_cursor`로 다음 쪽을 붙인다. 붙이기 전에 첫 쪽을 다시 읽기 시작했으면(검색 변경·새 revision) 버리고, 응답 revision이 화면보다 새로우면 붙이지 않고 첫 쪽부터 다시 읽는다. 서버 검색은 PR-03·05의 `strpos` 그대로이며 `%`, `_`, 역슬래시를 문자 그대로 찾는다. 테스트: `search-flow.test.tsx` 6건, `supabase/tests/search.sql` 3건(LIKE로 바꾸는 변이를 잡음). 실제 브라우저에서 재연결과 검색 변경이 겹치는 경우는 확인하지 않았다.

**2026-12-12 · PR-11 (GitHub PR #11, 브랜치 `pr/11-personal-release`, PR-10 위에 쌓음)**

배포 설정과 자동 두 기기 검사를 추가했다. 저장소 루트 `vercel.json`은 main만 자동 배포하고 다른 브랜치·프리뷰는 끈다(`*`, `**`는 false, `main`은 true). CI `storage-integration`이 실제 로컬 Supabase에 Playwright 두 세션을 붙여 `apps/web/e2e/device-transfer.spec.ts`를 돈다. 배포 순서와 실기기 기록표는 `DOCS/RELEASE-CHECK.md`. 실제 배포, 호스팅 연결, 실기기 검수는 하지 않았다. 소유자가 할 일이다.

**2026-12-12 · PR-12 (GitHub PR #12, 브랜치 `pr/12-extension-popup`, PR-11 위에 쌓음)**

`apps/extension`에 WXT·MV3 Chrome 팝업을 추가했다. 권한은 `identity`, `storage` 두 개뿐이고 `host_permissions`·콘텐츠 스크립트는 없다(CI가 빌드한 manifest를 검사). 로그인: 팝업의 ‘웹에서 연결’은 확장 탭 `connect.html`을 연다(웹 창에 포커스가 가면 팝업이 닫히므로 흐름은 이 탭에서 끝낸다). 탭이 PKCE verifier·state를 만들고 `chrome.identity.launchWebAuthFlow`로 웹 `/extension/connect`를 연다. 웹에 로그인한 사용자가 확장 ID를 보고 ‘연결’을 누르면 `create_extension_link`가 2분짜리 일회성 코드를 만든다(해시만 저장, 계정당 미사용 5개). 확장은 코드·verifier를 Edge Function `extension-exchange`에 보내고, 함수는 service_role `redeem_extension_link`로 한 번만 소유자를 확인한 뒤 `generateLink`(메일 없음)의 토큰 해시를 준다. 확장은 `verifyOtp`로 웹과 별개인 새 세션을 만들고 `chrome.storage.local`에 둔다. 웹 세션 토큰은 넘어오지 않는다. 팝업은 열 때 세션을 복원(만료면 새로 고침, 실패면 지움)하고 최근 10개를 읽는다. 보내기는 웹과 같은 요청 ID 재사용 계약, 원문 복사는 `get_item`, 클립보드 거절 시 직접 복사용 원문을 보여 준다. 계정이 바뀌면 목록 컴포넌트를 새로 만든다. 테스트: 확장 9건(실제 supabase-js 클라이언트 + 가상 HTTP 서버로 재시작·만료·로그아웃·계정 교체·저장소 실패, 요청 ID, 복사 실패, 연결 state·거절), 웹 연결 화면 4건, 교환 함수 4건, `supabase/tests/extension_links.sql` 5건(중복 사용·verifier·리디렉션·만료·개수). 실제 Chrome 두 프로필 로드와 두 OS 검수, Edge Function 배포는 하지 않았다. 소유자가 할 일이다.

**2026-12-12 · PR-13 (GitHub PR #13, 브랜치 `pr/13-extension-actions`, PR-12 위에 쌓음)**

확장에 단축키와 우클릭 전송을 붙였다. `entrypoints/background.ts`가 설치·업데이트 때 메뉴를 지우고 하나만 만들고, 클릭 이벤트의 `selectionText`만 `src/selection.ts`로 보낸다. 빈 선택·128 KiB 초과는 요청하지 않고, 세션이 없거나 새로 고칠 수 없으면 ‘웹에서 연결’ 안내를 낸다. 결과는 배지·툴팁과 다음 팝업 알림. 팝업은 `_execute_action` 단축키가 비어 있으면 설정 위치를 안내한다. 권한은 `identity`, `storage`, `contextMenus`(CI 검사). 테스트: `tests/selection.test.ts` 8건(메뉴 중복, 원문 그대로, 빈 선택, 세션 만료, 재시도 ID, 다른 계정·오래된 실패, 배지·안내), 팝업 알림 1건. Chrome의 `selectionText`가 줄바꿈을 바꿀 수 있는 점은 PRD에 적었다. 실제 두 OS Chrome 검수는 하지 않았다.

`apps/web/src/inbox/Inbox.tsx`를 `useInbox.ts`(초안·요청 키·전송 중·재시도·새로고침·복사·삭제), `TextComposer.tsx`, `InboxList.tsx`, `TextActions.tsx`로 나눴다. 동작은 바꾸지 않았다. `text-flow.test.tsx`(vitest + jsdom + Testing Library 5건)가 실패 후 초안 유지와 같은 요청 키 재시도, 수정 후 새 요청, 전송 중 중복 제출 1회, 클립보드 거절 시 선택용 원문, 계정 변경 시 초안 삭제를 확인한다. 요청 키 재사용이나 중복 제출 방지를 일부러 지우면 해당 테스트가 실패하는 것도 확인했다. 맥 → Windows → 맥 실기기 왕복과 소요 시간 기록은 남아 있다.

PR-02~04도 병렬로 구현 초안을 작성했다. `supabase/migrations/20261211000100_inbox.sql`부터 `20261211000400_delete_item.sql`까지 텍스트 저장·조회·삭제와 권한을 정의한다. `packages/shared/src/inbox/`와 `apps/web/src/inbox/`에 API 클라이언트와 웹 화면을 작성했고 SQL 및 브라우저 테스트 초안을 추가했다. 실제 PR이나 커밋은 없다.

PR-02~04는 아직 완료가 아니다. 로컬 Supabase 빈 DB에 마이그레이션 4개를 적용하고 `supabase/tests/`의 두 SQL 파일을 `psql -v ON_ERROR_STOP=1`로 각각 실행해 통과했다. 가상 계정의 원문·크기 경계·재시도·검색·페이지 이동·계정 격리·삭제를 확인했다. 실제 인증과 두 기기 왕복은 미검증이다. `supabase test db`는 두 파일이 TAP 계획을 출력하지 않아 실패한다. TAP 형식으로 전환하거나 직접 psql 실행 방법을 명시해야 한다.

추가 검증: 독립 임시 PostgreSQL DB에 합성 `auth.users`와 기존 사용자를 만든 뒤 네 마이그레이션을 적용해 revision 0 백필을 확인했다. 두 연결의 동일 요청을 실제로 겹쳐 동일 응답, 항목 1건, revision 1을 확인했다. 임시 DB는 삭제했다. 이는 실제 Supabase 전체 인증 스키마에서 기존 사용자를 대상으로 한 마이그레이션 검증은 아니다.

작업 위치는 `~/DtSync`다. `main` 브랜치에 Git 저장소가 초기화되어 있다. PR-01에서 package.json, 웹 설정과 HTML, Supabase 설정, Playwright 테스트 초안을 만들었다. 로그인 화면과 세션 코드를 작성했으며 실제 계정 및 실기기 검증은 진행하지 못했다.

PR-01은 이메일 주소와 비밀번호로 로그인하는 React 화면, 세션 구독, 사용자별 기기 이름, 로컬 로그아웃을 작성했다. 이메일 주소를 아이디로 사용하는 것은 현재 구현 선택이다. 별도 사용자명 지원은 미결정이다. 이메일 링크 테스트 초안을 비밀번호 로그인과 계정 전환 테스트로 변경했다.

지정 의존성 설치와 빌드에 성공했고, macOS의 Playwright 모의 테스트 3개가 통과했다. Vite를 6.4.6으로 업데이트한 뒤 npm audit은 취약점 0건이다. 테스트는 인증과 API를 모의하므로 실제 Supabase 인증, 가입 차단과 실기기 검증을 대신하지 않는다. 기존 프로젝트의 로컬 Supabase와 포트가 겹쳐 이 프로젝트는 56320~56327 대역으로 변경했다.

후속 PR-01/04 수정: `apps/web/src/auth/session.ts`는 기기 이름 저장소를 읽지 못해도 빈 이름으로 시작한다. `apps/web/src/inbox/Inbox.tsx`는 목록 조회 오류와 전송 오류를 분리해 늦은 조회 응답이 전송 실패 안내를 지우지 않게 했다. 관련 회귀 테스트를 추가하여 macOS Playwright 모의 테스트 5개와 빌드가 통과했다. 실인증·실기기 결과는 아니다.

첫 커밋 `7efcf88`은 공개 저장소 `HellWorlding/DtSync`의 main에 푸시했다. `.claude/settings.json`에 Claude Code의 민감 파일 읽기 거부와 샌드박스 설정을 추가했으나 실제 Claude 세션에서 차단 검증은 아직 하지 않았다. `.codex/config.toml`에 민감 파일 접근을 거부하는 `dtsync-safe` 프로필을 추가했다. macOS에서 `codex sandbox -P dtsync-safe`로 가짜 중첩 `.env`는 읽기 실패, 일반 파일은 읽기 성공을 확인했다. 현재 실행 중인 Codex 세션은 기존 workspace-write 설정으로 시작되어 이 프로필이 적용되지 않는다. 새 세션에서 프로필이 활성화됐는지 검증해야 한다. 상위 설정의 `sandbox_mode`나 앱 설정이 구형 샌드박스를 지정하면 프로필이 무시될 수 있다. 승인된 샌드박스 밖 실행이나 다른 앱에는 이 차단이 적용되지 않는다. `.gitignore`는 Git 추적 방지일 뿐 읽기 차단이 아니다.

Vercel 등 배포 시 main 외 브랜치 자동 배포 및 프리뷰 배포는 비활성화한다. 아직 배포 연결은 없다.

## 우선순위

- 추가 요구사항으로 Chrome의 창·탭 자동 저장과 복원, 터미널 작업 환경 복구를 기록했다. [작업 환경 저장과 복구](PRD/WORKSPACE-RECOVERY.md)
- 서비스 이름 후보로 DTSync를 검토 중이다. 사용자는 macOS에서 주로 iTerm2를 사용한다. 도메인 등록 여부와 이름 사용 가능성은 확정 전 재확인한다.

- 맥북·Windows·아이폰 Safari의 양방향 공유가 최우선이다. 프린트방 시크릿 창에서도 같은 계정과 비밀번호로 접속한다. 보낸 항목은 같은 계정의 기기에서 다시 꺼낼 수 있다. 단일 항목 익명 링크는 후속 후보이다.
- 첫 제품은 개인 웹 인박스다. 다음 후보는 웹 탭을 찾는 수고를 줄이는 Chrome 확장이다. 경량 AI 설명·지정 시각 알람·CLI 예약 실행의 계약과 작업은 별도로 정리했다.
- 설계는 Astra, 구현 담당은 후속 작업별로 정한다. Fable 사용이나 특정 모델 비율을 전제하지 않는다.

## 검토할 설계 가정

| 제안 | 바뀌면 영향을 받는 부분 |
|---|---|
| 서비스가 원문을 저장할 수 있는 관리형 백엔드 | 종단간 암호화가 필수면 기기 키 관리·검색·AI 처리 위치를 다시 정한다 |
| 같은 계정 공용 인박스, 수신 기기 선택 생략 | 기기별 비공개 수신함을 원하면 대상과 열람 권한을 모델에 추가한다 |
| 항목은 삭제 전까지 보관, 텍스트 128 KiB·파일 20 MiB로 시작 | 대용량 파일이 잦으면 전송 재개·비용과 계정별 쿼터를 조기에 실측한다 |
| 네트워크가 끊기면 열린 탭에서 재시도 | 창을 닫은 뒤에도 발송 대기가 필요하면 기기별 오프라인 보관함을 앞당긴다 |

**2026-12-12 · PR-14 (GitHub PR #14, 브랜치 `pr/14-summary-request`, PR-13 위에 쌓음)**

설명 요청 계약을 추가했다. 마이그레이션 `20261212001200_summary_jobs.sql`(작업 표, `request_summary`·`get_summary`, 항목 삭제 시 작업 삭제 트리거), `packages/shared/src/inbox/summary.ts`(요청·조회·오류 문구), `apps/web/src/inbox/SummaryAction.tsx`(원문 전송 확인 → 요청 → 대기 중 3초 폴링 → 결과·실패·다시 요청). `InboxList`는 `summary` API가 있을 때만 텍스트 행에 붙이고, `Inbox`는 `VITE_SUMMARY_ENABLED=true`일 때만 만든다. 처리기가 없으므로 운영에서는 켜지 않는다. 다음은 PR-15 처리기(외부 모델 호출, 실패·재시도 기록)다.

**2026-12-12 · PR-15 (GitHub PR #15, 브랜치 `pr/15-summary-worker`, PR-14 위에 쌓음)**

설명 처리기를 추가했다. 마이그레이션 `20261212001300_summary_worker.sql`(임대·호출 기록·예산 설정, 서버 전용 `claim_summary_jobs`·`complete_summary_job`·`fail_summary_job`, 매분 pg_cron 호출), Edge Function `process-summary`(비밀 검사, 선점, 모델 호출, 출력 검증, 완료·실패 기록). 모델 ID는 함수 비밀 `SUMMARY_MODEL`로 정하고 코드에는 없다. 화면은 실패 코드를 문구로 보인다. 운영에서 켜려면 함수 비밀·Vault 값·배포·`VITE_SUMMARY_ENABLED`가 필요하다(PRD-15 구현 메모). 다음은 PR-16 에이전트 연결이다.

**2026-12-12 · PR-16 (GitHub PR #16, 브랜치 `pr/16-agent-pairing`, PR-15 위에 쌓음)**

맥 실행기 등록을 추가했다. 마이그레이션 `20261212001400_agent_devices.sql`(등록 코드·기기·프로젝트 별칭, 기기 비밀 인증), 새 워크스페이스 `apps/agent`(`dtsync-agent pair/status/project add|list|remove/unpair`, 키체인 보관), 웹 `automation/Devices.tsx`(코드 만들기·기기 목록·해지, `VITE_AUTOMATION_ENABLED`일 때만). CI(web.yml)에 실행기 테스트·빌드를 넣었다. 실제 맥 확인은 HK가 한다. 다음은 PR-17 작업 예약과 실행권이다.

**2026-12-12 · PR-17 (GitHub PR #17, 브랜치 `pr/17-queue-state`, PR-16 위에 쌓음)**

작업 예약과 단일 실행권을 추가했다. 마이그레이션 `20261212001500_agent_jobs.sql`(작업·시도 표, 사용자 예약·취소·재개·목록, 실행기 claim·시작·갱신·완료, 매분 정리), 상태 표시값 `packages/shared/src/automation/jobStatus.ts`, 경합 스크립트 `supabase/tests/race/job_claim_race.sh`(CI storage-integration 단계에서 실행). 운영 DB 적용은 HK가 한다. 다음은 PR-18 맥 실행기에서 한 건 실행이다.

**2026-12-12 · PR-18 (GitHub PR #18, 브랜치 `pr/18-mac-cli-runner`, PR-17 위에 쌓음)**

맥 실행기가 예약 작업 한 건을 실행한다. `apps/agent/src/{runner,lease}.ts`, `providers/claude.ts`, 명령 `dtsync-agent run`. Claude Code CLI를 읽기 전용 도구만으로 부르고 프롬프트는 표준입력으로 넘긴다. 임대 갱신·취소·절전·재부팅·보고 실패를 가짜 CLI와 가상 시계로 검증했다. 실제 맥에서 공식 CLI로 샘플 한 건 실행은 HK가 한다. 다음은 PR-19 작업 목록 화면이다.

**2026-12-12 · PR-19 (GitHub PR #19, 브랜치 `pr/19-queue-ui`, PR-18 위에 쌓음)**

웹에서 맥 작업을 예약·확인·취소·재개한다. `apps/web/src/automation/{Jobs,JobForm,JobList}.tsx`, `packages/shared/src/automation/jobs.ts`, 실행 기록 RPC 마이그레이션 `20261212001600_agent_job_history.sql`. 실제 웹→맥→완료 한 건의 이력은 HK가 확인한다. 다음은 PR-20 리마인더 모델이다.

**2026-12-12 · PR-20 (GitHub PR #20, 브랜치 `pr/20-reminder-model`, PR-19 위에 쌓음)**

지정한 Chrome 설치 한 곳에 울리는 알람의 서버 모델과 일정 계산을 추가했다. 마이그레이션 `20261212001700_reminders.sql`(설치 등록·알람·발생 건·완료/연기), `packages/shared/src/reminders/schedule.ts`, 경합 스크립트 `supabase/tests/race/reminder_act_race.sh`. 운영 DB 적용은 HK가 한다. 다음은 PR-21 알람 편집 화면이다.

**2026-12-12 · PR-21 (GitHub PR #21, 브랜치 `pr/21-reminder-editor`, PR-20 위에 쌓음)**

웹에서 알람을 만들고 고치고 지우며, 확장 팝업에서 그 Chrome을 알람 받는 곳으로 등록한다. 마이그레이션 `20261212001800_reminder_editor.sql`(`update_reminder`, `rename_reminder_target`, delivery 열), `packages/shared/src/reminders/api.ts`, 웹 `apps/web/src/reminders/`, 확장 `apps/extension/src/reminders/register.ts`. 웹·확장 모두 `VITE_REMINDERS_ENABLED=true`일 때만 보인다. 마지막으로 성공한 검증: pgTAP `reminder_editor.sql` 7/7·`reminders.sql` 7/7, 웹 vitest, 확장 vitest 31건. 운영 DB 적용과 플래그는 HK가 한다. 다음은 PR-22 알람 띄우기(확장이 일찍 울려 `NOT_DUE`를 받으면 그 시각에 다시 보냄)다.

**2026-12-12 · PR-22 (GitHub PR #22, 브랜치 `pr/22-reminder-notify`, PR-21 위에 쌓음)**

확장이 지정 설치에 알람을 띄운다(OS 알림 또는 작은 창, 완료·10분 연기, 절전·종료 뒤 놓친 알람). `apps/extension/src/reminders/delivery.ts`, `ActiveReminders.tsx`, `entrypoints/reminder/`, `background.ts`, 권한 alarms·notifications. 서버 변경은 없다. 마지막으로 성공한 검증: 확장 vitest 46건(알람 표시 15건), tsc, `wxt build`, `check-manifest.mjs`. 실제 두 OS 확인과 플래그는 HK가 한다. 다음은 PR-23 사용량 제한이다. 재현: `npm run test --workspace @dtsync/extension`.

**2026-12-12 · PR-23 (GitHub PR #23, 브랜치 `pr/23-usage-limits`, PR-22 위에 쌓음)**

계정별 저장 공간·하루 받기 한도와 사용량 화면을 추가했다. 마이그레이션 `20261212001900_usage.sql`(저장 한도 트리거, `cancel_file`, `authorize_download`와 받기 허가 기반 Storage 읽기 정책, `get_usage`), `packages/shared/src/inbox/usage.ts`, 웹 `apps/web/src/account/Usage.tsx`, 파일 받기 전 허가(`files.ts`)와 보내지 못한 예약 반납(`useFileTransfer.ts`). 기존 `file_access.sql`은 소유자도 허가 뒤에만 읽도록 고쳤다. 마지막으로 성공한 검증: pgTAP `usage.sql` 7/7·`file_access.sql` 6/6, `storage_quota_race.sh` 통과, 웹 vitest 128건, 확장 vitest 46건, 웹 빌드. 재현: 로컬 DB에 마이그레이션을 적용하고 `DTSYNC_RACE_DB_URL=<로컬 DB> bash supabase/tests/race/storage_quota_race.sh`, `npm run test --workspace @dtsync/web`. 운영 DB 적용과 한도 값 결정은 HK가 한다. 남은 위험은 서명 주소로 계량을 건너뛰는 경로(PRD-23 구현 메모). 다음은 PR-24 계정 삭제다.

**2026-12-12 · PR-24 (GitHub PR #24, 브랜치 `pr/24-account-erasure`, PR-23 위에 쌓음)**

계정 삭제를 추가했다. 마이그레이션 `20261212002000_erasure.sql`(`erase_my_account`, 원본 키 대기열, service_role 정리 함수 4개), `supabase/functions/cleanup-storage/cleanup.ts`(탈퇴 계정 원본 정리 단계), `packages/shared/src/inbox/account.ts`, 웹 `apps/web/src/account/DeleteAccount.tsx`·`Farewell.tsx`·`erasurePolicy.ts`, `auth/session.ts`의 `forgetAccountHere`. 별도 erase-account 함수 대신 기존 정리 작업을 쓴 이유는 PRD-24 구현 메모에 있다. 마지막으로 성공한 검증: 로컬 pgTAP `erasure.sql` 6/6, 웹 vitest(정리 작업 5건 포함), 웹·확장·에이전트 tsc. 실제 Auth·Storage 대조는 CI `storage-integration`의 `erasure.integration.test.ts`가 한다. 재현: 로컬 DB에 마이그레이션을 적용하고 `supabase test db`, `npm run test --workspace @dtsync/web`. 운영 DB 적용, 백업 보관 기간 값(`BACKUP_RETENTION_DAYS`) 확인은 HK가 한다. 다음은 PR-25 공개 준비다.

**2026-12-12 · PR-25 (GitHub PR #25, 브랜치 `pr/25-public-readiness`, PR-24 위에 쌓음)**

공개 전 검사와 복구 절차를 추가했다. 마이그레이션 `20261212002100_erasure_ledger.sql`(탈퇴 장부, `export_erasure_ledger`, `replay_erasures`), pgTAP `supabase/tests/erasure_replay.sql`, Playwright `apps/web/e2e/public-account.spec.ts`(격리·저장 한도·화면 탈퇴·장부), 통합 테스트 `apps/web/src/account/restore.integration.test.ts`(DB 행과 파일을 백업 시점으로 되돌린 뒤 장부 적용), 절차 문서 `ops/restore-check.md`. 마지막으로 성공한 검증: 로컬 pgTAP `erasure_replay.sql` 4/4·`erasure.sql` 6/6, 웹 vitest, 웹 tsc. 실제 Auth·Storage·Realtime 대조는 CI `storage-integration`이 한다(`[e2e-evidence]`, `[restore-evidence]` 줄). 재현: 로컬 DB에 마이그레이션을 적용하고 `supabase test db`, 로컬 Supabase를 띄운 뒤 `DB_URL`과 `DTSYNC_IT_*`를 넣고 `npm run test:integration -w apps/web`, `npx playwright test -c playwright.e2e.config.ts`(apps/web). 비용 실측, 스테이징 복구 시간, 허용 데이터 손실 범위, 가입 공개와 공개 여부는 HK가 `ops/restore-check.md` 6~7절에 채운다. 운영 DB 적용도 HK가 한다.

## 재개 지점

다음 구현 세션은 [PR-01 웹 세션](PRD/PR-01-web-session.md)의 기존 파일을 확인하고 비밀번호 인증을 완성한다. 첫 시연은 PR-04의 양방향 텍스트 왕복이고 개인 웹 MVP 검수는 PR-11이다. 첫 검수 데이터는 한글·들여쓰기·빈 줄을 포함한 가상 코드다. 같은 계정으로 로그인한 맥과 Windows에서 양방향 원문 복사가 성공하면 결과와 소요 시간을 기록한다. [PR별 기획서](PRD/README.md)

다음 인수인계에는 완료한 작업 번호, 변경 파일, 검증한 OS·브라우저와 결과, 막힌 지점, 다음 작업을 기록한다.
