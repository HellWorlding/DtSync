# PR-09 · 열려 있는 상대 PC에 실시간 반영

| 상위 작업 | 선행 PR | 예상 변경량 | 상태 |
|---|---|---:|---|
| T4 | [PR-04](PR-04-text-roundtrip.md) | 약 560줄 | 코드·실제 Realtime 테스트 완료 · 실기기 확인 대기 |

## 사용자에게 생기는 변화

두 창이 켜져 있으면 상대 기기의 추가·삭제가 새로고침 없이 보이고, 연결을 되찾으면 현재 목록으로 복구된다.

## 변경할 코드

| 경로 | 담당 동작 | 줄 |
|---|---|---:|
| `supabase/migrations/20261212001000_publish_versions.sql` | `inbox_versions`만 Realtime으로 내보냄(본문 있는 items는 제외) | 12 |
| `apps/web/src/inbox/live.ts` | 구독 성립 후 조회, 변경 신호, 연결을 잃으면 보이는 동안 15초 폴링, 포커스·온라인 복귀 조회, 닫을 때 정리 | 118 |
| `apps/web/src/inbox/{useInbox.ts,Inbox.tsx}`, `App.tsx` | 늦게 온 오래된 응답 버리기, 이미 반영·요청한 revision 신호 건너뛰기, 계정별 구독 연결 | 45 |
| `apps/web/src/inbox/live-inbox.test.tsx` | 구독 전 저장분, 중복·역순 신호, 겹친 조회, 오프라인 중 추가·삭제, 계정 전환 | 210 |
| `apps/web/src/inbox/realtime.integration.test.ts`, `supabase/tests/live_publication.sql` | 실제 Realtime으로 같은 계정 다른 기기 신호, 다른 계정 차단 | 135 |

## 구현 계약

계정별 revision이 증가하면 첫 페이지를 다시 읽는다. 조회가 겹치면 오래된 응답을 버린다. 보이는 탭에서 연결 실패 시 15초마다 조회하고 구독 복구나 로그아웃 때 타이머를 정리한다.

## 완료 조건

- [x] 초기 조회와 구독 사이에 저장한 항목도 표시된다. 이벤트가 두 번 오거나 순서가 바뀌어도 최신 목록 한 벌만 남는다. (`live-inbox.test.tsx`)
- [x] 오프라인 기간 다른 기기에서 추가·삭제하고 재접속한다. 화면이 서버 목록과 같고 다른 계정 이벤트가 보이지 않는다. (`live-inbox.test.tsx`, CI `realtime.integration.test.ts`)
- [ ] 맥과 Windows 브라우저를 함께 열고 한쪽에서 보낸 항목이 다른 쪽에 새로고침 없이 뜨는지 실기기로 확인한다.

**리뷰에 남길 증거** · 저장 확정과 상대 화면 표시 시각의 측정 방법. CI `storage-integration`의 `[live-evidence]` 줄이 저장 응답에서 다른 기기 신호까지의 시간을 남긴다. 파일을 포함하는 최종 지연 측정은 PR-11에서 한다.

[전체 PR 기획서](README.md) · [인박스 API 계약](../CONTRACTS.md)
