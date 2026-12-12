#!/usr/bin/env bash
# PR-15 동시 실행 검사: 설명 처리기 둘이 같은 계정의 다른 작업을 동시에 선점해도 하루 예산을 넘지 않는지 두 연결로 확인한다.
# 로컬·CI 테스트 DB에만 쓰고 가상 사용자·가상 메모만 만든다. 바꾼 예산 설정은 끝에 되돌린다.
# 사용법: DTSYNC_RACE_DB_URL=<로컬 테스트 DB 연결 문자열> bash supabase/tests/race/summary_budget_race.sh
set -euo pipefail
: "${DTSYNC_RACE_DB_URL:?로컬 테스트 DB 연결 문자열을 DTSYNC_RACE_DB_URL로 넘긴다}"

user_id=$(python3 -c 'import uuid; print(uuid.uuid4())')
psql_q() { psql "$DTSYNC_RACE_DB_URL" -v ON_ERROR_STOP=1 -qtAX "$@"; }
as_user="set role authenticated; select set_config('request.jwt.claim.sub', '$user_id', false); select set_config('request.jwt.claim.role', 'authenticated', false);"
holder_out=$(mktemp)

previous=$(psql_q -c "select daily_calls from private.summary_settings")
restore() { psql_q -c "update private.summary_settings set daily_calls = $previous" >/dev/null; rm -f "$holder_out"; }
trap restore EXIT

psql_q -c "insert into auth.users (id, email) values ('$user_id', 'race-$user_id@example.test')" >/dev/null
for n in 1 2; do
  psql_q -c "$as_user" -c "select public.request_summary((public.send_text(gen_random_uuid(), '맥북', '가짜 메모 $n')->>'id')::uuid)" >/dev/null
done
# 이 계정에 남은 예산을 한 번으로 만든다. 다른 가상 계정의 호출은 세지 않는다.
psql_q -c "update private.summary_settings set daily_calls = 1" >/dev/null

others=$(psql_q -c "select count(*) from public.summary_jobs where status = 'queued' and owner_id <> '$user_id'")
[[ "$others" == 0 ]] || { echo "다른 계정의 대기 작업이 있어 검사할 수 없다" >&2; exit 1; }
claim="set role service_role; select coalesce((select job_id::text from public.claim_summary_jobs(1, 120)), 'none')"

# 첫 처리기가 작업 하나를 선점하고 2초 동안 커밋하지 않는다. 두 번째 처리기는 기다렸다가 예산 소진을 봐야 한다.
psql_q -c "begin" -c "$claim" -c "select pg_sleep(2)" -c "commit" >"$holder_out" 2>&1 &
holder=$!
sleep 0.5
second=$(psql_q -c "$claim" | tail -n1)
wait "$holder"
first=$(grep -E '^[0-9a-f-]{36}$|^none$' "$holder_out" | head -n1)
calls=$(psql_q -c "select count(*) from private.summary_calls where owner_id = '$user_id'")
exhausted=$(psql_q -c "select count(*) from public.summary_jobs where owner_id = '$user_id' and error_code = 'BUDGET_EXHAUSTED'")
echo "[race-evidence] 첫 선점=$first, 경쟁 선점=$second, 호출 기록=$calls, 예산 소진 작업=$exhausted"
[[ "$first" != none && -n "$first" && "$second" == none && "$calls" == 1 && "$exhausted" == 1 ]] || { echo "예산 경합 실패" >&2; exit 1; }
echo "[race-evidence] 통과"
