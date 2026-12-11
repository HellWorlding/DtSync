# Claude Code 인수인계

@AGENTS.md

[현재 상태](DOCS/HANDOFF.md)에서 시작한다. 이번 설계 담당은 Astra다. 사용자가 후속 구현을 요청하면 [PR별 기획서](DOCS/PRD/README.md)에서 해당 PR 한 건의 변경 범위와 완료 조건을 따른다.

코드 작업에 들어가기 전 [데이터·API 계약](DOCS/CONTRACTS.md)을 읽는다. 도중에 사용량 제한 등으로 작업을 넘길 때는 마지막으로 성공한 검증과 다음 재현 단계를 인수인계에 쓴다. 기존 CLI 세션 ID 없이도 다른 에이전트가 이어갈 수 있도록 기록한다.
