# PR-23 · 공개 가입용 저장·전송·AI 한도

| 상위 작업 | 선행 PR | 예상 변경량 | 상태 |
|---|---|---:|---|
| R1 후보 | [PR-11](PR-11-personal-release.md) | 약 420줄 | PR 열림 · 구현 완료, 리뷰 대기 |

## 사용자에게 생기는 변화

공개 서비스를 검토할 때 사용자별 사용량과 남은 허용량을 확인할 수 있다.

## 변경할 코드

| 예정 경로 | 담당 동작 | 예상 줄 |
|---|---|---:|
| `supabase/migrations/017_usage.sql` | 계정별 한도, 예약·확정·반납, 동시 요청 조정 | 150 |
| `supabase/functions/meter-download/index.ts`, `packages/shared/src/inbox/files.ts` | 인증 다운로드의 계량 경로와 기존 직접 접근 정책 조정 | 125 |
| `apps/web/src/account/Usage.tsx`, `supabase/tests/usage.sql` | 사용량 표시, 한도 경계·실패 복구 검증 | 145 |

## 구현 계약

개인 사용량을 측정해 단위와 한도를 정한다. 저장량은 pending 예약 후 확정·삭제에 맞춰 정산한다. 전송은 우회 가능한 직접 읽기 경로까지 점검한다. AI 공개 시 PR-15의 예산을 같은 계정 한도에 연결한다.

## 완료 조건

- [x] 두 동시 업로드가 잔여량을 초과하면 하나만 예약되고 실패 업로드의 예약량은 회수된다.
- [x] 다운로드·AI 한도 소진 시 이유를 표시한다. 이미 저장한 텍스트 조회, 파일 삭제, 사용량 확인은 가능하다.

## 구현 메모 (2026-12-12)

- 실제 경로: 마이그레이션 `supabase/migrations/20261212001900_usage.sql`(기획서의 `017_usage.sql`), pgTAP `supabase/tests/usage.sql`, 경합 `supabase/tests/race/storage_quota_race.sh`, 공용 `packages/shared/src/inbox/usage.ts`·`files.ts`, 웹 `apps/web/src/account/Usage.tsx`. Edge Function `meter-download`는 만들지 않았다(아래).
- 단위와 기본 한도: 저장 공간 1 GiB(텍스트 본문 바이트 + ready 파일 실제 크기 + pending 파일 예약 크기, 지운 항목은 빼고), 하루 받기 2 GiB, AI 설명은 PR-15의 하루 호출 수(기본 20회)를 그대로 보여 준다. 하루 경계는 PR-15와 같은 `date_trunc('day', now())`(호스팅 DB는 UTC 0시)이고 화면은 그 시각을 기기 시간대로 보인다. 기본값은 `private.usage_settings` 한 행, 계정별 예외는 `private.usage_limits`(서비스 권한 전용)에서 SQL로 고친다.
- 예약·확정·반납: `items`에 행을 넣는 모든 경로(send_text, begin_file)에 BEFORE INSERT 트리거를 걸어 계정 잠금(advisory lock) 아래에서 남은 공간을 검사한다. 넘으면 `STORAGE_LIMIT`(상세에 used·limit·requested). 같은 요청 키 재시도는 새 공간을 쓰지 않으므로 통과한다. 확정은 예약 크기와 실제 크기가 같아야 하므로(PR-05) 사용량이 변하지 않는다. 새 RPC `cancel_file(p_id)`는 pending만 deleted로 바꿔 공간을 돌려주고 PR-08 정리가 남은 조각을 치운다. 웹은 보내지 못한 파일을 ‘취소’하거나 다른 파일로 바꿀 때 부른다. 부르지 못해도 24시간 뒤 만료된다.
- 받기 계량: Edge Function 대신 `authorize_download(p_id)` RPC로 했다. 하루 바이트를 더하고 60초 허가(`private.download_grants`)를 만든다. Storage 읽기 정책(`private.can_read_file_object`)은 이제 ready에 더해 이 허가가 있어야 열리므로 객체 키만으로 직접 받는 우회가 막힌다. 허가가 살아 있는 동안 같은 파일을 다시 받아도 다시 세지 않는다. 한도를 넘으면 `DOWNLOAD_LIMIT`(상세에 resets_at). CI의 로컬 Supabase가 edge-runtime을 빼고 띄우므로 RPC 쪽이 CI에서 실제로 검증된다.
- 한도와 무관하게 되는 것: `get_usage`, 텍스트 목록·읽기(`list_items`·`get_item`), `delete_item`, `cancel_file`. pgTAP 5번이 한도 소진 뒤에도 이것들이 되는지 본다.
- 남은 위험: 허가가 열린 60초 안에 사용자가 Storage 서명 주소(`createSignedUrl`)를 길게 만들면 그 주소로는 계량 없이 여러 번 받을 수 있다. 공개 가입 전에는 읽기 정책을 없애고 서버 함수가 짧은 서명 주소만 내주는 방식으로 바꾸는 것을 검토한다. 허가 없는 서명 주소 생성은 통합 테스트에서 거절됨을 확인한다.
- 검증(시뮬레이션): pgTAP `usage.sql` 7/7, 고친 `file_access.sql` 6/6, 경합 스크립트 통과. 변형 검사로 삭제 항목 포함·재시도 예외 제거·경계값·허가 만료 무시·허가 중복 계산·ready 취소·받기 경계를 하나씩 바꾸면 pgTAP가 실패하고, 계정 잠금을 빼면 경합 스크립트가 실패한다. 웹 vitest 128건(사용량 5건, 파일 흐름 3건 추가). 웹 변형(낡은 응답 덮기, 바꿀 때·취소 때 반납 빼기, 받기 허가 빼기, 예약 ID 기록 빼기, 가득 참 경계)도 각각 실패한다.
- 남은 일(HK): 운영 DB 적용(`supabase db push`), 한도 값 결정, 실제 기기에서 받기 한도 메시지 확인.

**리뷰에 남길 증거** · 가상 계정 사용량 대조표. AI를 공개하는 경우 PR-15도 선행한다.

[전체 PR 기획서](README.md) · [후속 기능 설계](../ROADMAP.md)
