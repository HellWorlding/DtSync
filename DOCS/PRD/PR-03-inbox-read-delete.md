# PR-03 · 소유자의 목록·원문 조회와 삭제

| 상위 작업 | 선행 PR | 예상 변경량 | 상태 |
|---|---|---:|---|
| T1 · T4 검색 계약 | [PR-02](PR-02-text-write.md) | 약 445줄 | 초안 PR 열림 · 구현 예정 |

## 사용자에게 생기는 변화

사용자는 자기 항목을 최신순으로 찾고, 선택한 원문을 읽거나 지울 수 있다.

## 변경할 코드

| 예정 경로 | 담당 동작 | 예상 줄 |
|---|---|---:|
| `supabase/migrations/003_inbox_reads.sql` | list_items, get_item, 스냅샷 revision·검색·키셋 커서 | 160 |
| `supabase/migrations/004_delete_item.sql` | 잠금·삭제 표식·민감 필드 제거·버전 증가 | 85 |
| `packages/shared/src/inbox/types.ts` | 목록 행, 상세, 검색 페이지, 공통 오류 타입 | 65 |
| `supabase/tests/inbox_reads.sql` | 검색·페이징·다른 사용자·멱등 삭제 검증 | 135 |

## 구현 계약

list_items(q,cursor,limit)는 같은 스냅샷의 ready 행과 revision을 반환한다. 기본 30개, 최대 100개, 정렬 키는 (ready_at,id) 내림차순이다. get_item은 전체 본문을 반환한다. 삭제 이후 재전송이 삭제한 항목을 되살리지 않게 한다.

## 완료 조건

- [ ] 같은 시각의 항목 31개를 두 페이지로 읽어 누락·중복을 확인한다. 한글 부분 검색과 %, _ 문자 검색을 시도한다.
- [ ] A가 B 항목을 열거나 삭제한 응답은 없는 ID와 같다. 소유자의 삭제 재시도 후 revision이 두 번 증가하지 않고 기존 본문을 읽을 수 없다.

**리뷰에 남길 증거** · 원문과 미리보기가 다른 긴 샘플의 응답 예시, 계정 격리 테스트 결과.

[전체 PR 기획서](README.md) · [인박스 API 계약](../CONTRACTS.md)
