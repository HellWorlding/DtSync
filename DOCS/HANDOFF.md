# 다음 세션에 넘길 내용

**현재 상태 · PR-01~10 구현 초안 · 실제 인증·Storage·Realtime·실기기 검증 미완료**

## 2026-12-24 사용자 결정

- **종단간 암호화가 필요하다.** 아래 ‘검토할 설계 가정’의 첫 행(서비스가 원문을 저장)은 더 이상 유효하지 않다. 같은 날 구현했다(아래 ‘종단간 암호화 구현’ 절). 키 출처는 사용자 답을 받기 전에 권장안인 **로그인 비밀번호와 분리한 암호화 문구**로 진행했으므로 사용자 확인이 필요하다.
- **같은 계정의 공용 인박스로 한다.** 기기별 수신함이나 수신 기기 선택은 만들지 않는다. 현재 구현과 같다.
- 우선 용도는 두 가지다. 개발 중 다른 PC로 원문·파일·이미지를 보내는 것, 프린트방 같은 공용 PC에서 PDF 등을 안전하게 열어 인쇄하는 것.

## 재개 지점 (2026-12-30 기준, 운영 배포 진행 중)

운영 환경이 떠 있다. 웹은 Vercel 프로젝트 `dt-sync`(`https://dt-sync.vercel.app`), 백엔드는 Supabase 호스팅 프로젝트(ref `xsfomyuiifjzlgccebxz`, 서울, 무료 요금제)다. 배포는 사용자가 `vercel deploy --prod`로 직접 한다. Git 연결은 하지 않았다.

- 끝난 것: 마이그레이션 001~019 적용, 가입 차단 확인, 사용자 1명 생성, Vercel 환경 변수 2개(공개 값), 배포 2회. 사용자가 운영에서 로그인·암호화 문구 설정·텍스트 전송을 직접 확인했다. 밖에서 보안 헤더·CSP·번들에 비밀 키 없음도 확인했다.
- 이번에 추가한 것(미커밋): 텍스트의 선택 제목 칸, 인박스 텍스트를 문서로 여는 `문서로 편집`(`apps/web/src/docs/fromText.ts`). `npm run check` 31개 통과, 브라우저 테스트는 다시 돌리지 않았다.
- 다음 단계: (1) 도메인은 프로젝트 `dt-sync`에 연결했다(DNS 미설정) (2) 가비아 DNS에 A `@` → `216.198.79.1`, CNAME `www` → `cc52f3e4bbd97a50.vercel-dns-017.com.` (3) Supabase Site URL을 `https://dtsync.site`로 (4) 새 주소에서 로그인·문서 실시간 확인.
- 초대제 가입: 마이그레이션 `020_invites`, `supabase/tests/invites.sql`, `packages/shared/src/inbox/invites.ts`, `apps/web/src/auth/Invites.tsx`, 가입 화면, `apps/web/e2e/invite.spec.ts`. `Backend`에 `signUp`이 추가됐다. 사용자가 `npm run verify`를 돌려 SQL 테스트와 e2e 9개 중 8개가 통과했고, 실패한 1개(짧은 비밀번호 안내)를 고친 뒤 `npm run test:e2e -- invite` 2개가 통과했다. 고친 뒤 전체를 다시 돌리지는 않았다. 운영에는 2026-12-30에 적용했다: `020` 적용, 관리자 1명 지정, Before User Created 훅 연결, 가입 허용 켬, 확인 메일 끔. 밖에서 코드 없는 가입과 가짜 코드 가입이 `INVITE_INVALID`(403)로 거절되는 것을 확인했다. 웹앱 재배포와 운영에서의 실제 초대 가입은 아직이다.
- 운영 대시보드의 인증 설정은 프로젝트 소유 계정으로만 바꿀 수 있다(Developer 역할은 화면이 잠긴다).
- 로컬 스택 주의: `supabase link`가 `supabase/.temp/rest-version`에 `v17.2`를 적어 로컬 시작이 이미지 없음으로 실패했다. 파일을 `rest-version.linked`로 옮겨 해결했다. 다시 link하면 재발할 수 있다. CLI는 3.6.0(최신 3.8.0).
- 문서 공유(미커밋, 운영 미적용, 로컬 DB·브라우저 미검증): 마이그레이션 `021_doc_sharing`, `supabase/tests/doc_sharing.sql`, `packages/shared/src/inbox/sharing.ts`, `docs.ts`의 주인 ID 분리, `apps/web/src/docs/{SharePanel.tsx,shareKeys.ts}`, `DocsPanel`·`DocEditor` 수정, 메모리 백엔드와 계약 검사, `apps/web/e2e/doc-sharing.spec.ts`. 통과한 것은 `tsc`, `npm run check` 33개, 빌드뿐이다. SQL 테스트와 e2e는 한 번도 돌리지 않았으므로 `npm run verify`에서 고칠 곳이 나올 수 있다. 특히 `021`이 `realtime.messages`의 쓰기 정책을 `alter policy`로 바꾸는 부분과, 공유받은 계정이 Realtime으로 `doc_versions` 변경을 받는지는 실제 스택에서만 확인된다. 계약은 `DOCS/CONTRACTS.md`의 "문서 공유".
- CI: GitHub Actions 실행 환경을 `ubuntu-24.04`로 고정했다. `ubuntu-latest`(26.04)를 Playwright 1.57.0이 지원하지 않아서다. 사용자 결정(2026-12-31): 지금은 고정하고, Playwright 업그레이드와 `ubuntu-latest` 복귀는 나중에 mcquiz와 함께 한다.
- 함께 보고 있는 기기와 커서 표시(브랜치 `presence`, 미푸시·미배포): `apps/web/src/docs/presence.ts`(순수 로직), `DocEditor.tsx`, `docs.css`, `apps/web/tests/presence.check.mjs`, `apps/web/e2e/shared-doc.spec.ts`의 테스트 하나. DB 변경 없음. `tsc`, `npm run check`, 빌드만 통과했고 브라우저 테스트는 돌리지 못했다. 커서 위치가 실제 화면에서 글자와 맞는지, 한글 입력 중·확대·펜 사용 중에 어긋나지 않는지는 실기기 확인이 필요하다.
- 운영에서 확인 못 한 것: 문서 실시간 중계(마이그레이션 016 정책), 정리 작업(Edge Function 배포와 일정), 실제 기기(iPad·Windows·프린트방).
- 그 뒤 기능: 다른 계정과 문서 공유, 비밀번호 하나로 로그인.

## 재개 지점 (2026-12-25 저녁 기준)

**배포 대상이 정해졌다: Supabase 호스팅, 사용자가 새로 만든 두 번째 계정의 무료 프로젝트.** NHN 직접 운영, RDS, Cloudflare, 직접 만든 서버(Kotlin·TypeScript), 집 서버를 차례로 검토했으나 "지금 써먹고, 빠르고, 안정적"이라는 기준과 크레딧 20만 원(NHN에서 Supabase 묶음 전체는 두 달 반)에 맞지 않아 접었다. `DOCS/NHN.md`와 `deploy/nhn/`은 참고용으로 남긴다.

사용자는 새 Supabase 계정을 만들었다. **다음 할 일은 사용자가 그 계정에서 프로젝트를 만드는 것**이다(이름 `dtsync`, 지역 Seoul, DB 비밀번호는 생성해 보관). 그 뒤 순서:

1. 사용자가 프로젝트 ref를 알려 준다.
2. 새 조직의 Team에서 기존 아이디를 Developer로 초대한다(무료 2개 제한은 소유자·관리자만 센다고 문서에 있다). CLI와 대시보드를 기존 아이디 그대로 쓰기 위해서다. Developer 권한으로 마이그레이션 적용이 되는지는 미확인이며, 안 되면 `supabase db push --remote="<접속 주소>"`를 쓴다.
3. `supabase link --project-ref <ref>` 뒤 `supabase db push --remote --dry-run`으로 19개가 나오는지 보고 적용한다. CLI v3는 `--remote` 없이는 로컬에만 적용한다.
4. 대시보드 Authentication 설정, 계정 생성, Vercel 배포는 [배포 절차](DEPLOY.md)를 따른다.

대화형 입력이 필요한 명령(`supabase login`, 비밀번호를 묻는 `link`)은 Claude Code의 `!` 실행에서 막히므로 사용자가 별도 터미널에서 실행한다. 새 계정은 에이전트의 MCP 연결에 없다. 약관상 계정을 하나 더 쓰는 것이 허용되는지는 확인하지 못했고 사용자가 판단하기로 했다.

배포 뒤에 할 기능 변경으로 사용자가 정한 것(아직 구현하지 않음):

- **로그인 하나로 통합**: 암호화 문구 화면을 없앤다. 기기에서 비밀번호로 로그인용 값과 열쇠를 따로 유도하고 로그인용 값만 서버에 보낸다. 서버는 내용을 모른다는 성질은 유지한다. 비밀번호를 잊으면 로그인된 기기나 복구 코드로만 내용을 살린다(사용자가 명시적으로 "네"라고 하지는 않았으나 "공유된 인원 외에는 모르게"를 요구했다. 구현 전에 한 번 더 확인한다).
- **초대제 가입**: 코드는 추측할 수 없게 길고 무작위로, 기본 1회용, 또는 관리자가 정한 조건(횟수·기한·허용 이메일)으로만 쓴다.
- **자원 단위 공유**: 특정 사용자와 특정 항목·문서만. 자원별 키를 상대의 공개키로 감싸는 방식. 수락제, 차단, 신고·정지.
- **나중**: OTP, 요금제별 한도(자리만), 이메일이나 텔레그램으로 계정 되찾기, 로그인 속도 제한과 기기 수 제한.

열쇠 구조가 바뀌므로 로그인 통합 전에 올린 시험용 항목은 그때 비운다.

브랜치: `main`은 `66672b4`, `post-mvp`는 그 위에 자동 삭제·문구 변경·보기 전용/확대·검토 수정·아이콘·인프라 경계·배포 문서가 있고 전부 `npm run verify`를 통과했다. `post-mvp`를 `main`에 머지할지는 사용자에게 물었으나 답을 받지 못했다. 푸시한 것은 없다.

## 2026-12-25 NHN Cloud 직접 운영 준비 (Claude Code, 브랜치 `post-mvp`)

사용자 결정: Supabase 호스팅의 무료 프로젝트 자리가 없어(무료 2개 사용 중), Supabase를 NHN Cloud 가상 서버 한 대에서 직접 운영한다. 사용자는 12개월 무료 크레딧이 있다고 했다.

`DOCS/NHN.md`(15단계 절차, 되돌리기, 미확인 18건, 공개 전 점검표)와 `deploy/nhn/`(`harden.sh`, `backup.sh`, 참고용 `Caddyfile.example`)을 추가했다. **어느 것도 실행된 적이 없다.** 스크립트는 문법 검사만 했다. 시작 사양은 `m2.c2m4`에 스왑 4 GiB·루트 SSD 80 GB 이상을 권했고, 웹앱은 준비가 끝난 Vercel에서 내보내는 쪽을 권했다. 인스턴스 타입의 규격·가격과 크레딧의 조건은 공식 자료로 확인하지 못했으므로 사용자가 콘솔과 요금 계산기에서 확인해야 한다. 도메인이 아직 정해지지 않았고, 도메인 없이는 HTTPS와 그 위의 암호화 기능이 동작하지 않는다. `npm run verify`는 로컬 스택 전용이라 이 서버를 검증하지 못하며, 서버 검증은 문서 10단계의 수동 점검표다.

## 2026-12-24 인프라 경계 (Claude Code, 브랜치 `post-mvp`)

사용자 요청: 인프라를 갈아치울 수 있게 한다. 화면과 공용 모듈은 이제 `packages/shared/src/inbox/backend.ts`의 `Backend` 인터페이스만 안다. Supabase를 아는 파일은 어댑터 `apps/web/src/backend/{supabase.ts,supabaseResumable.ts}`와 그것을 고르는 `apps/web/src/auth/session.ts`뿐이고, `apps/web/tests/boundary.check.mjs`가 이를 강제한다. 안내서는 [인프라 교체](BACKEND.md), [Supabase 직접 운영](SELF_HOSTING.md).

두 번째 구현으로 `apps/web/src/backend/memory.ts`(메모리 서버)를 두었고, `apps/web/tests/backend-contract.check.mjs`가 실제 클라이언트 모듈과 실제 암호화로 전체 흐름을 그 위에서 돌린다. 메모리 구현이 재현하지 않는 것(정리 대기열, 토큰 만료 시점, 채널 권한의 확인 시점 등)은 에이전트 보고에 있고 BACKEND.md의 누수 목록과 함께 본다. 서버 로직 자체는 여전히 Postgres 함수(마이그레이션 19개)에 있으므로, Postgres가 아닌 곳으로 가려면 그 로직을 다시 구현해야 한다.

검증: 타입 검사, 빌드, `npm run check`(경계·어댑터·계약 포함). 독립 에이전트가 변경 전후를 대조해 동작 차이를 찾지 못했다. 이후 사용자가 macOS에서 `npm run verify`를 실행해 전부 통과했다(Node 검사 30줄, 마이그레이션 001~019, SQL 9개, 동시성 2개, 브라우저 20개, 실제 로컬 스택 종단 7개). 로그인·변경 신호·문서 중계·파일 올리기가 모두 새 어댑터를 거친 상태에서의 결과다.

남은 누수(고치지 않음): 업로드·다운로드 실패의 이름이 계약에 없어 어댑터의 `UPLOAD_HTTP_<상태>`를 화면이 그대로 해석한다. `watch(table, column, value)`와 RPC 인자 이름(`p_…`)은 Postgres 모양이다. 환경 변수 이름과 CSP의 통신 대상이 `VITE_SUPABASE_URL` 하나에 묶여 있다. 실시간 중계 간격 70ms는 공급자의 메시지 한도와 무관하게 고정이다. 정리 워커는 인터페이스 밖이다.

**배포 명령 정정**: CLI v3의 `supabase db push`는 기본 대상이 로컬이다. 클라우드 프로젝트에는 `--remote`가 필요하다. `DOCS/DEPLOY.md`를 고쳤다.

직접 운영 절차는 실행한 적이 없다. 확인하지 못한 일곱 가지는 SELF_HOSTING.md 끝에 있다.

## 2026-12-24 병렬 작업과 독립 보안 검토 (Claude Code, 브랜치 `post-mvp`)

`main`은 `66672b4`(검증 통과 상태)로 올렸다. 이후 작업은 `post-mvp`에 커밋했다. 사용자가 macOS에서 `npm run verify`를 실행해 전부 통과했다: 마이그레이션 001~019, SQL 테스트 9개, 동시성 스크립트 2개, 브라우저 20개(1개 선택 실행), 실제 로컬 스택 종단 7개(자동 삭제, 문구 변경, 보기 전용·확대 포함), Node 검사 15종. 문서에서 한 글자가 상대 화면에 보이기까지 114 ms(로컬).

- **자동 삭제되는 항목** · `supabase/migrations/20261211001700_expiring_items.sql`, `supabase/tests/expiring_items.sql`, 정리 워커의 `expire_items` 호출, `packages/shared/src/inbox/{types,text,files}.ts`, `apps/web/src/files/{upload.ts,FileComposer.tsx}`, `apps/web/src/inbox/{Inbox.tsx,inbox.css}`(‘자동 삭제’ 선택과 삭제 예정 시각). 스케줄이 꺼져 있으면 만료 항목은 숨겨질 뿐 지워지지 않는다. 15분 주기는 10분 수명에 길다.
- **암호화 문구 변경** · `supabase/migrations/20261211001800_change_passphrase.sql`, `packages/shared/src/inbox/{crypto.ts,vault.ts}`, `apps/web/src/auth/{PassphraseChange.tsx,Vault.tsx}`, `apps/web/e2e/passphrase.spec.ts`. 계정 키는 바꾸지 않고 감싼 레코드만 교체한다.
- **발표용 보기 설정** · `apps/web/src/docs/{geometry.ts,DocEditor.tsx,docs.css}`의 ‘보기 전용’, ‘축소’/‘확대’, Escape로 펜 해제. 글꼴 파일은 넣지 않았으므로 가로 위치는 여전히 기기의 고정폭 글꼴에 달려 있다.
- **호스팅 준비** · `vercel.json`(빌드, `main` 외 자동 배포 끄기, 보안 헤더), [배포 절차](DEPLOY.md). 실행된 적 없다.

독립 에이전트가 `main`을 서버 운영자·다른 사용자·비인증 공격자·악성 내용·탈취된 세션·공용 PC 관점에서 읽었다. 평문·문구·키·검색어가 서버나 로그로 나가는 경로와 계정 간 읽기·쓰기는 찾지 못했다. 치명·높음 등급은 없었다. 고친 것(`supabase/migrations/20261211001900_review_limits.sql`과 클라이언트):

- `compact_doc`이 순번마다 큰 스냅샷을 쌓게 둘 수 있었다 → 문서당 스냅샷 하나.
- 지운 파일이 즉시 한도에서 빠져 정리보다 빠르게 쌓을 수 있었다 → 정리 대기 삭제 파일 200개, 전체 행 20,000개 한도. 워커의 한 번 처리량을 5에서 50으로.
- 지운 문서의 표식이 영원히 남았다 → 7일 뒤 제거, 표식 포함 2,000개 한도.
- 주소창의 토큰으로 로그인되는 기능이 켜져 있었다(조작된 링크로 남의 계정에 로그인시킬 수 있음) → `detectSessionInUrl: false`.
- 세션이 앱이 닫힌 사이 만료되면 기기에 남긴 키가 지워지지 않았다 → 세션이 없으면 항상 지운다.
- 그리는 중인 획 프레임의 `from`을 검증하지 않아 탭이 멈출 수 있었다 → 범위·색 형식 검증, 저장된 획도 형식 검사.
- 파일명 필터에 빠진 확장자와 문자 추가.
- 문구 생성 화면에 로그인 비밀번호와 달라야 한다는 안내, ‘모든 기기 연결 끊기’ 버튼.

고치지 않고 [계약](CONTRACTS.md)의 ‘이 설계가 막지 못하는 것’에 적은 것: 서버가 아는 메타데이터, 서버의 숨기기·되돌리기, 문구 없는 세션 탈취자의 파괴 행위, 해독 못 하는 변경분이 문서를 열리지 않게 하는 문제(복구 화면 없음), 계정 단위 바이트 한도 부재.

공개 저장소로 올리기 전 확인: 모든 커밋에 작성자의 개인 이메일 주소가 들어 있다. `apps/web/.env.example`의 미커밋 변경은 에이전트가 열 수 없어 확인하지 못했다. CI의 액션은 커밋 해시가 아니라 태그로 고정돼 있다.

## 2026-12-24 함께 고치는 문서의 전송 계층 (Claude Code)

사용자 결정: MVP를 먼저 배포하고, 그다음 **내 기기 사이의 동시 편집**(글, 이어서 아이패드 펜 필기)을 넣는다. 다른 사람과의 협업은 입사 후 필요를 보고 정한다. 그때를 위해 문서마다 별도 키를 쓴다. CRDT는 Yjs(MIT, 13.6.33)로 정했다.

구현한 것은 편집기와 무관한 토대뿐이다: `supabase/migrations/20261211001500_shared_docs.sql`, `packages/shared/src/inbox/docs.ts`, `supabase/tests/docs.sql`, `apps/web/tests/docs.check.mjs`. 계약은 [계약](CONTRACTS.md)의 ‘함께 고치는 문서’ 절.

검증: `node apps/web/tests/docs.check.mjs` 통과. 실제 Yjs 문서 세 개가 같은 위치에 동시에 글을 쓰고 펜 획을 그리고 지워도 같은 결과로 합쳐지는지, 한 기기가 압축하는 동안 다른 기기가 쓴 글이 남는지, 나중에 연 기기가 따라잡는지, 변조되거나 다른 문서에서 온 변경분이 불러오기를 멈추는지를 본다. 서버 역할은 메모리 대역이다. 015 마이그레이션과 `docs.sql`도 이후 로컬 DB에서 통과했다.

이어서 화면도 만들었다(사용자 요청: 글 방식은 유지하고 같은 문서에 펜 필기를 얹어 함께 고치기, 펜 숨기기 토글, Apple Pencil): `apps/web/src/docs/{docSession.ts,DocEditor.tsx,DocsPanel.tsx,docs.css}`, `App.tsx`의 인박스/문서 전환. 글은 textarea를 Y.Text에 묶었고, 펜은 그 위의 SVG 레이어다. 펜 모드에서 포인터 이벤트로 좌표와 필압을 받는다. 펜을 한 번 쓰면 그 뒤 손가락·손바닥 터치는 그리지 않는다.

검증: 사용자가 macOS에서 `npm run verify`(`scripts/verify.sh`: 빌드, Node 검사 12종, DB 초기화와 001~015 적용, SQL 테스트 8개, 동시성 스크립트 2개, 브라우저 19개, 실제 스택 종단 4개)를 실행해 전부 통과했다. 종단 테스트 `e2e/shared-doc.spec.ts`는 두 프로필이 같은 문서에 동시에 글·펜·지우개를 쓰고, 펜 숨기기가 그 기기에만 적용되며, 서버에 평문이 없고, 삭제 시 키가 지워지는 것을 실제 로컬 스택에서 확인한다. 펜 입력은 마우스로 흉내 낸 것이다. `.github/workflows/ci.yml`은 같은 스크립트를 돌리도록 썼으나 푸시한 적이 없어 실행된 적이 없다.

그다음 실시간 중계를 넣었다(사용자 요청: 그리는 과정이 캐치마인드처럼 바로 보이게): `supabase/migrations/20261211001600_doc_live_channel.sql`, `docs.ts`의 `sealLiveFrame`/`openLiveFrame`, `docSession.ts`의 `applyLive`·`onLocalUpdate`, `DocEditor.tsx`의 비공개 Broadcast 채널. 사용자가 `npm run verify`를 실행해 전부 통과했다(001~016 적용, SQL 8개, 동시성 2개, 브라우저 19개, 종단 4개). 로컬 스택에서 `realtime.messages` 정책 생성과 비공개 채널 인증이 동작했고, 한 글자가 상대 화면에 보이기까지 117 ms였다(같은 맥의 로컬 스택, 네트워크 지연 없음). 획이 그려지는 도중에 상대 화면에 보이는 것도 확인했다. 호스팅 프로젝트에서 같은 정책 생성이 허용되는지는 PR-11에서 확인한다.

알려진 한계: 펜 모드에서는 화면이 스크롤되지 않는다(글 모드로 바꿔 스크롤). 획 굵기는 획 전체의 평균 필압 하나다. 글꼴 폭이 OS마다 달라 필기의 가로 위치는 글자와 조금 어긋날 수 있다(줄 위치는 맞는다). 아이패드 Safari와 Apple Pencil에서의 지연·필기감·손바닥 처리, 한글 조합 중 동시 편집은 실기기에서 확인해야 한다.

## 2026-12-24 악의적 입력 방어 보강 (Claude Code)

사용자가 압축 폭탄·인젝션·스크립트·파일 부수효과를 막으라고 요청했다. 점검 결과와 방어는 [계약](CONTRACTS.md)의 ‘악의적 입력에 대한 방어’ 절에 있다. 코드에는 HTML 삽입 경로, 외부 리소스, 동적 SQL, 파일 해석 코드가 없음을 검색으로 확인했다.

추가한 것: `supabase/migrations/20261211001400_account_quota.sql`과 `supabase/tests/quota.sql`(계정 한도), `packages/shared/src/inbox/names.ts`(파일명 정리와 위험 확장자), 다운로드 Blob의 형식 고정, `apps/web/vite.config.js`의 CSP 메타 태그, `apps/web/src/main.tsx`의 프레임 거부.

검증(사용자가 macOS에서 실행): `supabase db reset`으로 001~014 적용, `supabase test db` 7개 통과(`quota.sql` 포함), `DTSYNC_CHROME_PDF=1 npm test` 20개 통과, `npm run test:e2e` 3개 통과, `npm run check` 통과, `npm audit` 취약점 0건. CSP는 개발 서버에도 같은 정책이 들어가므로 이 테스트들이 CSP 아래에서 돈 것이다. PDF 테스트는 새 창이 blob 주소로 이동하고 다운로드가 없는 것까지만 본다. 뷰어 안에 내용이 실제로 그려지는지는 실기기에서 눈으로 확인해야 한다.

이전 커밋: 브랜치 `mvp-e2ee`에 4개(5d74f5e~500db5d). 푸시하지 않았다. `apps/web/.env.example`은 에이전트가 읽을 수 없어 커밋에서 뺐다.

## 2026-12-24 종단간 암호화 구현 (Claude Code)

계약은 [데이터·API 계약](CONTRACTS.md)의 ‘종단간 암호화’ 절이 기준이다.

- `supabase/migrations/20261211001300_end_to_end_encryption.sql` · 평문 열(body, title, source_label, original_name, media_type)을 없애고 `enc_meta`, `enc_body`, `account_keys`를 추가했다. `send_text`·`begin_file`·`list_items`의 시그니처가 바뀌었고 서버 검색(`p_q`)은 없어졌다. 삭제되지 않은 평문 항목이 있으면 마이그레이션이 `PLAINTEXT_ITEMS_PRESENT`로 멈춘다. 내용을 스스로 지우지 않는다.
- `packages/shared/src/inbox/{crypto.ts,vault.ts,text.ts,files.ts,types.ts}` · AES-GCM 봉투, PBKDF2로 감싼 계정 키, 기기 검색.
- `apps/web/src/auth/{Vault.tsx,keyStore.ts}`, `App.tsx` · 로그인 뒤 암호화 문구 만들기·잠금 해제 화면. ‘이 기기에서 잠금 해제 유지’는 선택이며 로그아웃·세션 만료 때 지운다.
- `apps/web/src/files/upload.ts` · 파일을 한 번 암호화해 그 암호문으로 업로드·재개한다.
- 테스트: `apps/web/tests/crypto.check.mjs`(신규), `file-transport.check.mjs`(암호문 기준으로 재작성), `supabase/tests/*.sql`과 `account_keys.sql`(병렬 에이전트가 재작성, 미실행), Playwright 스펙과 `vault.spec.ts`(병렬 에이전트가 재작성, 미실행).

실행한 검증: `npm run build`, `npm run check`(Node 검사 5종: 암호화, 목록, 파일 전송, 정리 워커). 암호화 검사는 맞는 문구·계정에서만 키가 열리는지, 한글 문구의 NFC/NFD가 같은 키를 여는지, 변조·항목 바꿔치기가 거절되는지, 봉투 크기가 DB 한도와 맞는지, 검색어가 서버 요청에 실리지 않는지를 확인한다.

사용자가 같은 날 macOS에서 직접 실행해 확인한 것:

- `supabase db reset` · 로컬 스택에 마이그레이션 001~013이 오류 없이 적용됐다.
- `supabase test db` · SQL 테스트 6개 통과(account_keys, file_access, file_cleanup, inbox_reads, live_versions, send_text).
- `npm test` · Playwright Chromium 19개 통과, 1개(설치된 Chrome PDF)는 선택 실행이라 건너뜀. 인증·서버를 모의한 테스트다.

- `npm run test:e2e` · 실제 로컬 스택(로그인·DB·Storage·Realtime)에서 3개 통과. 가상 계정 두 브라우저 프로필로 양방향 텍스트(보내기 포함 표시까지 449 ms, 239 ms. 같은 맥의 로컬 스택이라 네트워크 지연은 없다), 복사 원문 일치, 기기 검색, 150 KB PDF와 7 MiB ZIP(재개 업로드)의 SHA-256 일치, 서버 행에 평문 없음, 삭제 반영과 봉투 삭제, 재로그인 시 문구 재요구, 다른 계정 격리, 공개 가입 차단(`signup_disabled`)을 확인했다. 가상 계정은 끝나고 지운다. 지운 계정의 파일 객체는 로컬 Storage에 고아로 남는다.

이 과정에서 찾은 실제 결함: `supabase/config.toml`이 `[auth.email] enabled = true`만 두고 있었는데, CLI 3.6.0은 이메일 제공자 스위치(`GOTRUE_EXTERNAL_EMAIL_ENABLED`)를 여전히 폐기 예정 키 `enable_signup`에서 만든다. 그래서 모든 비밀번호 로그인이 `email_provider_disabled`로 거절됐다. 두 키를 모두 적어 고쳤다. 모의 테스트로는 잡을 수 없던 문제다. 호스팅 프로젝트는 대시보드 설정을 따르므로 PR-11에서 따로 확인한다.
- `python3 supabase/tests/verify_migration_concurrency.py` · 통과. 기존 계정 revision 0 백필, 겹친 두 전송이 같은 응답·항목 1건·revision 1. 이 스크립트의 첫 완전 실행이다.
- `python3 supabase/tests/verify_finish_expiry_race.py` · 통과. 확정이 먼저면 정리가 건너뛰고, 만료가 먼저면 확정이 기다렸다가 `NOT_FOUND`. 대상 컨테이너를 없어진 `dtsync_file_e2e`에서 `dtsync`로 바꿨다.

아직 실행하지 못한 것:

- 정리 워커 `cleanup-storage`를 실제 Edge 런타임에서 돌린 적이 없다. 로컬 Edge 런타임은 다시 뜬 상태다. `CLEANUP_TRIGGER_SECRET`을 넣어 함수를 띄우고 삭제된 파일 객체가 실제로 지워지는지 확인해야 한다.
- `DTSYNC_CHROME_PDF=1 npm test` · 설치된 Chrome에서 복호화한 PDF가 뷰어로 열리는지.
- 실기기(Windows, 아이폰 Safari, 공용 PC 시크릿 창)와 실제 프린터 출력.

남은 결정과 한계:

- 문구 변경·키 교체가 없다. 문구를 잊으면 복구할 수 없다는 점을 화면에 적었다.
- 큰 본문(약 32 KiB 초과)은 제목과 앞 200자로만 검색된다.
- 후속 AI 요약(PR-14·15)은 서버가 원문을 볼 수 없으므로 기기에서 하거나 항목별로 원문 전송을 허용하는 방식으로 다시 설계해야 한다.
- 웹앱을 내려주는 호스팅이 변조되면 키가 노출될 수 있다. PR-11에서 CSP와 배포 권한을 함께 정한다.

## 2026-12-24 검토와 PR-09·10 구현 (Claude Code)

전체 코드와 PR-01~08을 성능·보안·구조 관점에서 검토하고, 발견한 문제를 고친 뒤 비어 있던 PR-09(실시간)와 PR-10(검색·페이지)을 구현했다. 커밋은 하지 않았다.

바뀐 경로와 이유:

- `supabase/functions/cleanup-storage/index.ts`, `supabase/migrations/20261211001100_cleanup_trigger_secret.sql`, `supabase/config.toml` · 스케줄러가 service role 키를 Vault와 `pg_net` 대기열에 두던 설계를 전용 트리거 비밀값으로 바꿨다. 비교는 해시 후 상수 시간으로 한다. 함수는 `verify_jwt = false`다.
- `supabase/migrations/20261211001200_publish_versions.sql`, `supabase/tests/live_versions.sql` · `inbox_versions`만 Realtime에 게시하고, 항목 테이블이 게시되지 않았는지 검사한다.
- `apps/web/src/inbox/{inboxStore.ts,useInbox.ts,Inbox.tsx}`, `packages/shared/src/inbox/text.ts` · 검색(250ms 지연), 더 보기, revision 구독, 포커스·온라인 복귀 재조회, 연결 끊김 시 15초 조회. 목록 타입은 `types.ts` 하나로 합쳤다.
- `apps/web/src/inbox/Inbox.tsx` · 복사를 클릭 시점에 시작하는 `ClipboardItem` 방식으로 바꿨다. 아이폰 Safari는 조회 뒤에 시작한 클립보드 쓰기를 거절하기 때문이다. 실패하면 기존처럼 직접 선택용 원문을 보여 준다.
- `apps/web/src/files/FileComposer.tsx` · 크기 불일치·요청 충돌·만료된 예약처럼 되살릴 수 없는 오류 뒤에는 다음 보내기가 새 예약으로 시작한다. 이전에는 같은 예약으로 계속 실패했다.
- `supabase/tests/verify_migration_concurrency.py` · 005 이후 마이그레이션이 Storage 스키마를 요구하므로 정의를 함께 복제하도록 고쳤다. **실행하지 못했다.**
- `package.json` · `npm run check`가 Node 검사 세 개를 실행한다.

이 세션에서 실제로 실행한 검증(macOS, 샌드박스 안):

- `npm run build` 통과. 환경 변수가 없으면 인박스 코드가 번들에서 빠지므로, 가상 주소·키를 넣은 별도 빌드로 전체 번들(약 480 kB, gzip 138 kB)이 만들어지는 것도 확인했다.
- `npm run check` 통과: 목록 저장소(검색 응답 역전, 중복·역순·누락 신호, 페이지 추가 중 삭제, 로그아웃 뒤 무응답), 파일 전송, 정리 워커.
- 설치된 realtime 클라이언트에 가짜 소켓을 붙여 `live-search.spec.ts`의 모의 서버 응답 형식(vsn 2.0.0 배열 프레임)으로 구독 성립과 revision 수신이 되는 것을 Node에서 확인했다.

실행하지 못한 검증과 재현 명령. 샌드박스가 로컬 포트 바인딩·브라우저 실행·Docker를 막아 아래는 **한 번도 돌리지 못했다**:

- `npm test` · Playwright 전체. 기존 스펙 13개(설치된 Chrome용 1개는 선택 실행)에 `apps/web/tests/live-search.spec.ts` 2개를 더했다. 기존 테스트가 새 화면(검색칸, 연결 끊김 안내)에서도 통과하는지 여기서 확인해야 한다.
- `supabase start` 뒤 `supabase test db` · SQL 테스트 5개. 011·012 마이그레이션은 아직 어떤 DB에도 적용해 보지 않았다.
- `python3 supabase/tests/verify_migration_concurrency.py`, `python3 supabase/tests/verify_finish_expiry_race.py`.
- 실제 Realtime: 두 브라우저 프로필에서 한쪽이 보낸 항목이 다른 쪽에 새로고침 없이 나타나는지, 다른 계정의 revision 이벤트가 오지 않는지.

검토에서 확인했으나 이번에 고치지 않은 것(결정 또는 PR-11 준비가 필요):

- 보안 헤더. 정적 호스팅에 CSP와 `frame-ancestors`를 걸어야 한다. PDF를 blob 창으로 여는 흐름이 CSP를 물려받으므로 `DTSYNC_CHROME_PDF=1 npm test`로 함께 확인한다.
- 공용 PC. 세션이 localStorage에 남는다. 시크릿 창이 아닌 곳에서 로그아웃을 잊으면 다음 사용자가 인박스를 본다. ‘이 기기에서 로그인 유지’ 선택지를 둘지 정한다.
- 계정이 하나이고 가입이 닫혀 있어 비밀번호가 유일한 방어선이다. 호스팅 프로젝트에서 비밀번호 최소 길이, 유출 비밀번호 차단, 로그인 속도 제한을 확인한다.
- 용량. 예약(pending)과 저장 총량에 상한이 없다. 개인 사용에서는 문제가 아니며 PR-23의 범위다.
- 정리 워커의 실패가 쌓여도 알림이 없다. `file_cleanup_tasks.attempts`를 주기적으로 보는 방법을 정한다.
- 검색은 소유자의 본문 전체를 순차 비교한다. 개인 규모에서는 충분하고, 느려지면 트라이그램 인덱스를 검토한다.
- `apps/web/.env.example`은 민감 파일 차단 규칙에 걸려 읽지 못했다. 내용은 검토하지 않았다.

PR-02~04도 병렬로 구현 초안을 작성했다. `supabase/migrations/20261211000100_inbox.sql`부터 `20261211000400_delete_item.sql`까지 텍스트 저장·조회·삭제와 권한을 정의한다. `packages/shared/src/inbox/`와 `apps/web/src/inbox/`에 API 클라이언트와 웹 화면을 작성했고 SQL 및 브라우저 테스트 초안을 추가했다. 실제 PR이나 커밋은 없다.

PR-02~04는 아직 완료가 아니다. 로컬 Supabase 빈 DB에 마이그레이션 4개를 적용하고 `supabase/tests/` 두 SQL 파일에 TAP 출력을 추가해 `supabase test db`로 통과했다. 가상 계정의 원문·크기 경계·재시도·검색·페이지 이동·계정 격리·삭제를 확인했다. 실제 사용자 계정 인증과 두 기기 왕복은 미검증이다.

추가 검증: 로컬 Supabase의 실제 `auth` 스키마 정의만 복제한 독립 임시 DB에 합성 기존 사용자를 만든 뒤 네 마이그레이션을 적용해 revision 0 백필을 확인했다. 두 연결의 동일 요청을 실제로 겹쳐 동일 응답, 항목 1건, revision 1을 확인했다. 기존 사용자 행은 복사하지 않았고 임시 DB는 삭제했다. 이를 재현할 `supabase/tests/verify_migration_concurrency.py`를 작성했으나 이 최종 스크립트 자체의 전체 실행은 아직 못 했다. 상세 실행 방법은 `supabase/tests/README.md`에 있다.

작업 위치는 `~/DtSync`다. `main` 브랜치에 Git 저장소가 초기화되어 있다. PR-01에서 package.json, 웹 설정과 HTML, Supabase 설정, Playwright 테스트 초안을 만들었다. 로그인 화면과 세션 코드를 작성했으며 실제 계정 및 실기기 검증은 진행하지 못했다.

PR-01은 이메일 주소와 비밀번호로 로그인하는 React 화면, 세션 구독, 사용자별 기기 이름, 로컬 로그아웃을 작성했다. 이메일 주소를 아이디로 사용하는 것은 현재 구현 선택이다. 별도 사용자명 지원은 미결정이다. 이메일 링크 테스트 초안을 비밀번호 로그인과 계정 전환 테스트로 변경했다.

지정 의존성 설치와 빌드에 성공했고, macOS의 Playwright 모의 테스트 3개가 통과했다. Vite를 6.4.6으로 업데이트한 뒤 npm audit은 취약점 0건이다. 테스트는 인증과 API를 모의하므로 실제 Supabase 인증, 가입 차단과 실기기 검증을 대신하지 않는다. 기존 프로젝트의 로컬 Supabase와 포트가 겹쳐 이 프로젝트는 56320~56327 대역으로 변경했다.

후속 PR-01/04 수정: `apps/web/src/auth/session.ts`는 기기 이름 저장소를 읽지 못해도 빈 이름으로 시작한다. `apps/web/src/inbox/Inbox.tsx`는 목록 조회 오류와 전송 오류를 분리해 늦은 조회 응답이 전송 실패 안내를 지우지 않게 했다. 관련 회귀 테스트를 추가하여 macOS Playwright 모의 테스트 5개와 빌드가 통과했다. 실인증·실기기 결과는 아니다.

로컬 GoTrue에 가상 가입을 요청해 HTTP 422 `signup_disabled`를 확인했다. 게이트웨이를 통한 접근, 관리자 생성 계정 로그인, 실기기 테스트는 아직 확인하지 못했다.

Supabase CLI v3에서 `auth.email.enable_signup=false`는 이메일 제공자 자체를 비활성화해 기존 사용자 로그인도 막는 결함을 확인했다. `auth.email.enabled=true`로 수정하고 전역 `auth.enable_signup=false`는 유지했다. 별도 인증 테스트 스택에서 수정 후 가상 로그인과 가입 차단을 검증했다. 별도 인증 검증 스택 `dtsync_pr01_check`를 시작했으며 정리하려면 `supabase stop --workdir /private/tmp/dtsync-pr01-check`가 필요하다. 다른 프로젝트의 컨테이너나 데이터는 중지·삭제하지 않는다.

별도 worktree의 가상 Playwright 테스트에서 실패한 초안을 수정하면 새 요청 ID가 발급되고 계정을 전환하면 초안이 사라지는 것을 확인했다(Chromium 7개 통과). 해당 테스트를 본 작업 트리에 통합했다. Playwright 실행 시 Vite가 개인 환경 파일을 읽지 않도록 테스트 전용 `envDir: false`를 설정했다. 통합 후 전체 테스트 재실행은 아직 하지 않았다.

첫 커밋 `7efcf88`은 공개 저장소 `HellWorlding/DtSync`의 main에 푸시했다. `.claude/settings.json`에 Claude Code의 민감 파일 읽기 거부와 샌드박스 설정을 추가했으나 실제 Claude 세션에서 차단 검증은 아직 하지 않았다. `.codex/config.toml`에 민감 파일 접근을 거부하는 `dtsync-safe` 프로필을 추가했다. macOS에서 `codex sandbox -P dtsync-safe`로 가짜 중첩 `.env`는 읽기 실패, 일반 파일은 읽기 성공을 확인했다. 현재 실행 중인 Codex 세션은 기존 workspace-write 설정으로 시작되어 이 프로필이 적용되지 않는다. 새 세션에서 프로필이 활성화됐는지 검증해야 한다. 상위 설정의 `sandbox_mode`나 앱 설정이 구형 샌드박스를 지정하면 프로필이 무시될 수 있다. 승인된 샌드박스 밖 실행이나 다른 앱에는 이 차단이 적용되지 않는다. `.gitignore`는 Git 추적 방지일 뿐 읽기 차단이 아니다.

Vercel 등 배포 시 main 외 브랜치 자동 배포 및 프리뷰 배포는 비활성화한다. 아직 배포 연결은 없다.

## PR-05~08 파일 공유 작업

로컬 포트: 웹 `58641`, Supabase API `56321`, DB `56322`. `58641`은 변경 시점에 사용 중인 리스너가 없음을 확인했다. 실행 중인 Supabase에는 변경한 인증 redirect 설정이 재시작 이후 적용된다.

별도 worktree에서 PR-05 비공개 파일 예약·확정·Storage 정책, PR-06 소형 업로드와 6 MiB 초과 TUS 재개 및 인증 다운로드, PR-07 선택·드롭·이미지 붙여넣기·명시적 전송·다운로드 화면을 작성해 메인 작업 트리에 통합했다. PR-08은 만료·삭제 항목 선점과 재시도, 고아 객체 탐지, Storage API 삭제 워커 및 관리자용 스케줄 설정 함수를 초안으로 추가했다. 파일 오류 메시지와 페이지 밖 파일 드롭으로 인한 이탈도 처리했다.

검증: 통합 웹 빌드 통과. 합성 전송 테스트에서 20 MiB 중단·재개 뒤 SHA-256 일치, 소형 업로드 응답 유실 복구, 계정 전환 거부 및 다운로드 이름·해시 일치를 확인했다. 정리 워커 모의 시험에서 비인증 거부와 실패 재시도 기록을 확인했다. 파일 SQL 및 UI 테스트는 아래 최근 검증에서 실행했다. 격리 Storage/TUS와 두 계정 접근, 확정·만료 DB 경합, Node VM 워커와 실제 Storage를 결합한 삭제·응답 유실·고아 정리를 확인했다. 배포된 Edge 런타임과 스케줄은 미검증이다. 파괴적 정리 워커는 배포·스케줄 활성화하지 않았다. 자세한 절차와 보안 주의는 `supabase/tests/README.md`를 참조한다.

다음: 추가 권한을 사용자에게 반복 요청하지 말고, 배포된 Edge 런타임과 스케줄을 별도 테스트 환경에서 검증하고, 맥·Windows·아이폰 실기기와 PDF 출력 검수를 진행한다. 그 전에는 파일 기능을 실사용 완료로 표시하지 않는다. 변경은 아직 커밋되지 않았다.

## 최근 검증과 리뷰 설정

- Apple Design 스킬을 Codex에 설치하고 웹에 반응형·다크 모드·키보드 포커스 디자인을 적용했다. 가상 화면을 macOS Chromium의 데스크톱/모바일 크기에서 확인했으며 실제 Windows·아이폰은 미검증이다.
- PDF 항목은 인증된 원본 Blob을 새 브라우저 PDF 뷰어에 열어 인쇄할 수 있다. 팝업 차단, 로그아웃 시 창 정리와 PDF 뷰어 미지원 시 다운로드를 시작하지 않고 안내하는 가상 테스트가 통과했다. macOS에 설치된 Chrome의 새 독립 프로필(헤드리스)에서 합성 PDF가 다운로드 이벤트 없이 뷰어로 열리는 것을 확인했다. 실제 공용 PC 시크릿 창의 프린터 출력과 원본 레이아웃은 미검증이다. `DTSYNC_CHROME_PDF=1 npm test`로 설치된 Chrome 확인을 다시 실행할 수 있다.
- 화면 계정과 실제 인증 계정이 다르면 텍스트 전송과 파일 예약을 거부하도록 010 마이그레이션과 클라이언트 계약을 추가했다. 이전 RPC는 일반 사용자 실행이 차단되므로 배포 시 클라이언트와 DB를 함께 갱신한다. 격리 DB에서 001~010과 SQL 테스트 4개가 통과했다.
- 별도 Supabase 환경에서 가상 파일의 실제 Storage 업로드·다운로드 해시, 다른 계정 접근 거부, 삭제 후 접근 거부를 확인했다. 20 MiB 파일은 실제 TUS 첫 청크 후 HEAD 재개 및 인증 다운로드 SHA-256 일치도 확인했다. 파일 확정과 만료 정리의 두 경합 순서를 독립 DB 연결로 시험했다. 빈 격리 스택에서 정리 워커 코드를 Node VM으로 실행해 실제 Storage 삭제, 정상 파일 보존, 삭제 응답 유실 재시도, 늦은 업로드·고아 객체 재수집을 확인했다. 이는 배포된 Edge 런타임·스케줄 검증이 아니다. 실기기 출력도 미검증이다. 테스트 전용 컨테이너는 중지했으며 볼륨은 보존했다. 이 환경은 새 로컬 Supabase 스택이며 새 클라우드 프로젝트는 아직 만들지 않았다.

- Docker 엔진과 `dtsync` 컨테이너는 정상 작동했다. 웹 포트는 `58641`, API는 `56321`, DB는 `56322`로 조정했다.
- 별도 인증 테스트 스택에서 가상 계정 로그인 200, 틀린 암호 400, 공개 가입 422를 확인했고 가상 계정은 삭제했다. 실제 사용자 계정이나 두 기기는 검증하지 않았다.
- 실제 Supabase auth·storage 스키마를 복제한 임시 DB에서 마이그레이션 001~009와 SQL 테스트 4개가 통과했고 임시 DB를 삭제했다. 이후 별도 격리 환경에서 실제 Storage 업로드·TUS와 DB 확정·만료 경합을 추가 검증했다.
- macOS Playwright Chromium 모의 테스트 12개가 통과했다. 스크린샷 테스트의 합성 ClipboardEvent 생성 오류를 수정했다. 실기기 검증은 아니다.
- GitHub 저장소에서 CodeQL 기본 검사, Dependabot 취약점 경고와 보안 수정 PR을 활성화했다. 첫 CodeQL 검사가 성공했다. Codex AI PR 리뷰 자동 연결은 브라우저 접근 호스트가 없어 아직 완료하지 못했다. 사용자가 두 기능 모두 원했다.
- 현재 파일 공유 구현, 포트 변경, SQL 테스트 등은 아직 커밋·푸시되지 않았다. 대기 중인 승인 요청 없이 재개한다.

## 우선순위

- 추가 요구사항으로 Chrome의 창·탭 자동 저장과 복원, 터미널 작업 환경 복구를 기록했다. [작업 환경 저장과 복구](PRD/WORKSPACE-RECOVERY.md)
- 서비스 이름 후보로 DTSync를 검토 중이다. 사용자는 macOS에서 주로 iTerm2를 사용한다. 도메인 등록 여부와 이름 사용 가능성은 확정 전 재확인한다.

- 맥북·Windows·아이폰 Safari의 양방향 공유가 최우선이다. 프린트방 시크릿 창에서도 같은 계정과 비밀번호로 접속한다. 보낸 항목은 같은 계정의 기기에서 다시 꺼낼 수 있다. 단일 항목 익명 링크는 후속 후보이다.
- 첫 제품은 개인 웹 인박스다. 다음 후보는 웹 탭을 찾는 수고를 줄이는 Chrome 확장이다. 경량 AI 설명·지정 시각 알람·CLI 예약 실행의 계약과 작업은 별도로 정리했다.
- 설계는 Astra, 구현 담당은 후속 작업별로 정한다. Fable 사용이나 특정 모델 비율을 전제하지 않는다.

## 검토할 설계 가정

| 제안 | 바뀌면 영향을 받는 부분 |
|---|---|
| ~~서비스가 원문을 저장할 수 있는 관리형 백엔드~~ · 2026-12-24 종단간 암호화 필수로 결정 | 기기 키 관리·검색·AI 처리 위치를 다시 설계해야 한다 |
| 같은 계정 공용 인박스, 수신 기기 선택 생략 · 2026-12-24 확정 | 기기별 비공개 수신함을 원하면 대상과 열람 권한을 모델에 추가한다 |
| 항목은 삭제 전까지 보관, 텍스트 128 KiB·파일 20 MiB로 시작 | 대용량 파일이 잦으면 전송 재개·비용과 계정별 쿼터를 조기에 실측한다 |
| 네트워크가 끊기면 열린 탭에서 재시도 | 창을 닫은 뒤에도 발송 대기가 필요하면 기기별 오프라인 보관함을 앞당긴다 |

## 재개 지점

다음 세션은 맨 위 2026-12-24 절의 ‘실행하지 못한 검증’을 먼저 돌려 실패를 고친다. 그다음 호스팅을 정해 [PR-11](PRD/PR-11-personal-release.md)의 실기기 검수로 넘어간다. 첫 시연은 PR-04의 양방향 텍스트 왕복이고 개인 웹 MVP 검수는 PR-11이다. 첫 검수 데이터는 한글·들여쓰기·빈 줄을 포함한 가상 코드다. 같은 계정으로 로그인한 맥과 Windows에서 양방향 원문 복사가 성공하면 결과와 소요 시간을 기록한다. [PR별 기획서](PRD/README.md)

다음 인수인계에는 완료한 작업 번호, 변경 파일, 검증한 OS·브라우저와 결과, 막힌 지점, 다음 작업을 기록한다.
