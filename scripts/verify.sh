#!/usr/bin/env bash
# Runs every automated check in order and stops at the first failure.
# Needs Docker running. Uses only the local Supabase stack and synthetic data.
# `--keep-db` skips the local database reset (migrations must already be applied).
set -euo pipefail
cd "$(dirname "$0")/.."

step() { printf '\n=== %s ===\n' "$1"; }

step "Type check and build"
npm run build

step "Node checks (encryption, list, documents, file transfer, cleanup worker)"
npm run check

step "Local Supabase"
if ! supabase status >/dev/null 2>&1; then supabase start; fi
api=$(supabase status -o json 2>/dev/null | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).API_URL||''))")
case "$api" in
  http://127.0.0.1:*|http://localhost:*) ;;
  *) echo "Refusing to continue: Supabase is not the local stack ($api)"; exit 1 ;;
esac

# Auth settings are read when the stack starts. A stack started before invite-only
# sign-up was configured still refuses every sign-up, so it is restarted once.
publishable=$(supabase status -o json 2>/dev/null | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log(j.PUBLISHABLE_KEY||j.ANON_KEY||'')})")
if curl -fsS "$api/auth/v1/settings" -H "apikey: $publishable" | grep -q '"disable_signup":true'; then
  step "Restart the local stack to load the current auth settings"
  supabase stop
  supabase start
fi

if [ "${1:-}" != "--keep-db" ]; then
  step "Reset the local database and apply all migrations"
  supabase db reset
fi

step "SQL tests"
supabase test db

step "Database concurrency scripts"
python3 supabase/tests/verify_migration_concurrency.py
python3 supabase/tests/verify_finish_expiry_race.py

step "Browser tests with a mocked server"
npm test

step "End-to-end tests against the local stack"
npm run test:e2e

printf '\nAll checks passed.\n'
