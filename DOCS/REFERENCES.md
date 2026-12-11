# 참고 사례와 설계에 반영한 점

| 프로젝트 | 원문에서 확인한 동작 | Autoshares에 적용할 결정 |
|---|---|---|
| PairDrop | 브라우저에서 파일·메시지를 전송하고 WebRTC와 WebSocket을 쓴다. [공식 저장소](https://github.com/schlagmichdoch/PairDrop) | 드롭과 붙여넣기를 같은 화면에 둔다. 오프라인인 상대 PC를 위해 서버에 완료된 원본을 보존한다 |
| LocalSend | 로컬 네트워크에서 근처 기기로 파일과 메시지를 보낸다. [공식 저장소](https://github.com/localsend/localsend) | 기기 이름을 눈에 띄게 표시한다. 개인 인박스에선 같은 계정의 기기가 자동으로 같은 목록을 보게 한다 |
| CopyQ | 클립보드 기록에서 항목을 찾고 다시 복사하며 단축키를 제공한다. [공식 저장소](https://github.com/hluk/CopyQ) | 최근 항목마다 복사 동작을 둔다. 서버에는 명시적으로 보낸 항목만 올린다 |
| Memos | 짧은 글과 Markdown을 개인 타임라인에 모으고 태그로 다시 찾는다. [공식 저장소](https://github.com/usememos/memos) | 제목 없이 입력하고 첫 줄과 시간으로 알아보게 한다. 폴더 지정은 전송 단계에서 생략한다 |
| ntfy | HTTP로 메시지를 발행하고 구독 기기에 알림을 보낸다. [공식 저장소](https://github.com/binwiederhier/ntfy) | 일정 발생과 기기 표시를 분리한다. 일정 내용은 개인 계정의 인증 경로로 전달한다 |
| WXT | 팝업과 background 작업자를 다른 진입점으로 구성한다. [공식 문서](https://wxt.dev/guide/essentials/entrypoints.html) | 팝업은 입력·최근 목록, 작업자는 단축키·알람을 담당한다. API 계약은 웹과 공유한다 |

이번 초안은 동작과 사용자 경험을 참고했다. 소스·아이콘을 실제로 재사용하는 작업에서 대상 버전과 라이선스를 확인한다. 공급자별 제약의 근거는 해당 결정을 설명하는 [아키텍처](ARCHITECTURE.md)와 [후속 기능](ROADMAP.md)에 연결했다.
