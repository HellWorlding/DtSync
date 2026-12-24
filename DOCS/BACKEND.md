# 인프라 교체 안내

**상태** · 화면과 공용 모듈은 인프라 인터페이스 하나만 안다. 구현은 Supabase용 어댑터 하나뿐이고, 다른 공급자로 옮겨 본 적은 없다. 이 문서의 교체 절차와 공수는 코드를 읽고 적은 추정이며 실행으로 검증하지 않았다.

규칙은 하나다. **공급자를 아는 코드는 어댑터와 선택 지점 두 곳뿐이다.** 다른 파일이 `@supabase/*`를 import하거나 공급자의 URL·헤더·테이블 이름을 쓰면 경계가 깨진 것이다.

## 무엇이 공급자에 묶여 있는가

| 구분 | 경로 | 공급자 의존 |
|---|---|---|
| 인터페이스 | `packages/shared/src/inbox/backend.ts` | 없음. `Backend` 타입만 정의한다 |
| 공용 모듈 | `packages/shared/src/inbox/{crypto,vault,text,files,docs,names,types}.ts` | 없음. `Backend`를 인자로 받는다 |
| 화면 | `apps/web/src/{App.tsx,auth,inbox,files,docs}` | 없음. `apps/web/src/backend/supabaseResumable.ts`만 예외(아래 ‘남은 누수’) |
| 어댑터 | `apps/web/src/backend/supabase.ts` | 전부. PostgREST RPC, Auth, Storage, Realtime |
| 선택 지점 | `apps/web/src/auth/session.ts` | 어댑터를 만들고 `backend`로 내보낸다. 환경 변수 이름이 여기 있다 |
| 빌드 | `apps/web/vite.config.js` | CSP의 `connect-src`를 `VITE_SUPABASE_URL`에서 만든다 |
| 서버 로직 | `supabase/migrations/*.sql` (19개) | Postgres 함수와 정책. 아래 표의 문장이 Supabase에 묶인다 |
| 정리 워커 | `supabase/functions/cleanup-storage/index.ts` | Deno 런타임, PostgREST와 Storage의 REST 경로, `SUPABASE_URL`·`SUPABASE_SERVICE_ROLE_KEY` |
| 로컬 설정 | `supabase/config.toml` | Supabase CLI 전용 |
| 배포 | `vercel.json`, [배포 절차](DEPLOY.md) | 정적 호스팅은 Supabase와 무관하다 |

환경 변수는 둘이다. `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`. 이름에 공급자가 들어 있지만 값은 “백엔드 주소”와 “공개 키”일 뿐이다.

### SQL에서 Supabase에 묶인 문장

마이그레이션은 일반 Postgres에 그대로 적용되지 않는다. 묶인 곳은 아래가 전부다.

| 의존 | 쓰는 파일(번호) | 다른 Postgres에서 필요한 것 |
|---|---|---|
| `auth.users` 테이블(외래 키, 가입 트리거) | 001, 013, 015 | 사용자 테이블. 이름을 맞추거나 참조를 바꾼다 |
| `auth.uid()` | 001~007, 010, 013, 015~019 | 요청마다 인증된 사용자 ID를 돌려주는 함수. 세션 변수에서 읽는 함수 하나로 대체할 수 있다 |
| 역할 `anon`, `authenticated`, `service_role` | 001~011, 013~019 (012 제외) | 같은 이름의 역할을 만들거나 grant·revoke 문을 바꾼다 |
| `storage.buckets`, `storage.objects`와 그 정책 | 006, 007, 008, 013, 017 | 객체 메타데이터를 SQL에서 읽고(크기 확인, 고아 대조) 쓰기·읽기를 행 단위로 허가하는 수단 |
| `realtime.messages` 정책, `realtime.topic()` | 016 | 중계 채널 참여를 문서 소유자로 제한하는 수단. `can_use_doc_channel(topic)` 함수는 그대로 쓸 수 있다 |
| `supabase_realtime` 게시 | 012, 015 | `inbox_versions`, `doc_versions`의 UPDATE를 구독자에게 알리는 수단 |
| `cron.schedule`, `net.http_post`, `vault.decrypted_secrets` | 009, 011 | 정리 워커를 주기적으로 부르는 스케줄러. 외부 cron으로 대체할 수 있다 |

`request.jwt.*` 설정을 직접 읽는 문장은 마이그레이션에 없다. `auth.uid()`를 통해서만 쓴다. SQL 테스트와 Python 스크립트는 `request.jwt.claim.sub`를 직접 설정한다.

나머지(테이블, 제약, 함수 본문의 권한 검사·중복 방지·한도·순번, 트리거)는 표준 PL/pgSQL이다. 서버 로직의 대부분이 여기에 있다.

### 테스트에서 Supabase를 전제하는 것

| 테스트 | 전제 |
|---|---|
| `supabase/tests/*.sql` | `supabase test db`(pgTAP), `auth.users`에 직접 삽입, `request.jwt.claim.sub`, 역할 전환 |
| `supabase/tests/verify_*.py` | 로컬 Supabase의 DB 컨테이너 이름과 `auth`·`storage` 스키마 덤프 |
| `supabase/tests/cleanup-worker.check.mjs` | 워커가 부르는 REST 경로의 끝자리 |
| `apps/web/tests/*.spec.ts` | Supabase의 HTTP 경로(`/auth/v1`, `/rest/v1/rpc`, `/storage/v1`)와 Realtime 소켓 프레임을 모의한다. 어댑터를 시험하는 테스트다 |
| `apps/web/playwright.e2e.config.ts`, `apps/web/e2e/*.spec.ts` | `supabase status`로 주소와 키를 읽고, 관리자 API로 가상 계정을 만들고, service role로 테이블을 직접 읽는다 |
| `scripts/verify.sh`, `.github/workflows/ci.yml` | Supabase CLI |
| `apps/web/tests/{crypto,docs,inbox-store,doc-geometry}.check.mjs` | 없음. 공급자와 무관하다 |
| `apps/web/tests/file-transport.check.mjs` | 업로드 경로가 어댑터를 거치므로 TUS 요청 형태를 전제한다 |

## `Backend`가 보장해야 하는 것

교체할 때 맞춰야 하는 것은 API 이름이 아니라 아래의 의미다. 오른쪽 열을 지키지 못하면 화면이 조용히 틀리게 동작한다.

| 메서드 | Supabase 어댑터가 쓰는 것 | 대체 구현이 보장해야 하는 것 |
|---|---|---|
| `rpc(name, args)` | PostgREST `POST /rest/v1/rpc/{name}` | 아래 16개 작업을 [계약](CONTRACTS.md)대로 수행한다. 실패는 던지지 않고 `error`로 돌려주며, 계약의 오류 이름(`ACCOUNT_CHANGED`, `REQUEST_CONFLICT`, `QUOTA_EXCEEDED`, `NOT_FOUND`, `UPLOAD_INCOMPLETE`, `COMPACTION_REQUIRED` 등)이 `error.message` 안에 그대로 들어 있어야 한다. 화면은 이 문자열로 분기한다 |
| `session()` | `auth.getSession()` | 현재 로그인한 계정의 ID와 이메일, 없으면 null. 토큰 갱신은 구현이 알아서 한다 |
| `signIn(email, password)` | `auth.signInWithPassword` | 자격 증명이 거절되면 false. 요청 자체가 실패할 때만 던진다. 주소창이나 링크의 토큰으로 로그인되는 경로가 없어야 한다 |
| `signOut(everywhere)` | `auth.signOut({ scope })` | 이 기기의 세션을 지운다. `everywhere`면 계정의 모든 세션을 서버에서 무효화한다. 못 하면 false |
| `onSession(listener)` | `auth.onAuthStateChange` | 구독 즉시 현재 세션으로 한 번, 이후 바뀔 때마다 부른다. 다른 탭의 로그아웃과 세션 만료도 null로 알려야 한다. 기기에 남긴 키를 지우는 일이 여기에 달려 있다 |
| `upload(objectKey, data, options)` | 6 MiB 이하는 Storage `POST`, 초과는 TUS | 객체를 **새로 만들기만** 한다. 같은 키가 있으면 실패한다. 호출자 본인의 pending 예약 키에만 쓸 수 있어야 한다. `options.state`로 끊긴 업로드를 이어 간다. `expectedUserId`와 다른 계정이 로그인돼 있으면 `AUTH_REQUIRED`로 멈춘다. 저장된 크기를 `finish_file`이 읽을 수 있어야 한다 |
| `download(objectKey)` | Storage 인증 다운로드 | 본인의 ready 항목 객체만 돌려준다. 삭제되거나 수명이 지난 항목은 즉시 거절한다. 바이트를 바꾸지 않는다 |
| `watch(table, column, value, …)` | Realtime `postgres_changes` | `inbox_versions`·`doc_versions` 한 행의 UPDATE를 알린다. 신호를 빠뜨려도 된다(화면은 연결 복귀·포커스·주기 조회로 따라잡는다). 다른 계정의 행은 절대 전달하지 않는다. 연결 상태를 `onStatus`로 알린다 |
| `relay(topic, …)` | Realtime Broadcast 비공개 채널 | 같은 topic을 연 기기끼리 메시지를 전달한다. 저장하지 않는다. `doc:{id}` topic은 그 문서의 소유자만 듣고 보낼 수 있다. 자기 메시지는 돌려주지 않는다. 연결되지 않은 동안의 `send`는 버린다 |

`rpc`의 16개 작업: `get_account_key`, `init_account_key`, `replace_account_key`, `send_text`, `begin_file`, `finish_file`, `list_items`, `get_item`, `delete_item`, `create_doc`, `list_docs`, `rename_doc`, `append_doc_update`, `get_doc_updates`, `compact_doc`, `delete_doc`. 정리 워커는 여기에 `expire_items`, `claim_file_cleanup`, `finish_file_cleanup`을 service role로 부른다.

서버는 평문을 받지 않는다. 대체 구현이 내용을 해석하거나 변환할 일은 없다. 반대로 서버가 반드시 해야 하는 일은 소유자 검사, 같은 요청의 중복 방지, 한도, 문서 변경분의 순번 부여다.

## 교체 경로 세 가지

공수는 한 사람이 이 저장소를 아는 상태에서의 추정이다.

### (가) Supabase 직접 운영 · 코드 변경 없음

같은 구성 요소를 내 서버에 띄운다. 바뀌는 것은 값과 운영이다. 절차는 [Supabase 직접 운영](SELF_HOSTING.md)에 있다.

1. 서버에 Supabase를 띄우고 HTTPS 주소를 붙인다.
2. 마이그레이션 19개를 적용한다.
3. 가입을 끄고 계정을 만든다.
4. 웹 빌드의 `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`를 새 값으로 바꾼다. CSP의 `connect-src`는 빌드가 이 주소에서 다시 만든다.
5. 정리 워커 함수를 올리고 스케줄을 켠다.
6. 실제 주소에서 종단 시나리오를 손으로 확인한다. `npm run test:e2e`는 로컬 CLI 스택을 전제하므로 그대로는 돌지 않는다.

공수: 설치와 확인에 하루 이상. 이후 운영이 계속 든다.

### (나) 다른 Postgres + 직접 만든 작은 API 서버 · 1주쯤

SQL의 대부분을 살린다. Supabase가 붙여 주던 네 가지를 직접 만든다.

1. **인증.** 비밀번호 로그인과 토큰 발급·검증·폐기. 검증한 사용자 ID를 트랜잭션의 세션 변수에 넣고, `auth.uid()`를 그 변수를 읽는 함수로 정의한다. `auth.users`에 해당하는 테이블을 둔다.
2. **RPC 창구.** 인증된 요청을 받아 `select public.{이름}(…)`을 `authenticated` 역할로 실행하고, 예외의 메시지를 `error.message`로 돌려주는 얇은 엔드포인트.
3. **객체 저장.** 만들기 전용 쓰기, 이어 올리기, 인증 다운로드. 쓰기 허가는 `can_upload_file(key)`, 읽기 허가는 지금의 `inbox_files_read` 정책과 같은 조건을 API 서버가 확인한다. `finish_file`과 정리 함수가 읽는 `storage.objects`의 `name`, `metadata->>'size'`, `created_at`을 같은 모양의 테이블이나 뷰로 제공한다.
4. **소켓 허브.** `watch`는 두 버전 테이블의 UPDATE를 소유자에게만 전달한다(LISTEN/NOTIFY 트리거로 충분하다). `relay`는 `can_use_doc_channel`로 참여를 허가하고 메시지를 그대로 중계한다.
5. SQL 수정: 역할 이름을 유지하면 grant 문은 그대로 둔다. 007·016의 정책과 012·015의 게시 문은 지우고 3·4번 구현으로 옮긴다. 009·011의 스케줄 함수는 외부 cron으로 바꾼다.
6. `apps/web/src/backend/`에 새 어댑터를 쓰고 `session.ts`에서 고른다. 정리 워커를 새 저장소 API에 맞춘다.
7. SQL 테스트의 사용자 준비 부분, Playwright 모의 스펙, e2e 설정을 새 공급자에 맞게 고친다.

공수: 서버와 어댑터에 3~4일, 테스트 이식과 검증에 2~3일. 보안이 걸린 부분(토큰, 객체 허가, 채널 허가)을 직접 책임지게 된다.

### (다) Postgres가 아닌 플랫폼 · 2주 이상

서버 로직을 다시 구현해야 한다. 마이그레이션의 함수들이 하는 일을 새 플랫폼의 서버 코드로 옮긴다: 소유자 검사, 요청 ID 중복 방지와 해시 비교, 행 잠금으로 직렬화한 확정·삭제·만료, 계정 한도, 문서 변경분 순번과 압축, 정리 대기열. 기준은 [계약](CONTRACTS.md)이고, `supabase/tests/*.sql`의 단정을 새 서버의 테스트로 다시 써야 같은 수준의 확신을 얻는다. 가장 비싼 경로이며, 그만한 이유가 있을 때만 택한다.

화면과 공용 모듈, 암호화, 문서 편집은 세 경로 모두에서 그대로다.

## 새 어댑터를 검증하는 방법

| 단계 | 무엇을 확인하나 | 새 공급자에서 |
|---|---|---|
| `npx tsc --noEmit -p apps/web` | 어댑터가 `Backend`를 구현하는지 | 그대로 |
| 공급자 무관 Node 검사(`crypto`, `docs`, `inbox-store`, `doc-geometry`) | 암호화, 병합, 목록 로직 | 그대로 |
| 계약 검사 `apps/web/tests/backend-contract.check.mjs`와 메모리 기준 구현 `apps/web/src/backend/memory.ts` | 어댑터가 위 표의 의미를 지키는지 | **추가 중**이다. 병렬 작업으로 작성하고 있으며, 이 문서를 쓰는 시점에는 존재와 통과를 확인하지 않았다 |
| `apps/web/tests/file-transport.check.mjs` | 암호문 업로드의 중단·재개 | 업로드 방식이 다르면 모의 부분을 다시 쓴다 |
| Playwright 모의 스펙 | 화면 흐름 | Supabase의 HTTP·소켓 형식을 모의하므로 모의 부분을 다시 쓴다. 단정(화면에 무엇이 보이는가)은 재사용한다 |
| e2e 스펙 | 실제 서버에서 두 기기 왕복, 서버에 평문 없음 | 계정 생성과 저장소 직접 조회가 공급자 전용이다. 시나리오와 단정은 재사용한다 |
| SQL 테스트 | 서버 로직 | (나)에서는 사용자 준비와 역할 전환만 고친다. (다)에서는 전부 다시 쓴다 |

## 남은 누수

경계 밖에 남아 있는 공급자 지식이다. 코드는 고치지 않았다.

| 위치 | 내용 | 제안 |
|---|---|---|
| `apps/web/src/backend/supabaseResumable.ts` | Supabase Storage의 TUS 경로(`/storage/v1/upload/resumable`), 버킷 이름 `inbox-files`, `x-upsert` 헤더가 어댑터 밖 파일에 있다 | `apps/web/src/backend/`로 옮기고 버킷 이름을 어댑터에서 넘긴다 |
| `packages/shared/src/inbox/files.ts`의 `FILE_BUCKET` | 공용 모듈에 버킷 이름 상수가 남아 있다. 어댑터와 워커도 같은 문자열을 따로 적는다 | 공용 모듈에서 지우고 어댑터 한 곳에 둔다 |
| `describeError`, `describeFileError`, `describeVaultError`, `DocsPanel.tsx`, `DocEditor.tsx`의 `'JWT'` | PostgREST·Auth가 내는 영어 메시지에 기대어 로그인 만료를 판별한다 | 어댑터가 `AUTH_REQUIRED`로 바꿔 돌려주게 하고 화면은 그 이름만 본다 |
| `describeFileError`의 `UPLOAD_HTTP_401/403/413` | HTTP 상태 코드가 오류 이름에 들어 있다. `resumable.ts`와 어댑터가 만든다 | 어댑터가 `AUTH_REQUIRED`, `FILE_TOO_LARGE`로 바꿔 던진다 |
| `finishFile`의 `UPLOAD_INCOMPLETE` 판별, 재시도 순서 | “확정을 먼저 시도하고 없으면 올린다”는 순서가 Storage의 덮어쓰기 금지 동작을 전제한다 | `upload`의 ‘만들기 전용’ 보장을 계약 검사에 넣는다 |
| 객체 키 형식 `owner_id/item_id` | SQL(`begin_file`)이 정하고 Storage 정책·정리 함수가 같은 문자열로 대조한다 | 키를 불투명 문자열로만 다루는 지금 방식을 유지하고, 형식을 바꿀 때 006·007·008을 함께 본다 |
| `apps/web/src/auth/session.ts`, `vite.config.js`, `playwright*.config.ts`의 `VITE_SUPABASE_*` | 환경 변수 이름에 공급자가 들어 있다 | `VITE_BACKEND_URL`, `VITE_BACKEND_PUBLIC_KEY`로 바꾼다. 배포 설정과 문서도 함께 |
| `apps/web/vite.config.js`의 CSP | 백엔드 출처 하나(http와 ws)만 `connect-src`에 넣는다. API와 소켓·저장소의 출처가 다른 공급자면 막힌다 | 출처 목록을 환경 변수로 받는다 |
| `DocEditor.tsx`의 `LIVE_MS = 70`, `POLL_MS`; `useInbox.ts`의 `POLL_MS` | 중계 주기가 공급자의 메시지 한도와 무관하게 고정이다. 70ms면 편집 중 초당 14개쯤 보낸다 | 어댑터가 권장 주기나 한도를 알려 주게 하거나 설정으로 뺀다 |
| `watch`의 `table`, `column` 인자 | 화면이 테이블과 열 이름을 안다 | `watchInbox(ownerId)`, `watchDoc(docId)`처럼 뜻으로 바꾼다 |
| `rpc`의 인자 이름(`p_request_id` 등) | PL/pgSQL 매개변수 이름이 공용 모듈에 있다 | (나)에서는 그대로 쓴다. (다)에서는 어댑터가 이름을 옮긴다 |
| `supabase/functions/cleanup-storage/index.ts` | 워커는 인터페이스 밖이다. REST 경로와 환경 변수 이름을 직접 쓴다 | 공급자마다 다시 쓴다. 로직(선점 → 삭제 → 결과 기록)은 짧다 |
| `apps/web/package.json` | `@supabase/supabase-js`가 앱의 의존성이다 | 어댑터를 지우는 날 함께 지운다 |

[아키텍처](ARCHITECTURE.md) · [데이터·API 계약](CONTRACTS.md) · [Supabase 직접 운영](SELF_HOSTING.md) · [배포 절차](DEPLOY.md)

## 이 문서 작성 뒤에 바뀐 것

아래 세 가지는 이후 정리해 더 이상 누수가 아니다. 위 본문에 예외나 누수로 적혀 있더라도 이 절이 우선한다.

- 이어 올리기(TUS) 코드는 `apps/web/src/backend/supabaseResumable.ts`로 옮겨 어댑터의 일부가 됐고, 버킷 이름은 어댑터가 넘긴다. `boundary.check.mjs`의 예외도 없앴다.
- 공용 모듈의 `FILE_BUCKET` 상수를 지웠다. 버킷 이름은 어댑터와 정리 워커에만 있다.
- 만료된 세션은 어댑터가 `AUTH_REQUIRED`로 바꿔 돌려준다. 화면의 `'JWT'` 문자열 비교는 남아 있지만 더 이상 필요하지 않다.

메모리 구현 `apps/web/src/backend/memory.ts`와 계약 시험 `apps/web/tests/backend-contract.check.mjs`는 추가됐고 `npm run check`에 들어 있다. 새 어댑터를 쓰면 이 시험을 그 어댑터로 돌리는 것이 첫 검증이다. 메모리 구현은 정리 대기열, 토큰 만료 시점, 채널 권한을 확인하는 시점을 실제 서버와 다르게 다루므로, 이 시험의 통과가 실제 서버와의 동등함을 뜻하지는 않는다.
