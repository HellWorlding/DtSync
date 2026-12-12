# PR-10 · 검색·페이지 이동 중 목록 일관성

| 상위 작업 | 선행 PR | 예상 변경량 | 상태 |
|---|---|---:|---|
| T4 | [PR-05](PR-05-file-contract.md), [PR-09](PR-09-live-inbox.md) | 약 420줄 | 코드·SQL 테스트 완료 · 브라우저 확인 대기 |

## 사용자에게 생기는 변화

사용자가 기억나는 한글이나 파일명으로 항목을 찾아 다음 페이지까지 열 수 있다.

## 변경할 코드

| 경로 | 담당 동작 | 줄 |
|---|---|---:|
| `apps/web/src/inbox/{InboxSearch.tsx,InboxList.tsx,Inbox.tsx}` | 검색어 입력(250ms 뒤, 한글 조합 중에는 대기), 검색 지우기, 더 보기, 빈 검색 결과 | 75 |
| `apps/web/src/inbox/useInbox.ts`, `packages/shared/src/inbox/text.ts` | 검색별 커서, 요청 순서, 새 revision이면 붙이지 않고 첫 쪽부터 다시 읽기 | 75 |
| `apps/web/src/inbox/search-flow.test.tsx` | 35개 쪽 넘김, 한글·기호 검색, 늦은 응답, 더 보기 중 검색 변경·삭제 | 182 |
| `supabase/tests/search.sql` | 실제 list_items로 44개 중 한글·기호(%, _, 역슬래시)·파일 이름·대소문자·계정 격리, 10개씩 쪽 넘김 | 118 |

## 구현 계약

PR-03의 q·cursor·limit 계약을 사용한다. 검색어 변경과 새 revision은 과거 페이지를 비우고, 현재 검색 조건에서 결과를 다시 읽는다.

## 완료 조건

- [x] 31개 이상 자료에서 이름·제목·본문의 한글 부분 문자열과 기호를 찾는다. (`search.sql`)
- [x] 빠르게 검색어를 바꾸고 이전 응답을 늦게 도착시켜도 현재 검색만 표시된다. 페이지 추가 중 삭제 이벤트가 오면 없어진 행이 되살아나지 않는다. (`search-flow.test.tsx`)
- [ ] 재연결과 검색 변경이 겹치는 경우를 실제 브라우저에서 확인한다.

**리뷰에 남길 증거** · 재연결과 검색 변경이 겹치는 시나리오의 브라우저 검증 결과.

[전체 PR 기획서](README.md) · [인박스 API 계약](../CONTRACTS.md)
