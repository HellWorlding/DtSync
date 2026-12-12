#!/usr/bin/env bash
# PR-23 동시 실행 검사: 같은 계정의 두 업로드가 동시에 예약해도 남은 저장 공간을 넘지 않고,
# 실패한 업로드의 예약을 돌려주면 다음 예약이 들어가는지 두 연결로 확인한다.
# 로컬·CI 테스트 DB에만 쓰고 가상 사용자·가상 파일 이름만 만든다. 넣은 계정 한도는 끝에 지운다.
# 사용법: DTSYNC_RACE_DB_URL=<로컬 테스트 DB 연결 문자열> bash supabase/tests/race/storage_quota_race.sh
set -euo pipefail
: "${DTSYNC_RACE_DB_URL:?로컬 테스트 DB 연결 문자열을 DTSYNC_RACE_DB_URL로 넘긴다}"

user_id=$(python3 -c 'import uuid; print(uuid.uuid4())')
psql_q() { psql "$DTSYNC_RACE_DB_URL" -v ON_ERROR_STOP=1 -qtAX "$@"; }
as_user="set role authenticated; select set_config('request.jwt.claim.sub', '$user_id', false); select set_config('request.jwt.claim.role', 'authenticated', false);"
holder_out=$(mktemp)
restore() { psql_q -c "delete from private.usage_limits where owner_id = '$user_id'" >/dev/null || true; rm -f "$holder_out"; }
trap restore EXIT

psql_q -c "insert into auth.users (id, email) values ('$user_id', 'race-$user_id@example.test')" >/dev/null
# 남은 공간을 파일 하나(600 B)만 들어가게 만든다.
psql_q -c "insert into private.usage_limits (owner_id, storage_bytes) values ('$user_id', 1000)" >/dev/null
reserve() { echo "$as_user select 'item=' || ((public.begin_file(gen_random_uuid(), '맥북', '가상 $1.bin', 600, null))->>'id')"; }

# 첫 업로드가 예약하고 2초 동안 커밋하지 않는다. 두 번째 업로드는 기다렸다가 한도 초과를 봐야 한다.
psql_q -c "begin" -c "$(reserve first)" -c "select pg_sleep(2)" -c "commit" >"$holder_out" 2>&1 &
holder=$!
sleep 0.5
second=$(psql_q -c "$(reserve second)" 2>&1 | grep -oE "STORAGE_LIMIT|^item=[0-9a-f-]{36}$" | head -n1 || true)
wait "$holder"
first=$(grep -E '^item=[0-9a-f-]{36}$' "$holder_out" | head -n1 | cut -d= -f2 || true)
pending=$(psql_q -c "select count(*) from public.items where owner_id = '$user_id' and state = 'pending'")
echo "[race-evidence] 첫 예약=${first:-none}, 경쟁 예약=$second, 남은 예약=$pending"
[[ -n "$first" && "$second" == *STORAGE_LIMIT* && "$pending" == 1 ]] || { echo "저장 한도 경합 실패" >&2; exit 1; }

# 첫 업로드가 실패해 예약을 돌려주면 같은 크기의 새 예약이 들어간다.
psql_q -c "$as_user select public.cancel_file('$first')" >/dev/null
retry=$(psql_q -c "$(reserve retry)" | grep -E '^item=' | cut -d= -f2 || true)
used=$(psql_q -c "$as_user select public.get_usage()->'storage'->>'used'" | tail -n1)
echo "[race-evidence] 돌려준 뒤 새 예약=${retry:-none}, 저장 사용량=${used}B"
[[ -n "$retry" && "$used" == 600 ]] || { echo "예약 회수 실패" >&2; exit 1; }
echo "[race-evidence] 통과"
