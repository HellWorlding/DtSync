#!/usr/bin/env bash
# PR-17 동시 실행 검사: 같은 기기의 실행기 둘(또는 여럿)이 동시에 claim해도 한 시도만 실행권을 받는지 실제 연결로 확인한다.
# 로컬·CI 테스트 DB에만 쓰고 가상 사용자·가상 기기 비밀만 만든다.
# 사용법: DTSYNC_RACE_DB_URL=<로컬 테스트 DB 연결 문자열> bash supabase/tests/race/job_claim_race.sh
set -euo pipefail
: "${DTSYNC_RACE_DB_URL:?로컬 테스트 DB 연결 문자열을 DTSYNC_RACE_DB_URL로 넘긴다}"

new_uuid() { python3 -c 'import uuid; print(uuid.uuid4())'; }
psql_q() { psql "$DTSYNC_RACE_DB_URL" -v ON_ERROR_STOP=1 -qtAX "$@"; }

user_id=$(new_uuid)
device_id=$(new_uuid)
project_id=$(new_uuid)
secret="race-secret-$(new_uuid)"

psql_q -c "insert into auth.users (id, email) values ('$user_id', 'race-$user_id@example.test')" >/dev/null
psql_q -c "insert into public.agent_devices (id, owner_id, name, secret_hash)
  values ('$device_id', '$user_id', 'race', sha256(convert_to('$secret', 'UTF8')))" >/dev/null
psql_q -c "insert into public.agent_projects (id, owner_id, device_id, alias) values ('$project_id', '$user_id', '$device_id', 'race')" >/dev/null
psql_q -c "insert into public.agent_jobs (owner_id, request_id, device_id, project_id, provider, prompt, not_before)
  select '$user_id', gen_random_uuid(), '$device_id', '$project_id', 'claude', 'race ' || n, now() - interval '1 minute'
  from generate_series(1, 3) n" >/dev/null

RUNNER_TMP_FIRST=$(mktemp)
claim="set role anon; select coalesce(public.agent_claim_job('$device_id', '$secret', 60)->>'attempt_id', 'none')"

# 경우 1: 첫 claim이 실행권을 받고 2초 동안 커밋하지 않는다. 두 번째 claim은 기다렸다가 아무것도 받지 못해야 한다.
psql_q -c "begin" -c "$claim" -c "select pg_sleep(2)" -c "commit" >"$RUNNER_TMP_FIRST" 2>&1 &
holder=$!
sleep 0.5
started=$(date +%s%3N)
second=$(psql_q -c "$claim" | tail -n1)
waited=$(( $(date +%s%3N) - started ))
wait "$holder"
first=$(grep -E '^[0-9a-f-]{36}$|^none$' "$RUNNER_TMP_FIRST" | head -n1)
echo "[race-evidence] 붙든 claim=$first, 경쟁 claim=$second, 대기=${waited}ms"
[[ "$first" != none && -n "$first" && "$second" == none && "$waited" -ge 1000 ]] || { echo "경우 1 실패" >&2; exit 1; }

# 경우 2: 앞 시도를 끝낸 뒤 claim 다섯 개를 한꺼번에 보낸다. 실행권은 하나만 나가야 한다.
psql_q -c "update public.agent_job_attempts set status = 'failed', finished_at = now() where id = '$first'" \
  -c "update public.agent_jobs set status = 'failed', lease_expires_at = null, finished_at = now() where current_attempt_id = '$first'" >/dev/null
for i in 1 2 3 4 5; do
  psql_q -c "$claim" >"$RUNNER_TMP_FIRST.$i" 2>&1 &
done
wait
granted=$(cat "$RUNNER_TMP_FIRST".[1-5] | grep -cE '^[0-9a-f-]{36}$' || true)
active=$(psql_q -c "select count(*) from public.agent_jobs where device_id = '$device_id' and status in ('leased', 'running')")
echo "[race-evidence] 동시 claim 5개 중 실행권=$granted, 기기가 붙든 작업=$active"
[[ "$granted" == 1 && "$active" == 1 ]] || { echo "경우 2 실패" >&2; cat "$RUNNER_TMP_FIRST".[1-5] >&2; exit 1; }
rm -f "$RUNNER_TMP_FIRST" "$RUNNER_TMP_FIRST".[1-5]
echo "[race-evidence] 통과"
