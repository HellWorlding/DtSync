# PR-04 · 맥과 Windows 사이 텍스트 왕복

| 상위 작업 | 선행 PR | 예상 변경량 | 상태 |
|---|---|---:|---|
| T2 | [PR-03](PR-03-inbox-read-delete.md) | 약 460줄 | 코드·테스트 완료 · 실기기 왕복 확인 대기 |

## 사용자에게 생기는 변화

맥에서 보낸 코드를 Windows 목록에서 복사하고, 편집한 내용을 맥으로 다시 보낸다. 첫 사용 가능한 시연이다.

## 변경할 코드

| 예정 경로 | 담당 동작 | 예상 줄 |
|---|---|---:|
| `packages/shared/src/inbox/text.ts` | send/list/get/delete 호출과 오류 매핑 | 80 |
| `apps/web/src/inbox/{TextComposer.tsx,useInbox.ts}` | 초안·요청 ID·전송 중·재시도·수동 갱신 | 155 |
| `apps/web/src/inbox/{InboxList.tsx,TextActions.tsx}`, `apps/web/src/App.tsx` | 최근 항목, 출처, 시간, 복사·삭제와 화면 연결 | 125 |
| `apps/web/src/inbox/text-flow.test.tsx` | 초안 유지·중복 클릭·복사 제한·계정 변경 | 100 |

## 구현 계약

보내기 한 건의 요청 ID는 재시도까지 유지한다. 실패한 초안을 사용자가 수정해 보내면 새 요청이다. 원문 복사는 get_item을 쓰고 브라우저 권한 거절 시 선택 가능한 원문을 표시한다.

## 완료 조건

- [ ] 맥 → Windows → 맥으로 한글과 여러 줄 코드를 수동 새로고침하며 보내고 들여쓰기·빈 줄을 비교한다.
- [ ] 응답 유실 후 재시도해도 목록에 한 건이다. 실패 상태에서 초안이 남고 다른 계정으로 바꾸면 사라진다.

**리뷰에 남길 증거** · 두 기기에서 실제로 붙여넣은 결과와 소요 공수. 실기기가 없으면 확인한 브라우저 프로필과 남은 실측을 구분한다.

[전체 PR 기획서](README.md) · [인박스 API 계약](../CONTRACTS.md)
