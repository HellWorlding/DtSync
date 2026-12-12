# 공개 전 복구 연습과 가입 검수 (PR-25)

외부 사용자를 받기 전에 소유자가 따라 할 절차와 기록 양식이다. 배포, 운영 DB 변경, 가입 공개는 소유자가 직접 한다.
키 값, 비밀번호, 실제 사용자 파일·해시는 여기에 적지 않는다. 연습에는 가상 계정과 가상 파일만 쓴다.

## 1. 환경별 가입 설정

| 환경 | 가입 | 계정을 만드는 방법 | 확인 방법 |
|---|---|---|---|
| 로컬·CI (`supabase start`) | 끔. `supabase/config.toml`의 `[auth] enable_signup = false` | 테스트가 서비스 키로 `auth.admin.createUser`를 부른다 | CI `storage-integration` |
| 운영(개인 사용) | 끔. 대시보드 Authentication > Sign In / Providers에서 "Allow new users to sign up"을 끈다 | 대시보드에서 관리자가 초대·생성 | 로그아웃한 브라우저에서 새 이메일로 가입이 막히는지 본다 |
| 공개 후보 | 소유자가 공개를 결정한 뒤에만 켠다. 켜기 전 이 문서의 3~5절을 스테이징에서 마친다 | 사용자가 직접 가입 | 아래 4절 e2e를 스테이징 주소로 다시 돌린다 |

웹 앱에는 아직 가입 화면이 없다. 공개를 결정하면 가입 화면과 이메일 확인 흐름이 별도 PR로 필요하다.

## 2. 무엇이 어디에 남는가

| 데이터 | 위치 | 복구 단위 |
|---|---|---|
| 계정, 항목 메타데이터, 사용량, 탈퇴 대기열 | Postgres(`auth`, `public`, `private`) | Supabase 일일 백업 또는 PITR |
| 파일 원본 | Storage 버킷 `inbox-files` | Supabase 백업에 **포함되지 않는다**. 별도 사본이 필요하다 |
| 탈퇴 장부(계정 ID의 SHA-256만) | `private.erasure_ledger` | DB와 함께 되돌아가므로 `export_erasure_ledger`로 따로 보관한다 |

## 3. 탈퇴 장부 보관

백업을 되돌리면 백업 뒤에 탈퇴한 계정이 되살아난다. 그래서 탈퇴할 때 `sha256('dtsync-erasure:' || 사용자 ID)`만 장부에 남기고, 복구한 뒤 다시 적용한다.

1. 정기적으로(백업 주기보다 짧게, 예: 매시간) 서비스 권한으로 `export_erasure_ledger(p_since)`를 불러 결과를 DB 백업과 다른 곳에 덧붙여 저장한다. 해시와 시각만 있으므로 계정을 직접 가리키지 않는다.
2. 복구한 뒤 보관한 해시 전체로 `replay_erasures(p_subject_hashes)`를 부른다. 되살아난 계정을 같은 방식으로 지우고 원본 키를 정리 대기열에 넣는다. 반환값은 다시 지운 계정 수다. 여러 번 불러도 같다.
3. `cleanup-storage`를 한 번 실행해 되살아난 원본을 지운다.

두 함수는 `service_role`만 실행한다. `replay_erasures`는 계정마다 해시를 계산하므로 사용자 수에 비례해 오래 걸린다.

## 4. 자동 검사(CI)

CI `storage-integration` 작업이 로컬 Supabase에서 다음을 돌린다. 운영 환경을 대신하지 않는다.

- `apps/web/e2e/public-account.spec.ts`: 두 계정의 격리(목록·단건 `NOT_FOUND`·Storage 받기·직접 조회·Realtime 이벤트), 0바이트 한도 계정의 업로드 거절(`STORAGE_LIMIT`), 화면에서 비밀번호를 다시 입력하고 계정 삭제, 재로그인 거절, 장부에 해시만 남는지. 로그의 `[e2e-evidence]` 줄.
- `apps/web/src/account/restore.integration.test.ts`: 백업을 뜬 뒤 한 계정이 탈퇴, DB 행과 파일을 백업 시점으로 되돌림, 장부 다시 적용, 정리 작업. 남은 계정의 파일 SHA-256 일치와 걸린 시간을 `[restore-evidence]` 줄에 남긴다.
- `supabase/tests/erasure_replay.sql`(pgTAP): 장부 형식, 복구 뒤 다시 적용, 멱등성, 권한.

## 5. 스테이징 복구 연습(소유자)

운영과 분리한 스테이징 프로젝트에서 한다. 운영 DB에 직접 하지 않는다.

1. 가상 계정 둘(A, B)을 만들고 각자 텍스트 하나와 가상 파일 하나를 보낸다. 파일의 SHA-256을 기록한다(`shasum -a 256`, Windows는 `certutil -hashfile 파일 SHA256`).
2. 백업 시점을 남긴다: 대시보드 Database > Backups에서 백업(또는 PITR 시각)을 확인하고, Storage 버킷을 별도 위치로 복사한다.
3. A로 로그인해 계정 삭제를 마친다. 장부를 내보내 보관한다.
4. 2의 백업으로 DB를 복구하고, 복사해 둔 파일을 버킷에 되돌린다. 시작·끝 시각을 잰다.
5. 장부를 `replay_erasures`로 다시 적용하고 `cleanup-storage`를 실행한다.
6. 확인: A로 로그인되지 않는다, A의 파일이 버킷에 없다, B로 로그인해 목록과 파일이 보이고 SHA-256이 1과 같다.

## 6. 기록표

| 날짜 | 환경 | 백업 방식(일일/PITR) | 백업 시점 | 복구 시간(DB) | 복구 시간(파일) | 장부 적용 수 | B 파일 해시 일치 | 허용한 데이터 손실 범위 | 메모 |
|---|---|---|---|---:|---:|---:|---|---|---|
| | | | | | | | | | |

허용한 데이터 손실 범위(RPO)와 복구 목표 시간(RTO)은 소유자가 정한다. 참고: 일일 백업이면 최대 하루 치 보낸 항목을 잃을 수 있고, 파일 사본 주기가 더 길면 그만큼 파일을 잃는다.

## 7. 공개 판단 자료(소유자가 채움)

| 항목 | 값 | 근거 |
|---|---|---|
| 한 달 개인 사용량(저장 GB, 받기 GB, 요청 수) | | 사용량 화면, Supabase Usage |
| 기능별 월 비용(DB, Storage, 대역폭, AI 설명) | | 요금제 표와 위 사용량 |
| 공개할 기능 범위 | | |
| 가입 방식과 한도 기본값 | | `private.usage_settings` |
| 백업 보존 기간과 `BACKUP_RETENTION_DAYS` 일치 여부 | | 요금제, `apps/web/src/account/erasurePolicy.ts` |
| 복구 연습 결과 | | 6절 |
| 공개 여부 결정 | | |
