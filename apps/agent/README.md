# DTSync 실행기 (맥)

웹에 등록한 맥에서 예약 작업을 받을 로컬 실행기입니다. 기기 등록·프로젝트 폴더 선택(PR-16)과 예약 작업 실행(PR-18)을 합니다.

```sh
npm run build --workspace @dtsync/agent
node apps/agent/dist/cli.js pair ABCD-EFGH-JKMN --url https://<프로젝트>.supabase.co --key <publishable key>
node apps/agent/dist/cli.js project add ~/code/my-project --alias my-project
node apps/agent/dist/cli.js project list
node apps/agent/dist/cli.js run          # 작업을 기다리며 하나씩 실행 (Ctrl-C로 멈춤)
node apps/agent/dist/cli.js run --once   # 받을 작업이 있으면 한 건만
```

- 등록 코드는 웹의 ‘실행 기기’에서 만듭니다(10분, 한 번만).
- 기기 비밀은 macOS 키체인(`dtsync-agent` 항목)에, 기기 ID와 프로젝트 경로는 `~/Library/Application Support/DTSync Agent/config.json`(본인만 읽기)에 둡니다. `DTSYNC_AGENT_HOME`으로 폴더를 바꿀 수 있습니다.
- 서버에는 프로젝트 별칭만 올라갑니다. 서버가 보낸 프로젝트 ID는 이 맥에 등록된 것만 경로로 바뀝니다.
- `unpair`는 이 맥의 정보만 지웁니다. 서버에서 막으려면 웹에서 기기를 해지하세요.

## 작업 실행 (`run`)

- 맥에 공식 Claude Code CLI(`claude`)가 설치·로그인되어 있어야 합니다. 다른 경로는 `DTSYNC_CLAUDE_PATH`로 줍니다.
- 읽기 전용입니다. `Read`, `Grep`, `Glob` 도구만 허용하고 나머지는 묻지 않고 거절합니다. 프롬프트는 표준입력으로 넘깁니다.
- 작업 폴더는 `project add`로 등록한 폴더만 씁니다. 기본 30분이 넘으면 멈춥니다(`--timeout-minutes`).
- 웹에서 취소하면 다음 임대 갱신(기본 40초 안)에 멈춥니다. 맥이 잠들어 임대가 끝나면 그 작업은 다시 실행하지 않고 웹에서 ‘확인 필요’로 보입니다.
- 화면 로그에는 작업 ID와 상태만 나옵니다. 보내지 못한 결과는 설정 폴더의 `pending-results.json`(본인만 읽기)에 잠시 두었다가 다음 연결 때 보냅니다.
