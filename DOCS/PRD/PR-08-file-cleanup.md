# PR-08 · 만료 업로드와 삭제 파일 정리

| 상위 작업 | 선행 PR | 예상 변경량 | 상태 |
|---|---|---:|---|
| T3 | [PR-05](PR-05-file-contract.md) | 약 810줄 | 코드·SQL·경합 테스트 완료 · 운영 비밀 설정 대기 |

## 사용자에게 생기는 변화

버려진 업로드와 사용자가 지운 파일의 저장 비용이 계속 쌓이지 않는다.

## 변경할 코드

| 경로 | 담당 동작 | 줄 |
|---|---|---:|
| `supabase/migrations/20261212000800_cleanup.sql` | 정리 열, 만료 전이(SKIP LOCKED), 배치 선점·임대·지수 재시도, 완료 기록, 고아 대조·진행 위치, 표식 정리 | 232 |
| `supabase/migrations/20261212000900_schedule_cleanup.sql` | pg_cron 매시간 호출, Vault에서 주소·비밀을 읽고 없으면 건너뜀 | 34 |
| `supabase/functions/cleanup-storage/` | 비밀 확인 뒤 Storage API로 소량씩 삭제, 실패 키 보존, 결과 수만 응답(`cleanup.ts`, `index.ts`) | 126 |
| `supabase/functions/cleanup-storage/cleanup.test.ts` | 삭제 응답 유실·다음 실행 복구, 부분 실패, 고아 처리 | 137 |
| `supabase/tests/cleanup.sql`, `cleanup_schedule.sql` | 권한, 만료 범위, 선점·임대, 완료 조건, 고아·진행 위치, 표식 보존, 예약 | 228 |
| `supabase/tests/race/cleanup_race.sh` | 두 연결로 만료 작업과 finish_file 경합 확인(CI storage-integration) | 55 |

## 구현 계약

pending은 24시간 뒤에 만료시킨다. DB 전이와 파일 제거를 분리하며 제거에 실패한 키는 보존한다. 행 없는 객체도 유예 시간 뒤 재확인한다. 삭제 표식은 7일 이상 경과하고 정리 완료된 경우에 제거한다.

## 완료 조건

- [x] 만료 작업과 finish_file을 동시에 실행해 ready 파일이 지워지지 않는지 확인한다. (`cleanup_race.sh`: finish가 먼저 잠그면 만료는 기다리지 않고 건너뛰고 ready로 남는다. 만료가 먼저 잠그면 finish는 기다렸다가 deleted를 돌려받는다.)
- [x] Storage 삭제 응답 유실 뒤 재실행, 늦게 도착한 고아 객체와 장시간 실패하는 객체를 섞어도 남은 항목이 처리된다. (`cleanup.test.ts`, `cleanup.sql`)
- [ ] 운영 프로젝트에서 Vault 비밀과 함수 비밀 `CLEANUP_SECRET`을 넣고 첫 실행 결과 수를 확인한다. 소유자가 직접 한다.

**리뷰에 남길 증거** · 정리 전후의 가상 항목 수, 재실행 결과. 실제 사용자 버킷 대신 격리된 테스트 데이터를 쓴다.

[전체 PR 기획서](README.md) · [인박스 API 계약](../CONTRACTS.md)
