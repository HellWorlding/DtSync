# PR-05 · 비공개 파일 예약과 저장 확정

| 상위 작업 | 선행 PR | 예상 변경량 | 상태 |
|---|---|---:|---|
| T3 | [PR-03](PR-03-inbox-read-delete.md) | 약 480줄 | 코드·SQL 테스트 완료 · 실제 Storage API 확인 대기 |

## 사용자에게 생기는 변화

소유자가 업로드를 완료한 파일만 다른 PC의 목록에 나타난다.

## 변경할 코드

| 예정 경로 | 담당 동작 | 예상 줄 |
|---|---|---:|
| `supabase/migrations/005_file_items.sql` | 파일 필드·배타 제약, 조회·검색·삭제 RPC의 파일 처리 | 110 |
| `supabase/migrations/006_file_upload.sql` | begin_file, finish_file, 요청 중복과 전이 잠금 | 150 |
| `supabase/migrations/007_storage_policies.sql` | 비공개 버킷, 크기 상한, pending 생성·ready 읽기 정책 | 80 |
| `supabase/tests/file_access.sql` | 경합·경로 소유자·크기·중복 확정 | 140 |

## 구현 계약

begin_file이 owner_id/item_id 경로를 배정한다. 소유자는 예약 경로에 새 객체를 생성한다. finish_file은 저장소가 기록한 위치와 실제 바이트 수를 검사해 ready로 바꾸고 revision을 증가시킨다. 삭제 표식은 정리에 쓸 객체 키를 유지한다.

## 완료 조건

- [ ] 잘못된 경로·다른 계정·이미 확정한 객체 덮어쓰기·20 MiB 초과·크기 불일치를 거절한다.
- [ ] 업로드 전 finish_file은 pending을 유지하고 업로드 후 두 번 호출하면 동일 결과다. 같은 이름의 다른 파일 두 개는 다른 키를 가진다. 삭제 직후 Storage 읽기를 거절한다.

**리뷰에 남길 증거** · 인증 사용자 A/B로 RPC와 Storage에 직접 요청한 결과.

[전체 PR 기획서](README.md) · [인박스 API 계약](../CONTRACTS.md)
