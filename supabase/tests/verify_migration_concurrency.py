#!/usr/bin/env python3
"""Verify existing-user migration and simultaneous sends in a disposable local DB."""

from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import re
import subprocess
import time
import uuid


CONTAINER = "supabase_db_dtsync"
PROJECT = Path(__file__).resolve().parents[2]
DATABASE = "dtsync_verify_" + uuid.uuid4().hex[:12]
USER_ID = str(uuid.uuid4())
REQUEST_ID = str(uuid.uuid4())
APP_NAME = "dtsync_test_" + uuid.uuid4().hex
# Synthetic envelopes: the server validates only their base64 shape.
META = "A" * 40
BODY = "B" * 40


def docker(*args, stdin=None):
    result = subprocess.run(
        ["docker", "exec", "-i", CONTAINER, *args],
        input=stdin, capture_output=True, text=True, timeout=60,
    )
    if result.returncode:
        raise RuntimeError(f"Docker command failed: {result.stderr.strip()}")
    return result.stdout


def sql(statement):
    return docker("psql", "-X", "-qAt", "-U", "postgres", "-d", DATABASE,
                  "-v", "ON_ERROR_STOP=1", stdin=statement)


def send(first):
    statement = f"""begin;
set local application_name = '{APP_NAME if first else APP_NAME + '_second'}';
set local request.jwt.claim.sub = '{USER_ID}';
set local role authenticated;
select public.send_text('{REQUEST_ID}', '{META}', '{BODY}', '{USER_ID}');
{'select pg_sleep(4);' if first else ''}
commit;
"""
    start = time.monotonic()
    result = sql(statement)
    return json.loads(next(line for line in result.splitlines() if line.startswith("{"))), time.monotonic() - start


def main():
    label = subprocess.run(
        ["docker", "inspect", "--format", '{{ index .Config.Labels "com.supabase.cli.project" }}', CONTAINER],
        capture_output=True, text=True, check=True, timeout=15,
    ).stdout.strip()
    if label != "dtsync":
        raise RuntimeError("Refusing to use a container without the dtsync project label")

    docker("createdb", "-U", "postgres", DATABASE)
    try:
        # Schema only: no auth.users rows or other application data are exported.
        auth_schema = docker("pg_dump", "-U", "postgres", "-d", "postgres",
                             "--schema-only", "--schema=auth", "--no-owner", "--no-acl", "--no-comments")
        # This project trigger is recreated by migration 001 and is not part of Supabase auth.
        auth_schema = "\n".join(
            line for line in auth_schema.splitlines()
            if not line.startswith("CREATE TRIGGER initialize_inbox_after_user_created ")
        )
        sql("create schema if not exists extensions; create extension if not exists pgcrypto with schema extensions;")
        sql(auth_schema)
        # Later migrations add a bucket and policies, so the Storage definitions are needed too.
        storage_schema = docker("pg_dump", "-U", "postgres", "-d", "postgres",
                                "--schema-only", "--schema=storage", "--no-owner", "--no-acl", "--no-comments")
        storage_schema = re.sub(r"^CREATE POLICY inbox_files_(?:insert|read)\b.*?;\n", "", storage_schema, flags=re.M | re.S)
        sql(storage_schema)
        sql("grant usage on schema auth, storage to anon, authenticated, service_role;")
        sql(f"insert into auth.users (id, email) values ('{USER_ID}', 'synthetic@example.test');")
        for path in sorted((PROJECT / "supabase" / "migrations").glob("*.sql")):
            sql(path.read_text(encoding="utf-8"))
        revision = sql(f"select revision from public.inbox_versions where owner_id = '{USER_ID}';").strip()
        if revision != "0":
            raise AssertionError(f"Existing user's initial revision was {revision!r}, expected 0")
        print("PASS: existing synthetic user was backfilled with revision 0")

        with ThreadPoolExecutor(max_workers=2) as pool:
            first_future = pool.submit(send, True)
            deadline = time.monotonic() + 20
            while time.monotonic() < deadline:
                if first_future.done():
                    first_future.result()
                    raise AssertionError("First request ended before the concurrent request started")
                sleeping = sql(f"select count(*) from pg_stat_activity where datname = current_database() and application_name = '{APP_NAME}' and wait_event = 'PgSleep';").strip()
                if sleeping == "1":
                    break
                time.sleep(0.1)
            else:
                raise AssertionError("First transaction did not reach the overlap point")
            second_future = pool.submit(send, False)
            first, _ = first_future.result()
            second, wait = second_future.result()
        if first != second or first["revision"] != 1 or wait < 0.5:
            raise AssertionError("Concurrent requests did not return the same result after waiting")
        counts = sql(f"select (select count(*) from public.items where owner_id = '{USER_ID}'), (select revision from public.inbox_versions where owner_id = '{USER_ID}');").strip()
        if counts != "1|1":
            raise AssertionError(f"Expected one item and revision 1, got {counts}")
        print("PASS: overlapping sends returned the same result, one item and revision 1")
    finally:
        docker("dropdb", "-U", "postgres", DATABASE)


if __name__ == "__main__":
    main()
