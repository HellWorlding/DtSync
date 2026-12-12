-- PR-15: 설명 처리기. 서버 함수(process-summary)만 작업을 선점·완료·실패로 기록한다.
-- 공급자 호출은 한 건마다 사용 기록(private.summary_calls)에 남기고, 계정별 하루 호출 수로 예산을 건다.
alter table public.summary_jobs
  add column current_call_id uuid,
  add column lease_until timestamptz,
  add column started_at timestamptz,
  add column input_tokens integer check (input_tokens is null or input_tokens >= 0),
  add column output_tokens integer check (output_tokens is null or output_tokens >= 0),
  add column latency_ms integer check (latency_ms is null or latency_ms >= 0),
  add constraint summary_jobs_error_code check (error_code is null or error_code ~ '^[A-Z_]{3,40}$');

-- 설정은 한 행. 운영에서 바꾸려면 SQL로 daily_calls를 고친다.
create table private.summary_settings (
  singleton boolean primary key default true check (singleton),
  daily_calls integer not null default 20 check (daily_calls between 0 and 1000),
  max_auto_attempts integer not null default 3 check (max_auto_attempts between 1 and 10)
);
insert into private.summary_settings default values;

-- 공급자 호출 한 건. 비용 계산과 하루 예산에 쓴다. 원문은 남기지 않는다.
create table private.summary_calls (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users (id) on delete cascade,
  job_id uuid references public.summary_jobs (id) on delete set null,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  outcome text not null default 'started'
    check (outcome in ('started', 'succeeded', 'discarded', 'failed', 'requeued', 'lost')),
  error_code text check (error_code is null or error_code ~ '^[A-Z_]{3,40}$'),
  model_id text,
  input_tokens integer check (input_tokens is null or input_tokens >= 0),
  output_tokens integer check (output_tokens is null or output_tokens >= 0),
  latency_ms integer check (latency_ms is null or latency_ms >= 0)
);
create index summary_calls_owner_day on private.summary_calls (owner_id, started_at);

-- 사용자가 다시 요청하면 자동 재시도 횟수와 이전 호출 표시를 지운다.
create or replace function public.request_summary(p_item_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  item public.items%rowtype;
  hash bytea;
  job public.summary_jobs%rowtype;
begin
  if actor is null then
    raise exception using errcode = '28000', message = 'UNAUTHENTICATED';
  end if;
  select * into item from public.items where id = p_item_id and owner_id = actor for share;
  if not found or item.state <> 'ready' then
    raise exception using errcode = 'P0002', message = 'NOT_FOUND';
  end if;
  if item.kind <> 'text' then
    raise exception using errcode = '22023', message = 'SUMMARY_TEXT_ONLY';
  end if;

  hash := sha256(convert_to(item.body, 'UTF8'));
  insert into public.summary_jobs (owner_id, item_id, input_hash)
  values (actor, item.id, hash)
  on conflict (item_id, input_hash) do nothing
  returning * into job;
  if not found then
    update public.summary_jobs
    set status = 'queued', error_code = null, attempts = 0, current_call_id = null, lease_until = null,
        updated_at = now(), finished_at = null
    where item_id = item.id and input_hash = hash and status = 'failed'
    returning * into job;
    if not found then
      select * into job from public.summary_jobs where item_id = item.id and input_hash = hash;
    end if;
  end if;
  return private.summary_json(job);
end;
$$;

-- 처리기가 부른다. 임대가 끝난 running은 호출이 공급자에 닿았는지 알 수 없으므로 자동 재호출하지 않고 실패로 둔다.
-- 대기 작업은 원문이 그대로이고 하루 예산이 남은 것만 running으로 바꾸고 호출 기록을 연다.
create function public.claim_summary_jobs(p_limit integer default 5, p_lease_seconds integer default 120)
returns table (job_id uuid, call_id uuid, item_id uuid, input_hash text, body text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  settings private.summary_settings%rowtype;
  job public.summary_jobs%rowtype;
  item public.items%rowtype;
  used integer;
  new_call uuid;
begin
  if p_limit is null or p_limit < 1 or p_limit > 50 or p_lease_seconds is null or p_lease_seconds < 30 or p_lease_seconds > 900 then
    raise exception using errcode = '22023', message = 'INVALID_CLAIM';
  end if;
  select * into settings from private.summary_settings;

  -- RETURNING은 바뀐 뒤 값을 주므로, 지우기 전의 호출 ID를 먼저 잡아 둔다.
  with stale as (
    select j.id, j.current_call_id from public.summary_jobs j
    where j.status = 'running' and j.lease_until < now()
    for update skip locked
  ), lost as (
    update public.summary_jobs j
    set status = 'failed', error_code = 'WORKER_LOST', current_call_id = null, lease_until = null,
        updated_at = now(), finished_at = now()
    from stale where j.id = stale.id
    returning stale.current_call_id
  )
  update private.summary_calls c set outcome = 'lost', finished_at = now()
  where c.id in (select current_call_id from lost) and c.outcome = 'started';

  for job in
    select * from public.summary_jobs where status = 'queued'
    order by requested_at, id
    limit p_limit
    for update skip locked
  loop
    select * into item from public.items i where i.id = job.item_id for share;
    if not found or item.state <> 'ready' or item.kind <> 'text'
       or sha256(convert_to(item.body, 'UTF8')) <> job.input_hash then
      delete from public.summary_jobs where id = job.id;
      continue;
    end if;

    -- 계정 단위 잠금. 두 처리기가 같은 계정의 다른 작업을 동시에 잡아도 남은 예산을 한 번만 쓴다.
    perform pg_advisory_xact_lock(hashtextextended('dtsync-summary-budget:' || job.owner_id::text, 0));
    select count(*) into used from private.summary_calls
    where owner_id = job.owner_id and started_at >= date_trunc('day', now());
    if used >= settings.daily_calls then
      update public.summary_jobs
      set status = 'failed', error_code = 'BUDGET_EXHAUSTED', updated_at = now(), finished_at = now()
      where id = job.id;
      continue;
    end if;

    insert into private.summary_calls (owner_id, job_id) values (job.owner_id, job.id) returning id into new_call;
    update public.summary_jobs
    set status = 'running', attempts = attempts + 1, current_call_id = new_call,
        lease_until = now() + make_interval(secs => p_lease_seconds), started_at = now(), updated_at = now()
    where id = job.id;

    job_id := job.id;
    call_id := new_call;
    item_id := job.item_id;
    input_hash := encode(job.input_hash, 'hex');
    body := item.body;
    return next;
  end loop;
end;
$$;

-- 결과는 지금 호출이 이 작업의 현재 호출이고, 원문 해시가 그대로이며, 항목이 남아 있을 때만 기록한다.
-- 기록하지 못하면(삭제·재요청·임대 만료 뒤 늦은 응답) false를 돌려주고 호출은 discarded로 남긴다.
create function public.complete_summary_job(
  p_job_id uuid, p_call_id uuid, p_input_hash text, p_model_id text,
  p_title text, p_summary text, p_tags text[],
  p_input_tokens integer, p_output_tokens integer, p_latency_ms integer)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  recorded boolean;
begin
  if p_model_id is null or btrim(p_model_id) = '' or char_length(p_model_id) > 100
     or p_title is null or btrim(p_title) = '' or p_title ~ '[\r\n]'
     or p_summary is null or btrim(p_summary) = ''
     or coalesce(cardinality(p_tags), 0) > 3
     or exists (select 1 from unnest(coalesce(p_tags, '{}')) t where t is null or btrim(t) = '' or char_length(t) > 20) then
    raise exception using errcode = '22023', message = 'INVALID_SUMMARY';
  end if;

  update public.summary_jobs j
  set status = 'succeeded', model_id = p_model_id, title = p_title, summary = p_summary, tags = coalesce(p_tags, '{}'),
      error_code = null, input_tokens = p_input_tokens, output_tokens = p_output_tokens, latency_ms = p_latency_ms,
      current_call_id = null, lease_until = null, updated_at = now(), finished_at = now()
  from public.items i
  where j.id = p_job_id and j.status = 'running' and j.current_call_id = p_call_id
    and j.input_hash = decode(p_input_hash, 'hex')
    and i.id = j.item_id and i.state = 'ready' and sha256(convert_to(i.body, 'UTF8')) = j.input_hash;
  recorded := found;

  update private.summary_calls
  set outcome = case when recorded then 'succeeded' else 'discarded' end, finished_at = now(),
      model_id = p_model_id, input_tokens = p_input_tokens, output_tokens = p_output_tokens, latency_ms = p_latency_ms
  where id = p_call_id and outcome = 'started';
  return recorded;
end;
$$;

-- 실패 기록. p_requeue는 공급자가 처리하지 않았다고 분명히 알린 경우(과부하·제한)에만 쓴다.
-- 자동 재시도 상한을 넘으면 실패로 둔다.
create function public.fail_summary_job(
  p_job_id uuid, p_call_id uuid, p_error_code text, p_requeue boolean,
  p_model_id text, p_input_tokens integer, p_output_tokens integer, p_latency_ms integer)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  settings private.summary_settings%rowtype;
  job public.summary_jobs%rowtype;
  next_status text;
begin
  if p_error_code is null or p_error_code !~ '^[A-Z_]{3,40}$' then
    raise exception using errcode = '22023', message = 'INVALID_ERROR_CODE';
  end if;
  select * into settings from private.summary_settings;
  select * into job from public.summary_jobs
  where id = p_job_id and status = 'running' and current_call_id = p_call_id
  for update;
  if found then
    next_status := case when p_requeue and job.attempts < settings.max_auto_attempts then 'queued' else 'failed' end;
    update public.summary_jobs
    set status = next_status, error_code = case when next_status = 'failed' then p_error_code end,
        model_id = coalesce(p_model_id, model_id), current_call_id = null, lease_until = null, updated_at = now(),
        finished_at = case when next_status = 'failed' then now() end
    where id = job.id;
  end if;
  update private.summary_calls
  set outcome = case when next_status = 'queued' then 'requeued' else 'failed' end, error_code = p_error_code,
      finished_at = now(), model_id = p_model_id, input_tokens = p_input_tokens, output_tokens = p_output_tokens,
      latency_ms = p_latency_ms
  where id = p_call_id and outcome = 'started';
  return coalesce(next_status, 'ignored');
end;
$$;

revoke all on function public.claim_summary_jobs(integer, integer) from public, anon, authenticated;
revoke all on function public.complete_summary_job(uuid, uuid, text, text, text, text, text[], integer, integer, integer) from public, anon, authenticated;
revoke all on function public.fail_summary_job(uuid, uuid, text, boolean, text, integer, integer, integer) from public, anon, authenticated;
grant execute on function public.claim_summary_jobs(integer, integer) to service_role;
grant execute on function public.complete_summary_job(uuid, uuid, text, text, text, text, text[], integer, integer, integer) to service_role;
grant execute on function public.fail_summary_job(uuid, uuid, text, boolean, text, integer, integer, integer) to service_role;

-- 매분 처리기를 부른다. 주소와 호출 비밀은 Vault에서 읽고, 없으면 아무것도 하지 않는다(PR-08과 같은 방식).
create function private.invoke_summary_worker()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  base_url text;
  secret text;
begin
  if not exists (select 1 from public.summary_jobs where status = 'queued' or (status = 'running' and lease_until < now())) then
    return;
  end if;
  select decrypted_secret into base_url from vault.decrypted_secrets where name = 'dtsync_project_url';
  select decrypted_secret into secret from vault.decrypted_secrets where name = 'dtsync_summary_secret';
  if base_url is null or secret is null then
    return;
  end if;
  perform net.http_post(
    url := rtrim(base_url, '/') || '/functions/v1/process-summary',
    headers := jsonb_build_object('authorization', 'Bearer ' || secret, 'content-type', 'application/json'),
    body := '{}'::jsonb,
    timeout_milliseconds := 120000
  );
end;
$$;
revoke all on function private.invoke_summary_worker() from public, anon, authenticated;

select cron.schedule('dtsync-summary-worker', '* * * * *', 'select private.invoke_summary_worker()');
