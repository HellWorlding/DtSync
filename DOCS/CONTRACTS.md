# 데이터 모델과 API 계약

웹과 확장이 같은 계약을 쓴다. 아래 이름은 구현 제안이며, 모든 시간은 UTC, 식별자는 UUID다. 공개 범위는 로그인한 소유자 한 명이다.

## 저장 모델

| 데이터 | 필드와 제약 |
|---|---|
| `items` | `id, owner_id, request_id, request_hash, kind, state, source_label, created_at, ready_at`. 기본 키 id, 유일 키 (owner_id, request_id). kind는 text/file. state는 pending/ready/deleted. 생성 시 기기 별칭을 복사한다 |
| 텍스트 항목의 열 | `body, title`. UTF-8 원문을 저장하고 제목은 첫 번째 비어 있지 않은 줄에서 최대 80자를 취한다. 텍스트와 URL·코드·Markdown을 같은 자료형으로 읽고 쓴다 |
| 파일 항목의 열 | `original_name, object_key, expected_bytes, stored_bytes, media_type`. 키는 서버가 생성한 owner_id/item_id. 객체 경로는 유일하고 원래 이름은 표시·다운로드용이다. 텍스트 열과 파일 열의 배타성은 DB 제약으로 보장한다 |
| `inbox_versions` | owner_id 기본 키, revision 단조 증가. 개인 계정 생성 시 0으로 초기화한다. ready 전환이나 ready 항목 삭제 시 같은 트랜잭션에서 1 증가한다. 이 테이블의 UPDATE만 구독한다 |
| 기기 설정 | 브라우저 프로필에 계정별 별칭 저장. 같은 OS의 PC도 다른 이름을 쓸 수 있다. 별칭이 없으면 source_label은 null로 저장하고 화면에는 기본 출처명을 표시한다. 초기에는 기기 테이블이나 수신자 관계가 필요하지 않다 |

목록 인덱스는 (owner_id, ready_at DESC, id DESC)에 ready 행만 포함한다. 검색은 소유자의 제목·파일명·본문에 매개변수화한 부분 일치를 적용한다. 검색어의 와일드카드는 일반 문자로 처리한다. 개인 데이터로 측정한 뒤 필요하면 검색 인덱스를 추가한다.

## 클라이언트 계약

DB 호출은 `POST /rest/v1/rpc/{함수명}`, 본문은 JSON이다. 클라이언트는 publishable key와 사용자 액세스 토큰을 전달한다. Storage는 같은 사용자 토큰으로 비공개 버킷에 접근한다. 아래 응답 필드는 웹·확장에서 사용할 공통 DTO다.

현재 텍스트 RPC의 실제 요청 필드는 `p_request_id, p_source_label, p_body`, 목록은 `p_q, p_cursor, p_limit`, 상세와 삭제는 `p_id`다. 파일 예약은 `p_request_id, p_source_label, p_original_name, p_expected_bytes, p_media_type`, 확정은 `p_id`다. 버킷 이름은 `inbox-files`이고 객체 경로는 `owner_id/item_id`다. 파일 항목의 get_item은 `original_name, object_key, media_type, stored_bytes`를 더 돌려준다. 아래 표는 필드의 의미를 간단히 표시한다.

| 함수 또는 동작 | 입력 → 결과 | 보장할 동작 |
|---|---|---|
| `send_text` | request_id, source_label, body → id, state, revision | 공백뿐인 입력 및 128 KiB 초과 거절. 검사는 원문을 변형하지 않는다 |
| `begin_file` | request_id, source_label, original_name, expected_bytes, media_type → id, object_key, state | 20 MiB 이하 검사, pending 예약. 버킷에도 같은 크기 제한 설정 |
| Storage 업로드 | object_key, 파일 바이트 → 저장 결과 | 본인의 pending 경로 생성만 허용. 덮어쓰기 금지. 작은 파일은 HTTP 업로드, 큰 파일은 같은 경로로 TUS 재개를 사용한다. [업로드 방식](https://supabase.com/docs/guides/storage/uploads/standard-uploads) · [재개·동시성](https://supabase.com/docs/guides/storage/uploads/resumable-uploads) |
| `finish_file` | id → id, state, revision | 행 잠금 후 Storage가 기록한 버킷·경로·실제 크기를 검사하고 ready 전환. 객체 누락 시 pending 유지. 중복 호출은 이미 확정된 상태 반환 |
| `list_items` | q?, cursor?, limit? → items[], next_cursor, revision | ready 항목만 최신순. 기본 30개, 상한 100개. 커서는 마지막 (ready_at, id). 같은 DB 스냅샷에서 revision을 읽는다. 검색 조건이 바뀌면 커서를 초기화한다 |
| `get_item` | id → 원문 또는 파일 메타데이터 | 목록의 짧은 미리보기와 별개로 원문 전체 복사. 파일은 비공개 Storage에서 인증 다운로드 후 원래 이름으로 저장 |
| `delete_item` | id → id, state | 행 잠금 후 deleted. 목록·본문·Storage 읽기 권한을 즉시 닫고 뒤에서 객체 삭제. 동일 소유자의 중복 삭제는 성공 처리 |
| `request_summary` | item_id → job_id, status, title, summary, tags, model_id, error_code | 소유자의 ready 텍스트만. 같은 원문(SHA-256)이면 기존 작업, 실패한 작업은 같은 작업을 queued로 되돌림. 다른 계정·삭제 항목은 NOT_FOUND, 파일은 SUMMARY_TEXT_ONLY |
| `get_summary` | item_id → 같은 작업 모양 또는 null | 지금 원문에 대한 작업만. 다른 계정에는 null |
| `claim_summary_jobs` (service_role) | limit 1..50, lease_seconds 30..900 → job_id, call_id, item_id, input_hash, body | 만료 임대를 WORKER_LOST로 정리한 뒤 대기 작업을 임대. 원문이 바뀌었거나 지워진 작업은 지움. 계정 하루 예산을 넘으면 BUDGET_EXHAUSTED |
| `complete_summary_job` (service_role) | job_id, call_id, input_hash, model_id, title, summary, tags, 사용량 → boolean | 같은 호출·같은 원문·ready 항목일 때만 기록. 아니면 false(결과 버림). 형식이 틀리면 INVALID_SUMMARY |
| `fail_summary_job` (service_role) | job_id, call_id, error_code, requeue, 사용량 → queued, failed, ignored | requeue는 자동 시도 상한 안에서만. 다른 호출의 보고는 ignored |
| `create_agent_pairing_code` | → code(XXXX-XXXX-XXXX), expires_at | 로그인 사용자. 10분, 한 번만, 쓰지 않은 코드 계정당 셋(TOO_MANY_CODES) |
| `exchange_agent_pairing_code` (anon) | code, name → device_id, device_secret | 코드는 한 번만 바뀐다. 틀림·만료·사용됨은 INVALID_CODE. 비밀은 이 응답에만 나온다 |
| `agent_whoami` · `agent_add_project` · `agent_remove_project` (anon) | device_id, secret, … → 기기와 프로젝트 별칭 | 매 호출 기기 비밀 검사. 없는 기기·틀린 비밀·해지는 DEVICE_UNAUTHORIZED. 별칭만 받고 경로는 받지 않는다 |
| `list_agent_devices` · `revoke_agent_device` | → 기기 목록 / 해지한 기기 | 본인 기기만. 해지는 여러 번 해도 같고, 다른 계정 기기는 NOT_FOUND |
| `schedule_agent_job` | request_id, device_id, project_id, provider(claude), prompt, not_before?, session_id? → 작업 | 본인·미해지 기기와 그 기기의 프로젝트만(DEVICE_NOT_FOUND, PROJECT_NOT_FOUND). 같은 request_id는 같은 작업. 진행 중 작업 계정당 100(TOO_MANY_JOBS) |
| `cancel_agent_job` · `resume_agent_job` · `list_agent_jobs` | job_id / job_id, not_before? / limit → 작업 | 시작 전 취소는 바로 canceled, 실행 중은 취소 요청만. 재개는 waiting_limit·needs_review·failed에서만(NOT_RESUMABLE). 목록은 최근 limit건(기본 50)에 더해 끝나지 않았거나 확인이 필요한 작업을 모두 돌려준다(PR-19) |
| `list_agent_job_attempts` | job_id → 시도 목록(attempt_no, status, device_name, leased_at, started_at, finished_at, error_code) | 본인 작업만(NOT_FOUND). 최근 시도부터. 프롬프트·결과 원문은 담지 않음. authenticated만 |
| `agent_claim_job` (anon) | device_id, secret, lease_seconds → job_id, attempt_id, project_id, provider, prompt, session_id, lease_expires_at 또는 null | 시각이 된 자기 기기 작업 하나. 이미 붙든 작업이 있으면 null. 만료 임대를 먼저 정리 |
| `agent_start_job` · `agent_renew_job` (anon) | device_id, secret, attempt_id, lease_seconds → lease_expires_at(, cancel_requested) | 지금 시도만. 시작 전 취소는 CANCELED, 오래된 시도는 STALE_ATTEMPT, 만료된 임대 갱신은 LEASE_EXPIRED. CLI는 시작 성공 뒤에만 부른다 |
| `agent_finish_job` (anon) | device_id, secret, attempt_id, outcome(succeeded·failed·limited·canceled), summary?, error_code?, retry_at? → 작업 | 같은 결과 재전송은 변화 없음, 다른 결과는 ALREADY_FINISHED. limited는 retry_at이 있으면 그 뒤 한 번 더, 없으면 재개 대기. 시작 전에는 failed·canceled만 |
| `register_reminder_target` · `list_reminder_targets` · `revoke_reminder_target` | name, secret(64자 16진) → id, name / 목록 / 해지 | 로그인 사용자. 비밀은 SHA-256만 저장. 같은 비밀은 같은 설치, 남의 비밀은 TARGET_UNAUTHORIZED. 계정당 10곳(TOO_MANY_TARGETS) |
| `create_reminder` · `list_reminders` · `delete_reminder` | request_id, target_id, title, kind(once·weekly), local_time(HH:MM), time_zone(IANA), once_date?, weekdays?(ISO 1–7), delivery?(notification·popup, 기본 notification) → 알람(delivery·next 포함) | 본인 설치만(TARGET_NOT_FOUND). 같은 request_id는 같은 알람. 지운 알람의 request_id로 다시 만들면 REMINDER_DELETED(지운 기록은 계정이 지워질 때까지 남음). 지난 일회는 PAST_TIME. 서머타임 중복은 앞 시각, 사라진 시각은 다음 유효 시각 |
| `reminder_target_due` | target_id, secret, horizon_minutes(1–10080) → 열린 발생 건(occurrence_id, fire_at, fire_seq, overdue, delivery …) | 로그인 사용자 + 설치 비밀. 지난 발생 뒤로 더 새 발생이 지났으면 앞의 것은 missed, 가장 최근 하나만 연다 |
| `reminder_act` | target_id, secret, occurrence_id, fire_seq, action(done·snooze) → applied, occurrence, next | fire_seq가 지금 값일 때만 확정(아니면 applied=false). 연기는 10분, 연기 시각 전 완료는 NOT_DUE. 다른 설치는 NOT_FOUND. next는 그 설치의 발생 건만 |
| `update_reminder` | reminder_id, target_id, title, kind, local_time, time_zone, once_date?, weekdays?, delivery → 알람(next 포함) | 본인 알람만(NOT_FOUND), 본인 설치만(TARGET_NOT_FOUND). 제목·delivery만 바꾸면 열린 발생 건 유지. 설치·규칙·시각·시간대를 바꾸면 열린 발생 건을 닫고(지났으면 missed) 새 다음 발생을 연다. 끝난 일회도 앞으로의 시각이면 다시 켬, 지난 시각은 PAST_TIME |
| `rename_reminder_target` | target_id, name(1–40자) → id, name | 본인 설치만(NOT_FOUND), INVALID_NAME |
| `get_usage` | → storage{used, limit}, download{used, limit, resets_at}, ai{used, limit, resets_at} | 로그인 사용자 본인 것만. 바이트 단위, AI는 호출 수. 한도를 다 써도 늘 된다 |
| `cancel_file` | id → id, state | 본인 파일만(NOT_FOUND). pending만 deleted로 바꿔 예약을 돌려준다. ready·deleted는 그대로 돌려준다 |
| `authorize_download` | id → id, expires_at, used, limit, counted | 본인 ready 파일만(NOT_FOUND). 하루 받기 바이트를 더하고 60초 받기 허가를 만든다. 허가가 남아 있으면 다시 세지 않는다(counted=false). 넘으면 DOWNLOAD_LIMIT |

확장 알람 표시(PR-22): 무엇을 띄울지는 언제나 `reminder_target_due`의 `overdue`로 정한다(PC 시계가 빨라도 일찍 띄우지 않음). 띄우고 닫는 일은 백그라운드 작업자만 한다. 저장 키 `dtsync.reminders.delivery` = {userId, shown[{occurrenceId, seq, title, scheduledFor, fireAt, timeZone, late, via(notification·popup), windowId(창으로 받는 알람의 창 또는 알림 본문을 눌러 연 창)}], permission, syncedAt, error(offline·revoked)}. 알림 ID와 발생별 `chrome.alarms` 이름은 `dtsync-reminder:<occurrence_id>:<fire_seq>`, 주기 동기화는 `dtsync-reminders-sync`(5분). 팝업·알람 창은 `reminder_act` 뒤 `chrome.runtime.sendMessage({type: 'dtsync-reminders-sync'})`로 정리를 요청한다. 알림 본문을 누르면 백그라운드가 그 건의 창을 열거나(이미 있으면 앞으로) 기록하고, 표시를 닫을 때 알림과 창을 함께 닫는다. 권한은 `alarms`·`notifications`를 더했다.

사용량 한도(PR-23): `items`에 새 행이 들어갈 때(send_text·begin_file) 계정 잠금 아래에서 저장량(텍스트 본문 바이트 + ready 실제 크기 + pending 예약 크기)을 검사해 넘으면 `STORAGE_LIMIT`을 낸다. 같은 요청 키 재시도는 검사하지 않는다. Storage 읽기는 ready이고 `authorize_download`가 만든 허가가 살아 있을 때만 열리므로, 파일을 받는 클라이언트는 언제나 `authorize_download` 뒤에 Storage에서 받는다(`packages/shared/src/inbox/files.ts`의 `downloadFile`). `STORAGE_LIMIT`·`DOWNLOAD_LIMIT` 오류의 PostgREST `details`는 JSON 문자열 {used, limit, requested, resets_at?}다. 기본 한도는 저장 1 GiB, 하루 받기 2 GiB이고, 하루 경계는 설명 예산과 같은 DB의 `date_trunc('day', now())`다.

확장 로그인은 별도 세션이다. 웹 `/extension/connect?redirect_uri=https://<확장ID>.chromiumapp.org/&challenge=<S256>&state=…`에서 사용자가 확인하면 `create_extension_link(p_challenge, p_redirect_uri)`가 2분짜리 코드를 돌려주고 웹은 `redirect_uri?code=…&state=…`로 보낸다. 확장은 `POST /functions/v1/extension-exchange {code, verifier, redirect_uri}`로 `token_hash`를 받아 `verifyOtp({token_hash, type: 'magiclink'})`로 세션을 만든다. 코드는 한 번만 쓰이며 verifier·리디렉션·요청 출처(`chrome-extension://<같은 ID>`)가 맞지 않으면 소모되고 `invalid_grant`다.

예를 들어 맥의 선택 영역에 `npm run dev`가 있을 때 다음 한 요청으로 보낸다.

```http
POST /rest/v1/rpc/send_text
Content-Type: application/json

{"p_request_id":"805610f0-ddc9-43bb-ad7c-9f4bcc08d6cd","p_source_label":"맥북","p_body":"npm run dev"}
```

성공 응답 예시는 `{"id":"fc420345-7f1a-4f24-90cb-0f44141fbd49","state":"ready","revision":18}`이다. Windows는 자신의 revision 변경을 수신하고 목록을 읽는다. 목록 행에는 id, kind, title, preview, source_label, ready_at, stored_bytes를 담는다. 복사 버튼은 get_item의 body를 사용한다.

## 재시도와 정리

- 클라이언트가 같은 보내기를 재시도하면 같은 request_id를 사용한다. 서버는 종류와 불변 입력을 해시해 비교한다. 같은 키·같은 입력은 기존 결과를 돌려주고, 다른 입력은 `REQUEST_CONFLICT`로 거절한다. 사용자가 의도적으로 한 번 더 보내면 새 키를 발급한다.
- 업로드 응답만 유실되면 동일 id로 finish_file을 먼저 시도한다. 이미 존재하는 파일은 덮어쓰지 않는다. pending 등록 후 24시간이 지나면 정리 작업이 행을 잠그고 만료 처리한다. 정리와 확정이 경합하면 먼저 유효하게 끝난 전이만 허용한다.
- 삭제 트랜잭션에서 본문·제목·원래 이름을 비운다. 정리 작업은 deleted 객체를 Storage API로 제거하고, 실패 시 같은 키로 재시도한다. 늦게 끝난 업로드로 생긴 고아 객체도 주기적으로 대조해 제거한다. 삭제 표식과 요청 키는 7일 보관 후 정리한다. 자동 재시도 유효 기간은 24시간이다.
- 정리 함수는 service_role만 실행한다: `cleanup_expire_pending`, `cleanup_claim_deleted`, `cleanup_complete`(storage.objects에 객체가 없는 키만 완료), `cleanup_fail`, `cleanup_scan_orphans`, `cleanup_purge_markers`. 만료한 행에 늦게 finish_file을 부르면 `state: "deleted"`를 돌려주고 되살리지 않는다. Edge Function `cleanup-storage`는 POST와 `Authorization: Bearer <CLEANUP_SECRET>`만 받고 처리한 건수만 돌려준다.
- 계정 삭제(PR-24): `erase_my_account()`는 10분 안에 로그인한 세션(JWT `amr` 시각)만 받고, 아니면 `REAUTH_REQUIRED`, 이미 지운 계정이면 `ACCOUNT_CLOSED`를 낸다. 성공하면 `{objects, requested_at}`를 돌려주고 `auth.users`와 그 계정의 모든 행이 cascade로 지워진다. 원본 키는 `private.erasure_objects`에 남고 `cleanup-storage`가 `cleanup_claim_erased`·`cleanup_fail_erased`·`cleanup_complete_erased`(storage.objects에 없는 키만 완료)로 지운 뒤 `cleanup_purge_erasures`가 30일 지난 의뢰 기록을 지운다. 네 함수는 service_role만 실행한다. 웹은 삭제 뒤 이 브라우저의 기기 이름과 이어 보내기 주소를 지우고 로그아웃한다.
- 탈퇴 장부(PR-25): 계정을 지울 때 `sha256('dtsync-erasure:' || 사용자 ID)`(소문자 16진 64자)만 `private.erasure_ledger`에 남는다. `export_erasure_ledger(p_since)`는 `(subject_hash, requested_at)`을 돌려주고, `replay_erasures(p_subject_hashes text[])`는 형식이 틀리면 `INVALID_LEDGER`(22023)를 내고, 아니면 해시를 장부에 다시 적고 일치하는 남은 계정을 같은 방식으로 지운 뒤 그 수를 돌려준다. 둘 다 service_role만 실행한다. 복구 절차는 `ops/restore-check.md`.
- 실시간 신호: 클라이언트는 `public.inbox_versions`의 자기 행(`owner_id=eq.<user id>`)을 Realtime으로 구독한다. 신호에는 revision만 있고 내용은 없다. revision이 화면에 반영한 값보다 크면 `list_items` 첫 페이지를 다시 읽는다. 구독이 성립한 직후에도 한 번 읽는다.
- 검색과 쪽: `list_items(p_q, p_cursor, p_limit)`의 q는 제목·파일 이름·본문의 부분 문자열이며 대소문자를 가리지 않고 기호를 문자 그대로 비교한다. 화면은 검색어를 바꾸거나 새 revision이 오면 지난 쪽을 비우고 첫 쪽부터 읽는다. 다음 쪽 응답의 revision이 화면과 다르면 붙이지 않고 첫 쪽부터 다시 읽는다.
- 서버 RPC 오류 메시지 코드: `UNAUTHENTICATED`, `REQUEST_ID_REQUIRED`, `EMPTY_BODY`, `BODY_TOO_LARGE`, `SOURCE_LABEL_TOO_LONG`, `REQUEST_CONFLICT`, `NOT_FOUND`, `INVALID_CURSOR`, `INVALID_LIMIT`, 파일용 `EMPTY_FILE_NAME`, `FILE_NAME_TOO_LONG`, `INVALID_FILE_SIZE`, `FILE_TOO_LARGE`, `INVALID_MEDIA_TYPE`, `FILE_SIZE_MISMATCH`, `UPLOAD_OWNER_MISMATCH`, 한도용 `STORAGE_LIMIT`, `DOWNLOAD_LIMIT`, 계정 삭제용 `REAUTH_REQUIRED`, `ACCOUNT_CLOSED`. 크기가 다른 객체는 덮어쓸 수 없으므로 클라이언트는 새 요청 키로 다시 예약한다. 삭제한 항목의 요청 키로 다시 보내면 send_text는 오류 없이 `state: "deleted"`를 돌려주고 항목을 되살리지 않는다. 클라이언트는 이를 `ITEM_DELETED`로 다룬다. 타입은 `packages/shared/src/inbox/types.ts`에 있다.
- 사용자용 오류는 인증 만료, 크기 초과, 업로드 미완료, 요청 충돌, 연결 실패를 구분한다. 다른 소유자의 ID와 없는 ID는 동일한 ‘찾을 수 없음’으로 응답한다. 사용자가 내용을 읽으려면 ready 소유자 정책을, 파일을 받으려면 여기에 더해 받기 허가(PR-23)를 통과해야 한다. 백업 보관 기간은 호스팅 결정 시 별도로 정하고, 계정 삭제 화면의 `BACKUP_RETENTION_DAYS`와 맞춘다.
