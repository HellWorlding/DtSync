# PR-15 · 서버에서 경량 모델로 설명 생성

| 상위 작업 | 선행 PR | 예상 변경량 | 상태 |
|---|---|---:|---|
| A1 | [PR-14](PR-14-summary-request.md) | 약 430줄 | 코드·테스트 완료 · 운영 설정·배포 대기 |

## 사용자에게 생기는 변화

한 줄 제목, 두 문장 이내 설명, 태그 최대 세 개를 인박스에서 읽는다.

## 변경할 코드

| 예정 경로 | 담당 동작 | 예상 줄 |
|---|---|---:|
| `supabase/functions/process-summary/{index.ts,provider.ts}` | 선점·모델 1종 호출·출력 검증·비용/실패 기록 | 175 |
| `supabase/migrations/012_summary_results.sql` | 서버 전용 완료 처리, 예산·재시도 상태, 정기 작업 호출 | 100 |
| `apps/web/src/inbox/SummaryAction.tsx`, `supabase/tests/summary_worker.test.ts` | 완료 결과 갱신·최종 UI 노출, 삭제·시간 초과 검증 | 155 |

## 구현 계약

실제 쓸 수 있는 경량 모델 한 종을 구성값으로 선택한다. 출력은 데이터로 파싱하고 원제목과 원문을 보존한다. 공급자에게 요청이 도달했는지 불명확하면 자동 재호출을 보류한다. 계정 예산을 검사하고 처리 결과를 입력 해시가 일치할 때만 기록한다.

## 완료 조건

- [x] 한국어 메모와 코드 각 한 건에 제목·요약·태그를 만들고 모델 ID·처리 시간·사용량을 기록한다.
- [x] 예산 소진·잘못된 출력·항목 삭제 후 응답·작업자 재시작을 시험한다. 기존 인박스 조회나 복사는 영향 없이 동작한다.

## 구현 메모 (2026-12-12)

- 실제 경로: `supabase/migrations/20261212001300_summary_worker.sql`, `supabase/functions/process-summary/{index.ts,process.ts,provider.ts}`, 테스트 `supabase/tests/summary_worker.sql`·`summary_schedule.sql`·`supabase/functions/process-summary/process.test.ts`.
- 모델은 코드에 적지 않는다. 함수 비밀 `SUMMARY_MODEL`에 경량 모델 ID를 넣고, `SUMMARY_EFFORT`는 선택이다. `ANTHROPIC_API_KEY`나 `SUMMARY_MODEL`이 없으면 함수는 작업을 선점하지 않고 503으로 끝나, 설정한 뒤 쌓인 작업이 그대로 처리된다.
- 처리 순서: pg_cron이 매분 `private.invoke_summary_worker()`를 부르고, 대기 작업이나 만료된 임대가 있을 때만 Vault의 `dtsync_project_url`·`dtsync_summary_secret`으로 함수를 호출한다. 함수는 `claim_summary_jobs`로 최대 5건을 임대(120초)하고, 호출마다 `private.summary_calls`에 한 줄을 남긴다.
- 출력은 구조화 출력(JSON 스키마)으로 받고 다시 검증한다. 제목은 한 줄 80자, 설명 400자, 태그 셋까지다. 원문은 `<text>` 안의 자료로만 넘기고, 시스템 지시로 원문 속 지시를 따르지 않게 한다.
- 재시도: 공급자가 처리하지 않았다고 분명히 알린 경우(429·529)만 자동으로 다시 대기시키고, 상한은 `private.summary_settings.max_auto_attempts`(기본 3)다. 시간 초과·연결 끊김·5xx는 공급자에 닿았는지 알 수 없으므로 `UNCERTAIN`/`TIMEOUT`으로 실패시키고 사용자가 다시 요청할 때만 재호출한다. SDK 자동 재시도는 끈다.
- 작업자가 임대 중 죽으면 다음 선점 때 `WORKER_LOST`로 실패 처리하고 그 호출을 `lost`로 남긴다. 늦게 돌아온 완료·실패는 호출 ID가 달라 무시된다.
- 결과는 작업이 running이고 호출 ID·입력 해시가 같고 항목이 같은 원문으로 ready일 때만 기록한다. 그 사이 항목이 지워지면 결과를 버리고 호출을 `discarded`로 남긴다.
- 예산: 계정별 하루(UTC 자정 기준) 호출 수 `private.summary_settings.daily_calls`(기본 20). 넘으면 `BUDGET_EXHAUSTED`로 실패시키고 공급자를 부르지 않는다. 호출 기록에 모델 ID·입출력 토큰·처리 시간이 남는다.
- 화면은 실패 코드를 문구로 바꿔 보인다(예산 소진, 응답 거부, 형식 오류, 연결 끊김). 기능 플래그 `VITE_SUMMARY_ENABLED`는 그대로다.
- 검증: pgTAP `summary_worker.sql`(plan 7)은 로컬 Postgres와 CI에서, `summary_schedule.sql`(plan 3)은 CI에서 돈다. vitest `process.test.ts` 11건, `summary.test.tsx` 7건. 변형 검사로 호출 ID 검사 제거(완료·실패), 만료 임대 처리 제거, 예산 검사 제거, 재시도 상한 제거, 모든 실패 재대기, 출력 검증 생략, 529 분류 제거, 잘린 응답 허용이 각각 테스트에 걸리는 것을 확인했다.
- 남은 일(운영): 함수 비밀 `ANTHROPIC_API_KEY`·`SUMMARY_MODEL`·`SUMMARY_SECRET`, Vault `dtsync_summary_secret`(같은 값), `supabase db push`, `process-summary` 배포, 웹 `VITE_SUMMARY_ENABLED=true`. 선정 모델과 요청당 비용은 실제 호출 뒤 이 문서에 적는다.

- 리뷰 반영(Codex): 처리기는 작업을 한 번에 여럿 선점하지 않고 처리 직전에 하나씩 선점한다(임대 120초 > 호출 제한 60초). 앞 호출이 길어져 뒤 작업 임대가 먼저 끝나 결과가 버려지는 일을 막는다. 새 작업은 60초 시간 예산 안에서만 받고, 공급자가 바쁘다고 하면 그 호출에서 멈춘다. 하루 예산은 계정 단위 트랜잭션 잠금 뒤에 세어, 처리기 둘이 같은 계정을 동시에 선점해도 남은 예산을 한 번만 쓴다(`supabase/tests/race/summary_budget_race.sh`, 잠금을 빼면 호출 2건으로 실패).

**리뷰에 남길 증거** · 선정 모델, 가상 원문의 품질과 요청당 비용. 자동 요약과 파일 분석은 별도 수요로 남긴다.

[전체 PR 기획서](README.md) · [후속 기능 설계](../ROADMAP.md)
