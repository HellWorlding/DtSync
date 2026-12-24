#!/usr/bin/env python3
"""Test PR-08 DB locking in a disposable database in dtsync.

Run: python3 supabase/tests/verify_finish_expiry_race.py
Requires the isolated stack to be running, Docker access, and every migration
in the current checkout. Exports only auth/storage schema definitions, never rows.
Storage objects are synthetic database metadata, not physical file bytes.
"""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import json
import re
import subprocess
import time
import uuid


CONTAINER = 'supabase_db_dtsync'
PROJECT = 'dtsync'
ROOT = Path(__file__).resolve().parents[2]
DB = 'dtsync_lock_verify_' + uuid.uuid4().hex[:12]
USER = str(uuid.uuid4())
# Synthetic metadata envelope and encrypted size; only their shape is validated.
META = 'A' * 40
SIZE = 32


def docker(*arguments, text=None):
    proc = subprocess.run(['docker', 'exec', '-i', CONTAINER, *arguments],
                          input=text, text=True, capture_output=True, timeout=45)
    if proc.returncode:
        raise RuntimeError('database test operation failed: ' + proc.stderr[-1000:])
    return proc.stdout


def sql(statement):
    return docker('psql', '-X', '-qAt', '-U', 'postgres', '-d', DB,
                  '-v', 'ON_ERROR_STOP=1', text=statement)


def wait_for_sleep(name, future):
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        if future.done():
            future.result()
            raise AssertionError('first transaction finished before overlap')
        count = sql(f"select count(*) from pg_stat_activity where datname = current_database() and application_name = '{name}' and wait_event = 'PgSleep';").strip()
        if count == '1':
            return
        time.sleep(.1)
    raise AssertionError('first transaction did not acquire the row lock')


def fixture():
    request = uuid.uuid4()
    out = sql(f"""set request.jwt.claim.sub = '{USER}';
set role authenticated;
select public.begin_file('{request}', '{META}', {SIZE}, '{USER}');""")
    item = json.loads(next(line for line in out.splitlines() if line.startswith('{')))
    item_id = uuid.UUID(item['id'])
    key = item['object_key']
    if key != f'{USER}/{item_id}' or item['state'] != 'pending':
        raise AssertionError('unexpected synthetic reservation')
    sql(f"""insert into storage.objects(bucket_id,name,metadata)
values ('inbox-files','{key}','{{"size":{SIZE}}}'::jsonb);
update public.items set created_at=now()-interval '25 hours' where id='{item_id}';""")
    return item_id, key


def main():
    info = subprocess.run(['docker', 'inspect', '--format',
                          '{{index .Config.Labels "com.supabase.cli.project"}}', CONTAINER],
                         text=True, capture_output=True, check=True, timeout=15)
    if info.stdout.strip() != PROJECT:
        raise RuntimeError('refusing a container outside dtsync')
    docker('createdb', '-U', 'postgres', DB)
    try:
        sql('create schema if not exists extensions; create extension if not exists pgcrypto with schema extensions;')
        for schema in ('auth', 'storage'):
            definition = docker('pg_dump', '-U', 'postgres', '-d', 'postgres', '--schema-only',
                                '--schema=' + schema, '--no-owner', '--no-acl', '--no-comments')
            # Project trigger/policies are installed afresh by migrations under test.
            definition = re.sub(r'^CREATE TRIGGER initialize_inbox_after_user_created .*?;\n', '', definition, flags=re.M)
            definition = re.sub(r'^CREATE POLICY inbox_files_(?:insert|read)\b.*?;\n', '', definition, flags=re.M | re.S)
            sql(definition)
        sql('grant usage on schema auth, storage to anon, authenticated, service_role; grant all on all tables in schema storage to authenticated, service_role;')
        migrations = sorted((ROOT / 'supabase' / 'migrations').glob('*.sql'))
        if not migrations:
            raise RuntimeError('no migrations found in this checkout')
        for migration in migrations:
            sql(migration.read_text(encoding='utf-8'))
        sql(f"insert into auth.users(id,email) values ('{USER}','{USER}@example.test');")

        # 1. finish_file owns the row; expiry uses SKIP LOCKED and must skip it.
        first_id, first_key = fixture()
        name1 = 'dtsync_finish_wins_' + uuid.uuid4().hex
        def finish_holding():
            return sql(f"""begin; set local application_name='{name1}';
set local request.jwt.claim.sub='{USER}'; set local role authenticated;
select public.finish_file('{first_id}'); select pg_sleep(4); commit;""")
        with ThreadPoolExecutor(max_workers=1) as pool:
            f = pool.submit(finish_holding)
            wait_for_sleep(name1, f)
            claim = sql(f"set role service_role; select count(*) from public.claim_file_cleanup(10) where object_key='{first_key}';").strip()
            if claim != '0':
                raise AssertionError('locked ready candidate was claimed for cleanup')
            f.result()
        result = sql(f"select state, exists(select 1 from storage.objects where bucket_id='inbox-files' and name='{first_key}'), exists(select 1 from public.file_cleanup_tasks where object_key='{first_key}') from public.items where id='{first_id}';").strip()
        if result != 'ready|t|f':
            raise AssertionError('finished file was not retained safely')
        print('PASS: finish first; expired-row SKIP LOCKED leaves ready object unclaimed')

        # 2. Expiry owns the row, then finish waits and must observe deleted state.
        second_id, second_key = fixture()
        name2 = 'dtsync_expiry_wins_' + uuid.uuid4().hex
        def expiry_holding():
            return sql(f"""begin; set local application_name='{name2}'; set local role service_role;
select count(*) from public.claim_file_cleanup(10) where object_key='{second_key}';
select pg_sleep(4); commit;""")
        with ThreadPoolExecutor(max_workers=1) as pool:
            f = pool.submit(expiry_holding)
            wait_for_sleep(name2, f)
            started = time.monotonic()
            sql(f"""set request.jwt.claim.sub='{USER}'; set role authenticated;
do $$ begin
  perform public.finish_file('{second_id}');
  raise exception 'expired item was incorrectly finalized';
exception when no_data_found then
  if sqlerrm <> 'NOT_FOUND' then raise; end if;
end $$;""")
            elapsed = time.monotonic() - started
            out = f.result()
        if elapsed < .5 or not any(line == '1' for line in out.splitlines()):
            raise AssertionError('finish did not wait for the expiry claim')
        status = sql(f"select state, exists(select 1 from public.file_cleanup_tasks where object_key='{second_key}') from public.items where id='{second_id}';").strip()
        if status != 'deleted|t':
            raise AssertionError('expired item did not remain deleted and queued')
        print('PASS: expiry first; concurrent finish waited and returned NOT_FOUND')
    finally:
        # Drops the dedicated database including the synthetic user and metadata.
        docker('dropdb', '-U', 'postgres', DB)
        print('PASS: disposable test database removed')


if __name__ == '__main__':
    main()
