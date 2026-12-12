#!/usr/bin/env bash
# PR-08 동시 실행 검사: 만료 작업(cleanup_expire_pending)과 finish_file이 같은 행을 두고 겨룰 때
# 먼저 잠근 쪽의 전이만 남는지 두 연결로 확인한다. 로컬·CI 테스트 DB에만 쓰고 가상 사용자만 만든다.
# 사용법: DTSYNC_RACE_DB_URL=<로컬 테스트 DB 연결 문자열> bash supabase/tests/race/cleanup_race.sh
set -euo pipefail
: "${DTSYNC_RACE_DB_URL:?로컬 테스트 DB 연결 문자열을 DTSYNC_RACE_DB_URL로 넘긴다}"

user_id=$(python3 -c 'import uuid; print(uuid.uuid4())')
psql_q() { psql "$DTSYNC_RACE_DB_URL" -v ON_ERROR_STOP=1 -qtAX "$@"; }
as_user="set role authenticated; select set_config('request.jwt.claim.sub', '$user_id', false); select set_config('request.jwt.claim.role', 'authenticated', false);"

psql_q -c "insert into auth.users (id, email) values ('$user_id', 'race-$user_id@example.test')" >/dev/null

reserve() {
  psql_q -c "$as_user" -c "select (r->>'id') || ' ' || (r->>'object_key') from public.begin_file(gen_random_uuid(), null, '$1.bin', 3, null) r" | tail -n1
}
read -r first_id first_key <<<"$(reserve finish-first)"
read -r second_id second_key <<<"$(reserve expire-first)"

# 두 파일 모두 실제로 올라간 상태(크기 3)이고, 예약은 24시간이 지났다.
psql_q -c "$as_user" -c "insert into storage.objects (bucket_id, name, owner_id, metadata) values
  ('inbox-files', '$first_key', '$user_id', '{\"size\": 3}'),
  ('inbox-files', '$second_key', '$user_id', '{\"size\": 3}')" >/dev/null

state_of() { psql_q -c "select state from public.items where id = '$1'"; }
age() { psql_q -c "update public.items set created_at = now() - interval '25 hours' where id = '$1'" >/dev/null; }

# 경우 1: finish_file이 먼저 행을 잠그고 3초 동안 커밋하지 않는다. 만료 작업은 남은 2초를 기다리지 않고 그 행을 건너뛰어야 한다.
age "$first_id"
psql_q -c "begin" -c "$as_user" -c "select public.finish_file('$first_id')" -c "select pg_sleep(3)" -c "commit" >/dev/null &
holder=$!
sleep 1
started=$(date +%s%3N)
expired=$(psql_q -c "set role service_role" -c "select public.cleanup_expire_pending()" | tail -n1)
waited=$(( $(date +%s%3N) - started ))
wait "$holder"
first_state=$(state_of "$first_id")
expired_after=$(psql_q -c "set role service_role" -c "select public.cleanup_expire_pending()" | tail -n1)
echo "[race-evidence] finish 먼저: 만료 건수=$expired, 만료 대기=${waited}ms, 확정 뒤 상태=$first_state, 재실행 만료 건수=$expired_after"
[[ "$expired" == 0 && "$waited" -lt 1500 && "$first_state" == ready && "$expired_after" == 0 ]] || { echo "경우 1 실패" >&2; exit 1; }

# 경우 2: 만료 작업이 먼저 행을 잠그고 3초 동안 커밋하지 않는다. finish_file은 기다렸다가 deleted를 돌려받아야 한다.
age "$second_id"
psql_q -c "begin" -c "set role service_role" -c "select public.cleanup_expire_pending()" -c "select pg_sleep(3)" -c "commit" >/dev/null &
holder=$!
sleep 1
started=$(date +%s%3N)
finished=$(psql_q -c "$as_user" -c "select public.finish_file('$second_id')->>'state'" | tail -n1)
waited=$(( $(date +%s%3N) - started ))
wait "$holder"
second_state=$(state_of "$second_id")
claimable=$(psql_q -c "set role service_role" -c "select count(*) from public.cleanup_claim_deleted(50) where object_key = '$second_key'" | tail -n1)
echo "[race-evidence] 만료 먼저: finish_file 응답=$finished, 확정 대기=${waited}ms, 최종 상태=$second_state, 정리 선점=$claimable"
[[ "$finished" == deleted && "$waited" -ge 1000 && "$second_state" == deleted && "$claimable" == 1 ]] || { echo "경우 2 실패" >&2; exit 1; }
echo "[race-evidence] 통과"
