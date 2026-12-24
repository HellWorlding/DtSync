# 로컬 데이터베이스 통합 검증

`supabase start`로 DTSync 로컬 스택을 시작한 뒤 저장소 루트에서 실행한다.

```sh
python3 supabase/tests/verify_migration_concurrency.py
```

Docker와 Python 3이 필요하다. 스크립트는 `supabase_db_dtsync`의 프로젝트 라벨을 확인한 뒤 무작위 이름의 임시 DB를 생성한다. 실행 중인 로컬 Supabase의 `auth` 스키마 **정의만** 복제하고 가상 사용자를 추가한 다음, 마이그레이션 적용 시 해당 사용자의 인박스 버전 초기화와 두 연결의 동시 전송 멱등성을 검증한다. 사용자 행을 복사하거나 기존 DB 내용을 변경하지 않는다. 임시 DB는 성공과 실패 시 모두 삭제한다. 프로세스가 강제 종료되면 `dtsync_verify_` 접두사의 임시 DB가 남을 수 있으므로 직접 확인 후 정리한다.

이 검증은 로컬 DB 동작을 확인하며 실제 비밀번호 로그인이나 두 기기 간 검증을 대신하지 않는다. `supabase/tests/*.sql`의 검증과 별도로 실행한다.

## 파일 테스트와 정리 작업 초안

`npm run check`는 Node 검사를 차례로 실행한다. `node apps/web/tests/crypto.check.mjs`는 암호화 문구·계정 키·봉투·기기 검색을 합성 데이터로 검증한다. `node apps/web/tests/inbox-store.check.mjs`는 검색 응답 역전, 중복·역순 변경 신호, 페이지 추가 중 삭제를 합성 응답으로 검증한다. `node apps/web/tests/file-transport.check.mjs`는 합성 데이터를 사용해 전송 중단·재개, 해시, 계정 전환과 응답 유실을 모의 검증한다. `node supabase/tests/cleanup-worker.check.mjs`는 전용 트리거 비밀값만 받아들이는지(service role 키로는 호출 불가)와 삭제 실패 후 재시도 기록을 모의 검증한다. `supabase test db`는 SQL 테스트를 실행한다. 실제 Storage API와 RLS, TUS 및 정리 경합은 격리된 Supabase에서 별도 검증해야 한다.

정리 스케줄은 자동으로 활성화되지 않는다. 실제 배포 전 워커와 SQL 경합 테스트를 완료하고 `pg_cron`, `pg_net`, Vault를 준비해야 한다. 스케줄러는 service role 키를 갖지 않는다. 관리자가 32자 이상의 무작위 값을 만들어 Edge Function 비밀 `CLEANUP_TRIGGER_SECRET`과 Vault의 `dtsync_cleanup_trigger_secret`에 같은 값으로 넣고, Vault에 `dtsync_project_url`도 구성한 다음 `public.enable_file_cleanup_schedule()`을 호출한다. 함수는 `verify_jwt = false`로 배포하며 이 값을 직접 비교한다. 비밀값을 저장소나 로그에 넣지 않는다. `pg_net` 요청 대기열에는 전송 전 인증 헤더가 일시적으로 들어가지만, 이 값이 새어도 할 수 있는 일은 멱등한 정리 실행을 한 번 더 시작하는 것뿐이다. service role 키는 Edge 런타임 안에서만 쓰인다. 현재 스케줄 등록과 배포는 수행하지 않았다.
