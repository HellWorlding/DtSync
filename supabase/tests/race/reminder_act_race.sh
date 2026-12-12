#!/usr/bin/env bash
# PR-20 동시 실행 검사: 같은 알람 발생 건에 완료·10분 연기를 여러 연결이 동시에 내도 한 동작만 확정되는지 실제 연결로 확인한다.
# 로컬·CI 테스트 DB에만 쓰고 가상 사용자·가상 설치 비밀만 만든다.
# 사용법: DTSYNC_RACE_DB_URL=<로컬 테스트 DB 연결 문자열> bash supabase/tests/race/reminder_act_race.sh
set -euo pipefail
: "${DTSYNC_RACE_DB_URL:?로컬 테스트 DB 연결 문자열을 DTSYNC_RACE_DB_URL로 넘긴다}"

new_uuid() { python3 -c 'import uuid; print(uuid.uuid4())'; }
psql_q() { psql "$DTSYNC_RACE_DB_URL" -v ON_ERROR_STOP=1 -qtAX "$@"; }

user_id=$(new_uuid)
target_id=$(new_uuid)
reminder_id=$(new_uuid)
occurrence_id=$(new_uuid)
secret=$(python3 -c 'import secrets; print(secrets.token_hex(32))')

psql_q -c "insert into auth.users (id, email) values ('$user_id', 'race-$user_id@example.test')" >/dev/null
psql_q -c "insert into public.reminder_targets (id, owner_id, name, secret_hash)
  values ('$target_id', '$user_id', 'race', sha256(convert_to('$secret', 'UTF8')))" >/dev/null
psql_q -c "insert into public.reminders (id, owner_id, request_id, target_id, title, kind, weekdays, local_time, time_zone)
  values ('$reminder_id', '$user_id', gen_random_uuid(), '$target_id', 'race', 'weekly', 127, '09:00', 'Asia/Seoul')" >/dev/null
psql_q -c "insert into public.reminder_occurrences (id, reminder_id, owner_id, target_id, scheduled_for, fire_at)
  values ('$occurrence_id', '$reminder_id', '$user_id', '$target_id', now() - interval '1 minute', now() - interval '1 minute')" >/dev/null

act() {
  psql_q -c "select set_config('request.jwt.claim.sub', '$user_id', false)" -c "set role authenticated" \
    -c "select public.reminder_act('$target_id', '$secret', '$occurrence_id', 1, '$1')->>'applied'" | tail -n1
}

TMP=$(mktemp -d)
for i in 1 2 3 4 5 6; do
  if (( i % 2 )); then action=done; else action=snooze; fi
  act "$action" >"$TMP/$i" 2>&1 &
done
wait
applied=$(cat "$TMP"/[1-6] | grep -c '^true$' || true)
refused=$(cat "$TMP"/[1-6] | grep -c '^false$' || true)
state=$(psql_q -c "select status || ' seq=' || fire_seq from public.reminder_occurrences where id = '$occurrence_id'")
echo "[race-evidence] 동시 요청 6개 중 확정=$applied, 바뀌지 않음=$refused, 발생 건=$state"
[[ "$applied" == 1 && "$refused" == 5 ]] || { echo "한 동작만 확정되지 않았다" >&2; cat "$TMP"/[1-6] >&2; exit 1; }
[[ "$state" == "done seq=1" || "$state" == "pending seq=2" ]] || { echo "발생 건 상태가 이상하다: $state" >&2; exit 1; }
rm -rf "$TMP"
echo "[race-evidence] 통과"
