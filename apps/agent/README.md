# DTSync 실행기 (맥)

웹에 등록한 맥에서 예약 작업을 받을 로컬 실행기입니다. 이 단계(PR-16)는 기기 등록과 프로젝트 폴더 선택까지입니다. 작업 실행은 PR-17·PR-18에서 붙습니다.

```sh
npm run build --workspace @dtsync/agent
node apps/agent/dist/cli.js pair ABCD-EFGH-JKMN --url https://<프로젝트>.supabase.co --key <publishable key>
node apps/agent/dist/cli.js project add ~/code/my-project --alias my-project
node apps/agent/dist/cli.js project list
```

- 등록 코드는 웹의 ‘실행 기기’에서 만듭니다(10분, 한 번만).
- 기기 비밀은 macOS 키체인(`dtsync-agent` 항목)에, 기기 ID와 프로젝트 경로는 `~/Library/Application Support/DTSync Agent/config.json`(본인만 읽기)에 둡니다. `DTSYNC_AGENT_HOME`으로 폴더를 바꿀 수 있습니다.
- 서버에는 프로젝트 별칭만 올라갑니다. 서버가 보낸 프로젝트 ID는 이 맥에 등록된 것만 경로로 바뀝니다.
- `unpair`는 이 맥의 정보만 지웁니다. 서버에서 막으려면 웹에서 기기를 해지하세요.
