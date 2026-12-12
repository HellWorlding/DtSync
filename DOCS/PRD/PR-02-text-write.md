# PR-02 · 텍스트 한 건을 정확히 한 번 저장

| 상위 작업 | 선행 PR | 예상 변경량 | 상태 |
|---|---|---:|---|
| T1 | [PR-01](PR-01-web-session.md) | 약 435줄 | 초안 PR 열림 · 구현 예정 |

## 사용자에게 생기는 변화

같은 보내기를 재시도해도 인박스에는 원문 한 건이 남는다.

## 변경할 코드

| 예정 경로 | 담당 동작 | 예상 줄 |
|---|---|---:|
| `supabase/migrations/001_inbox.sql` | items·inbox_versions, 소유권 정책, 인덱스·기존 계정 초기화 | 145 |
| `supabase/migrations/002_send_text.sql` | send_text, 입력 해시, 중복 처리와 revision 갱신 | 155 |
| `supabase/tests/send_text.sql` | 계정 격리, 바이트 경계, 동일 요청의 동시성 | 135 |

## 구현 계약

send_text(request_id, source_label, body)는 id·state·revision을 돌려준다. 첫 비공백 줄에서 최대 80자를 제목으로 취하고 body는 보존한다. 파일 전용 열은 PR-05에서 확장한다. 세션 소유자와 고정 검색 경로로 RPC 권한을 제한한다.

## 완료 조건

- [ ] 한글·빈 줄·들여쓰기를 포함한 원문은 변형 없이 저장되고 128 KiB 정확히 일치하는 입력은 성공한다. 공백뿐이거나 1바이트 초과면 거절한다.
- [ ] 동시 요청 두 건에 같은 id가 반환되고 revision은 1만 증가한다. 같은 키의 다른 본문은 REQUEST_CONFLICT다. 비인증 쓰기와 직접 테이블 갱신은 거절된다.

**리뷰에 남길 증거** · SQL 마이그레이션을 빈 DB와 기존 인증 사용자가 있는 DB 양쪽에 적용한 결과.

[전체 PR 기획서](README.md) · [인박스 API 계약](../CONTRACTS.md)
