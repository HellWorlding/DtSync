# 데이터 모델과 API 계약

웹과 확장이 같은 계약을 쓴다. 모든 시간은 UTC, 식별자는 UUID다. 공개 범위는 로그인한 소유자 한 명이며, 같은 계정의 모든 기기가 하나의 공용 인박스를 본다.

## 종단간 암호화

본문·제목·미리보기·기기 별칭·파일명·파일 형식·파일 바이트는 기기에서 암호화한 뒤 서버로 보낸다. 서버는 이 값을 읽거나 검색할 수 없다. 서버가 아는 것은 소유자, 항목 종류(text/file), 시각, 암호문 크기, 요청 ID, 항목 수다.

| 항목 | 규칙 |
|---|---|
| 계정 키 | 기기에서 만든 무작위 256비트 AES-GCM 키. 추출 불가로 가져와 사용한다 |
| 암호화 문구 | 로그인 비밀번호와 별개이며 12자 이상. NFKC로 정규화한 뒤 PBKDF2-SHA256(기본 600,000회, 허용 100,000~10,000,000회)으로 감싸는 키를 유도한다. 문구는 서버로 가지 않는다 |
| `account_keys` | `owner_id, salt, iterations, wrapped_key, created_at, updated_at`. 계정 키를 문구에서 유도한 키로 감싼 값만 저장한다. 처음 만든 기기의 값이 유지되고 덮어쓰지 않는다. 직접 조회 권한은 없고 RPC로만 읽는다 |
| 봉투 | `버전(1바이트) ‖ nonce(12) ‖ 암호문 ‖ 태그(16)`. 텍스트 열에는 Base64로, 파일은 그대로 Storage에 둔다. 평문보다 29바이트 크다 |
| 결합 문자열 | 추가 인증 데이터로 `dtsync:v1:{owner_id}:{request_id}:{meta\|body\|file}`를 쓴다. 서버가 한 항목의 암호문을 다른 항목인 것처럼 내주면 복호화가 실패한다. 계정 키 봉투는 `dtsync:v1:{owner_id}:account-key`다 |
| 기기에 남기기 | 선택했을 때만 추출 불가 키를 IndexedDB에 둔다. 로그아웃·세션 만료 시 지운다. 공용 PC에서는 선택하지 않는다 |

문구를 잊으면 기존 항목을 복구할 방법이 없다. 문구는 바꿀 수 있다. 계정 키는 그대로 두고, 기기가 현재 문구로 저장된 레코드를 풀어 같은 키를 새 문구와 새 salt로 다시 감싼다. 그래서 이전 항목은 그대로 열리고, 잠금 해제를 유지해 둔 기기는 계속 열려 있으며, 문구를 입력해 여는 기기는 새 문구가 필요하다. 이전 문구와 예전 `wrapped_key` 사본을 둘 다 가진 쪽은 여전히 키를 얻을 수 있으므로, 문구와 DB가 함께 유출된 경우의 대책은 아니다. 계정 키 자체를 바꾸는 키 교체는 구현하지 않았다. 암호화 문구는 로그인 비밀번호와 달라야 한다. 로그인 비밀번호는 인증 서버로 전송되므로 같은 값을 쓰면 서버 운영자에게 암호화가 무의미해진다. 웹앱 코드를 내려주는 호스팅이 변조되면 키가 노출될 수 있으므로 정적 호스팅 계정과 배포 권한도 신뢰 경계에 포함된다.

## 저장 모델

| 데이터 | 필드와 제약 |
|---|---|
| `items` | `id, owner_id, request_id, request_hash, kind, state, enc_meta, enc_body, object_key, expected_bytes, stored_bytes, created_at, ready_at, deleted_at`. 유일 키 (owner_id, request_id). kind는 text/file, state는 pending/ready/deleted |
| `enc_meta` | 모든 항목의 메타데이터 봉투. JSON `{title, preview, source_label}`, 파일은 `{name, media_type, size}`를 더한다. 제목은 첫 비어 있지 않은 줄의 80자, 미리보기는 본문 앞 200자를 기기에서 만든다. Base64 8,192자 이하 |
| `enc_body` | 텍스트 항목의 본문 봉투. 평문 128 KiB까지이며 Base64 174,804자 이하. 파일 항목은 null |
| 파일 | `object_key`는 서버가 만든 `owner_id/item_id`. `expected_bytes`는 암호문 크기로 29~20,971,584바이트(평문 20 MiB + 봉투)다 |
| 삭제 | deleted가 되는 모든 경로에서 트리거가 `enc_meta`, `enc_body`를 지운다. 파일의 `object_key`는 정리를 위해 남긴다 |
| `inbox_versions` | owner_id 기본 키, revision 단조 증가. ready 전환이나 ready 항목 삭제 시 같은 트랜잭션에서 1 증가한다. 이 테이블의 UPDATE만 Realtime에 게시한다 |
| 기기 설정 | 브라우저 프로필에 계정별 별칭 저장. 별칭은 `enc_meta` 안에만 들어간다 |

목록 인덱스는 (owner_id, ready_at DESC, id DESC)에 ready 행만 포함한다.

## 클라이언트 계약

DB 호출은 `POST /rest/v1/rpc/{함수명}`, 본문은 JSON이다. 클라이언트는 publishable key와 사용자 액세스 토큰을 전달한다. `p_expected_owner`는 화면에 고정된 계정 ID이며 서버는 인증 사용자와 다르면 `ACCOUNT_CHANGED`로 거절한다. 파일 버킷은 비공개 `inbox-files`다.

| 함수 또는 동작 | 입력 → 결과 | 보장할 동작 |
|---|---|---|
| `get_account_key` | 없음 → `{salt, iterations, wrapped_key}` 또는 null | null이면 아직 문구를 정한 기기가 없다 |
| `init_account_key` | p_salt, p_iterations, p_wrapped_key, p_expected_owner → 저장된 값 | 이미 있으면 기존 값을 그대로 돌려준다. 두 기기가 동시에 만들면 먼저 저장된 쪽을 둘 다 쓴다 |
| `replace_account_key` | p_old_wrapped_key, p_salt, p_iterations, p_wrapped_key, p_expected_owner → 저장된 값 | 행을 잠그고 저장된 `wrapped_key`가 `p_old_wrapped_key`와 같을 때만 교체한다. 다르면 `KEY_CHANGED_ELSEWHERE`, 레코드가 없으면 `NOT_FOUND`. 두 기기가 동시에 바꾸면 먼저 저장된 쪽만 남는다 |
| `send_text` | p_request_id, p_enc_meta, p_enc_body, p_expected_owner → id, state, revision | 봉투 형식과 크기만 검사한다. 빈 본문과 128 KiB 초과는 기기에서 먼저 막고, 서버는 `BODY_TOO_LARGE`·`INVALID_ENVELOPE`로 거절한다 |
| `begin_file` | p_request_id, p_enc_meta, p_expected_bytes, p_expected_owner → id, object_key, state | 암호문 크기 범위 검사, pending 예약 |
| Storage 업로드 | object_key, 암호문 바이트 → 저장 결과 | 본인의 pending 경로 생성만 허용. 덮어쓰기 금지. 6 MiB 이하는 HTTP 업로드, 초과는 같은 경로로 TUS 재개. 한 번 만든 암호문을 재시도에 그대로 쓴다 |
| `finish_file` | p_id → id, state, revision | 행 잠금 후 Storage가 기록한 실제 크기가 `expected_bytes`와 같은지 검사하고 ready 전환. 객체 누락 시 pending 유지. 중복 호출은 이미 확정된 상태 반환 |
| `list_items` | p_cursor?, p_limit?, p_with_body? → items[], next_cursor, revision | ready 항목만 최신순. 기본 30개, 상한 100개. 커서는 마지막 (ready_at, id). 행은 id, kind, request_id, enc_meta, ready_at, stored_bytes. `p_with_body`이면 Base64 44,000자 이하인 본문 봉투를 함께 준다 |
| `get_item` | p_id → enc_meta, enc_body 또는 object_key, request_id | 원문 전체 복사와 파일 다운로드에 쓴다 |
| `delete_item` | p_id → id, state | 행 잠금 후 deleted. 봉투를 즉시 지우고 Storage 읽기 권한을 닫는다. 동일 소유자의 중복 삭제는 성공 처리 |

검색은 서버에서 할 수 없다. 검색어가 있으면 기기가 `p_with_body`로 인박스 전체를 읽어 복호화하고 제목·파일명·본문에서 찾는다. 복호화한 목록은 revision이 바뀔 때까지 재사용한다. 검색어는 서버로 보내지 않는다. 약 32 KiB를 넘는 본문은 제목과 앞 200자로만 찾는다.

## 재시도와 정리

- 클라이언트가 같은 보내기를 재시도하면 같은 request_id와 **같은 봉투**를 보낸다. 서버는 봉투를 해시해 비교한다. 같은 키·같은 봉투는 기존 결과를 돌려주고, 다른 봉투는 `REQUEST_CONFLICT`로 거절한다. 다시 암호화하면 nonce가 달라 다른 요청이 되므로, 요청마다 봉투를 한 번만 만들어 보관한다.
- 업로드 응답만 유실되면 동일 id로 finish_file을 먼저 시도한다. 이미 존재하는 파일은 덮어쓰지 않는다. pending 등록 후 24시간이 지나면 정리 작업이 행을 잠그고 만료 처리한다. 정리와 확정이 경합하면 먼저 유효하게 끝난 전이만 허용한다.
- 정리 작업은 deleted 객체를 Storage API로 제거하고, 실패 시 같은 키로 재시도한다. 늦게 끝난 업로드로 생긴 고아 객체도 주기적으로 대조해 제거한다. 삭제 표식과 요청 키는 7일 보관 후 정리한다.
- 정리 워커 `cleanup-storage`는 전용 트리거 비밀값(`CLEANUP_TRIGGER_SECRET`, Vault의 `dtsync_cleanup_trigger_secret`)으로만 호출된다. 스케줄러와 DB에는 service role 키를 두지 않는다.
- Realtime에는 `inbox_versions`만 게시한다. 클라이언트는 자기 `owner_id` 행의 UPDATE를 구독하고, 받은 revision이 화면의 revision보다 클 때만 현재 조건의 첫 페이지를 다시 읽는다. 구독이 끊긴 동안에는 보이는 탭에서 15초마다 조회한다.
- 사용자용 오류는 인증 만료, 크기 초과, 업로드 미완료, 요청 충돌, 연결 실패, 문구 불일치, 복호화 실패를 구분한다. 다른 소유자의 ID와 없는 ID는 동일한 ‘찾을 수 없음’으로 응답한다. 이 기기의 키로 열 수 없는 항목은 목록에 표시하되 삭제만 허용한다.

## 악의적 입력에 대한 방어

서버와 웹앱은 받은 내용을 풀거나 해석하거나 실행하지 않는다. 파일은 암호문 그대로 저장하고 그대로 돌려준다.

| 위협 | 방어 |
|---|---|
| 압축 폭탄, 과대 입력 | 서버와 웹앱은 압축을 풀지 않고 미리보기·썸네일도 만들지 않는다. 항목당 텍스트 128 KiB·파일 20 MiB를 DB 제약과 버킷 한도로 이중 검사한다. 압축 파일을 받는 PC에서 푸는 일은 앱 밖이다 |
| 저장소 소진 | 계정당 살아 있는 항목 5,000개, 삭제 표식을 포함한 전체 행 20,000개, 끝나지 않은 업로드 20개, 객체 정리를 기다리는 삭제 파일 200개, 파일 합계 2 GiB, 문서 500개(삭제 표식 포함 2,000개). 넘으면 `QUOTA_EXCEEDED`. 같은 요청의 재시도는 한도에서도 기존 결과를 받는다. 한도는 신고한 크기 기준이라, 작게 신고하고 크게 올린 객체는 확정이 거절될 뿐 정리될 때까지 Storage에 남는다. 텍스트 본문 합계(최대 약 875 MB)와 문서 변경분 합계(문서당 약 8 MiB)에는 계정 단위 바이트 한도가 없다 |
| SQL 인젝션 | 모든 DB 접근은 매개변수를 받는 RPC이고 동적 SQL이 없다. 권한 상승 함수는 `search_path`를 비운다. 클라이언트는 테이블을 직접 쓰지 못한다 |
| 스크립트 주입 | 본문·제목·파일명은 텍스트로만 렌더링한다. HTML로 넣는 경로가 없다. CSP가 스크립트 출처를 자기 자신으로, 통신 대상을 자기 백엔드로 제한한다 |
| 내려받은 파일이 앱 안에서 실행 | 다운로드 Blob은 항상 `application/octet-stream`이다. 브라우저가 저장 대신 화면에 열더라도 HTML·SVG가 앱 출처에서 실행되지 않는다. PDF 보기만 `application/pdf`로 고정해 브라우저 PDF 뷰어에 넘긴다 |
| 파일명 조작 | 표시와 저장 전에 제어·제로폭·방향 전환 문자, 경로 구분자, 앞뒤의 점과 공백, Windows 예약 이름을 제거하고 NFC로 맞추며 200자로 자른다. 실행될 수 있는 확장자는 목록에 경고를 붙인다 |
| 다른 사이트의 프레임에 끼우기 | 프레임 안에서는 앱이 뜨지 않는다. 호스팅은 `frame-ancestors 'none'` 헤더도 보내야 한다 |

받은 PC에서 파일을 여는 일의 안전(백신, 매크로, 압축 해제)은 이 앱이 보장하지 않는다.

## 함께 고치는 문서

보내기 항목은 수정하지 않는다. 여러 기기가 동시에 고치는 내용은 별도의 문서로 둔다. 기기는 CRDT(Yjs)로 편집하고, 변경분을 암호화해 서버에 순서대로 쌓는다. 서버는 변경분을 읽거나 합치지 못하고 보관·전달만 한다. 글과 펜 획이 같은 통로를 쓴다.

| 항목 | 규칙 |
|---|---|
| 문서 키 | 문서마다 무작위 256비트 키. 계정 키로 감싸 `docs.enc_key`에 둔다. 나중에 문서 단위로 다른 사람과 나눌 수 있게 하기 위한 분리다 |
| 결합 문자열 | `dtsync:v1:{owner_id}:{doc_id}:{doc-key\|doc-meta\|doc-update}`. 다른 문서의 변경분을 끼워 넣으면 복호화가 실패하고, 기기는 그 문서의 불러오기를 멈춘다 |
| `create_doc` | p_id, p_enc_key, p_enc_meta, p_expected_owner. ID는 기기가 정한다. 같은 값의 재시도는 성공, 다른 키나 다른 소유자는 `REQUEST_CONFLICT`. 계정당 500개 |
| `append_doc_update` | p_id, p_enc_update → seq. 문서 행을 잠가 1씩 증가하는 순번을 준다. 변경분 하나는 256 KiB까지 |
| `get_doc_updates` | p_id, p_after_seq → enc_key, enc_meta, head_seq, updates[]. 순번 오름차순 |
| `compact_doc` | p_id, p_upto_seq, p_enc_snapshot. 그 순번까지의 변경분을 스냅샷 하나로 바꾼다. 이후 변경분은 남는다. 서버는 스냅샷을 검증할 수 없으므로 기기는 자신이 빠짐없이 적용한 순번까지만 압축한다. 스냅샷은 2 MiB까지 |
| 크기 한도 | 문서의 저장된 변경분이 약 8 MiB를 넘으면 `COMPACTION_REQUIRED`로 거절한다 |
| `rename_doc`, `delete_doc`, `list_docs` | 제목은 `enc_meta` 안에 있다. 삭제하면 키와 모든 변경분을 즉시 지운다 |
| `doc_versions` | doc_id, owner_id, head_seq. Realtime에 게시하는 유일한 문서 데이터다 |

문서에는 스냅샷이 하나만 있다. 가장 새 스냅샷보다 앞선 순번으로는 압축할 수 없다(`INVALID_SEQUENCE`).

문서 안의 구조는 기기끼리의 약속이며 서버는 모른다. Yjs 문서에 `body`(Y.Text, 글)와 `strokes`(Y.Array, 펜 획)가 있다. 획은 `{id, color, width, points}`이고 `points`는 문서 픽셀 좌표의 x, y를 이어 붙인 배열이다. 획은 그리기를 마칠 때 한 번에 추가하고, 지우개는 획 단위로 삭제한다. 굵기는 평균 필압에서 정한다.

글은 줄바꿈하지 않는 고정 줄 높이로 표시해 필기 위치가 기기마다 같은 줄에 놓이게 한다. ‘펜 숨기기’는 그 기기의 보기 설정일 뿐 동기화하지 않는다. 한글 조합 중에는 받은 변경을 화면에 적용하지 않고 조합이 끝난 뒤 합친다. 기기는 `doc_versions`의 UPDATE를 구독하고, 구독이 끊기면 5초마다 조회한다.

빠른 경로: 문서를 연 기기들은 Realtime Broadcast 채널 `doc:{doc_id}`로 변경을 서로에게 바로 중계한다. 이벤트 `u`는 Yjs 변경분, `ink`는 그리는 중인 획의 새 좌표(`{id, color, width, from, points, done}`)다. 둘 다 문서 키로 암호화하며 결합 문자열의 역할은 `doc-live`여서 저장된 변경분으로 재사용할 수 없다. 약 70ms마다 묶어 보낸다. 이 채널로 간 것은 저장되지 않는다. 저장은 여전히 `append_doc_update`이고, 중계가 빠지거나 채널이 닫혀 있어도 저장 경로만으로 같은 결과에 이른다. 채널은 비공개이며 `realtime.messages`의 정책이 `can_use_doc_channel`로 문서 소유자만 듣고 보내게 한다.

보기 전용과 확대(75·100·125·150·200%)도 ‘펜 숨기기’처럼 그 기기의 보기 설정이며 동기화하지 않는다. 확대는 글과 필기를 담은 페이지 전체를 한 번에 키우고, 획 좌표는 항상 확대 전 문서 픽셀로 저장한다. 보기 전용인 기기는 글·펜·지우개 입력을 받지 않지만 다른 기기의 변경과 그리는 중인 획은 계속 표시한다.

## 자동 삭제되는 항목

보내는 사람이 항목에 수명을 줄 수 있다. 10분(600초), 1시간(3600), 하루(86400) 중 하나이며 없으면 지울 때까지 남는다. 수명은 서버가 볼 수 있는 시각이고 내용은 계속 암호화돼 있다.

| 항목 | 규칙 |
|---|---|
| `send_text`, `begin_file` | 선택 인자 `p_expires_in_seconds`. 허용값 외에는 `INVALID_EXPIRY`. 요청 해시에 포함되므로 같은 request_id로 수명을 바꿔 재시도하면 `REQUEST_CONFLICT`다. 수명이 없으면 인자를 보내지 않는다 |
| 시작 시점 | 텍스트는 저장 시각부터, 파일은 `finish_file`로 확정된 시각부터 센다 |
| 읽기 | `list_items`와 `get_item`의 행에 `expires_at`이 있다. 수명이 지난 항목은 지워지기 전에도 이 함수들, 테이블 직접 조회, Storage 읽기 정책 어디에서도 반환되지 않는다 |
| `expire_items(p_limit)` | service role 전용. 수명이 지난 ready 항목을 삭제 상태로 바꾼다. 봉투 삭제, 계정당 한 번의 revision 증가, 파일 객체의 정리 대기열 진입은 `delete_item`과 같다. 정리 워커가 매 실행마다 먼저 호출한다 |
| 한계 | 스케줄러가 돌기 전까지 만료된 봉투는 숨겨질 뿐 DB에 남아 있다. 이미 복사했거나 내려받은 내용은 회수되지 않는다 |

## 이 설계가 막지 못하는 것

- **서버가 알게 되는 것.** 평문의 정확한 길이(암호문 − 29바이트), 제목과 미리보기를 합친 길이, 검색이 일어났다는 사실(전체 읽기 요청), 문서별 편집 시각과 약 70ms 단위 중계 프레임의 크기(타자·필기 리듬), 문서 수, IP 주소와 브라우저 정보.
- **서버가 들키지 않고 할 수 있는 것.** 항목이나 문서 변경분을 숨기기, 문서를 예전 스냅샷으로 되돌리기, 지운 항목의 사본을 되살리기, 순서와 시각을 바꾸기, 예전 제목이나 중계 프레임을 다시 보내기. 어느 것도 내용을 드러내지는 않는다. 결합 문자열은 소유자·항목(문서)·역할만 묶고 순번과 시각은 묶지 않는다.
- **문구 없이 세션만 훔친 쪽이 할 수 있는 것.** 내용을 읽거나 위조할 수는 없다. 항목과 문서를 전부 지울 수 있고, 문서에 열 수 없는 변경분을 끼워 넣어 그 문서를 열리지 않게 만들 수 있으며(기기는 해독 못 하는 변경분을 만나면 불러오기를 멈추고, 복구 화면은 아직 없다), 키가 없는 계정에 먼저 키를 등록해 주인을 막을 수 있고, 감싼 키를 받아 가 문구를 오프라인으로 추측할 수 있다. 대응은 ‘모든 기기 연결 끊기’와 긴 문구다.
- `create_doc`는 다른 계정이 쓰는 문서 ID에 `REQUEST_CONFLICT`를 돌려주므로 그 ID가 쓰이고 있다는 사실은 드러난다. ID는 무작위 UUID다.
