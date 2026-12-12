# PR-16 · 실행할 맥북과 프로젝트 등록

| 상위 작업 | 선행 PR | 예상 변경량 | 상태 |
|---|---|---:|---|
| Q1 | [PR-11](PR-11-personal-release.md) | 약 425줄 | 코드·테스트 완료 · 실제 맥 등록 확인 대기 |

## 사용자에게 생기는 변화

사용자가 작업을 맡길 맥 한 대와 로컬 프로젝트를 선택한다.

## 변경할 코드

| 예정 경로 | 담당 동작 | 예상 줄 |
|---|---|---:|
| `supabase/migrations/013_agent_devices.sql` | 소유자별 페어링 코드, 만료·단일 교환·해지 | 145 |
| `apps/agent/src/{pair.ts,projects.ts}` | 기기 자격증명 보관, 허용된 프로젝트 ID와 로컬 경로 매핑 | 145 |
| `apps/web/src/automation/Devices.tsx`, `apps/agent/tests/pair.test.ts` | 등록·해지 UI와 교환 경합·경로 검증 | 135 |

## 구현 계약

서버는 실행기 ID·사용자·프로젝트 별칭을 관리한다. 로컬 실행기는 보호된 저장소에 기기 자격증명을 두고 요청마다 검증받는다. 프로젝트 절대 경로와 CLI 로그인 정보는 실행기에 둔다.

## 완료 조건

- [x] 같은 코드를 동시에 교환하면 기기 한 대만 등록된다. 만료·다른 계정·해지된 자격증명은 사용할 수 없다.
- [x] 로컬 프로젝트 목록에는 등록된 경로만 나오고 서버를 통해 임의 경로를 지정할 수 없다.

## 구현 메모 (2026-12-12)

- 실제 경로: `supabase/migrations/20261212001400_agent_devices.sql`, `apps/agent/src/{api,config,secrets,pair,projects,cli}.ts`, `apps/web/src/automation/Devices.tsx`, `packages/shared/src/automation/devices.ts`. 테스트 `supabase/tests/agent_devices.sql`, `apps/agent/tests/agent.test.ts`, `apps/web/src/automation/devices.test.tsx`.
- 등록 코드: 웹(로그인 사용자)이 `create_agent_pairing_code()`로 만든다. 혼동 문자를 뺀 32자 알파벳 12자(60비트), 10분, 쓰지 않은 코드는 계정당 셋까지. 서버는 코드의 SHA-256만 둔다.
- 교환: 실행기가 공개 키(anon)로 `exchange_agent_pairing_code(code, name)`를 부른다. 코드 행을 `used_at is null` 조건의 update로 소모하므로 동시에 내도 한 요청만 기기를 만든다(로컬 Postgres에서 네 연결 동시 교환 → 1대). 응답의 기기 비밀(32바이트 16진수)은 이때만 나오고 서버는 SHA-256만 둔다.
- 기기 인증: 실행기 RPC(`agent_whoami`, `agent_add_project`, `agent_remove_project`)는 매번 기기 ID와 비밀을 받는다. 없는 기기·틀린 비밀·해지된 기기는 모두 `DEVICE_UNAUTHORIZED`다. 웹의 `revoke_agent_device`로 해지하면 바로 막힌다.
- 프로젝트: 서버에는 별칭(1~40자, `/`·`\`·제어 문자 불가, `.`으로 시작 불가)만 있다. 경로는 실행기 설정에만 있고, `resolveProject`는 로컬 설정에 있는 ID이면서 등록 때의 실제 경로가 그대로 폴더일 때만 경로를 돌려준다. 서버가 보낸 문자열을 경로로 해석하지 않는다. 루트·홈 폴더 전체와 같은 폴더 중복 등록은 거절한다.
- 비밀 보관: 맥은 키체인(`security -i`의 표준입력으로 넘겨 명령 인자에 남지 않게 함), 그 밖에서는 실행기 폴더의 0600 파일. 설정 폴더는 0700, 설정 파일은 0600이며 원자적으로 바꿔 쓴다.
- 웹 화면은 `VITE_AUTOMATION_ENABLED=true`일 때만 보인다(예약 실행이 완성될 때까지).
- 검증: pgTAP plan 6(로컬 통과), 실행기 vitest 13건, 웹 vitest 3건. 변형 검사로 코드 재사용, 만료 무시, 해지 무시, 별칭 검사 제거, 코드 수 제한 제거, 다른 계정 해지, 경로 바뀜 무시, 서버 문자열을 경로로 사용, 중복 폴더 허용, 비밀보다 설정을 먼저 저장이 각각 테스트에 걸리는 것을 확인했다.
- 리뷰 반영(Codex): ① CI에서 Supabase 기본 권한 때문에 anon이 코드 생성 함수를 부를 수 있었다 → 함수 권한을 public·anon·authenticated·service_role에서 모두 거둔 뒤 다시 준다. ② 실행기 명령 여러 개가 동시에 설정을 고치면 서로 덮어썼다 → `config.lock`(0600, pid 기록)으로 pair·unpair·project add·remove를 한 번에 하나만 돌리고, 죽은 pid나 2분 넘은 잠금은 넘겨받는다. 15초 안에 못 잡으면 `CONFIG_BUSY`로 알린다. 같은 폴더를 두 별칭으로 동시에 등록해도 하나만 서버에 간다. ③ 웹 기기 목록이 마운트 때만 읽혀 맥에서 등록해도 안 보였다 → 등록 코드를 보이는 동안 5초마다 다시 읽고, 새 맥이 보이면 코드를 내리고 알린다. 창으로 돌아올 때와 `목록 새로 고침` 버튼으로도 다시 읽는다. ④ 서버 등록 뒤 응답을 잃거나 설정 저장이 실패하면 서버에만 등록이 남아 다시 등록·삭제가 막혔다 → `project add`가 같은 별칭의 서버 전용 등록을 찾으면 새로 만들지 않고 이 폴더에 잇고, `project remove`는 서버에만 있는 등록도 ID·별칭으로 지운다. ⑤ 끝난 프로세스의 잠금을 여러 명령이 동시에 넘겨받으면 한 명령이 새 주인의 잠금까지 지워 둘이 함께 들어갈 수 있었다 → 잠금 파일은 내용을 채운 뒤 한 번에 만들고(pid와 일회용 표식), 낡은 잠금 회수와 해제는 짧은 보조 잠금(`config.lock.guard`) 안에서 내용을 다시 확인한 뒤에만 지운다. 6개 프로세스가 죽은 잠금을 동시에 넘겨받는 테스트를 8번 돌려 겹침이 없다. 실행기 vitest 18건, 웹 vitest 5건, 잠금·폴링·포커스·잇기·보조 잠금을 끈 변형은 각각 테스트에 걸린다.
- 남은 일(HK): 실제 맥에서 `pair`·`project add`·웹 해지 확인(키체인 저장은 실제 맥에서만 확인 가능), `supabase db push`.

**리뷰에 남길 증거** · 맥 한 대의 등록·해지 결과와 테스트 프로젝트 ID.

[전체 PR 기획서](README.md) · [후속 기능 설계](../ROADMAP.md)
