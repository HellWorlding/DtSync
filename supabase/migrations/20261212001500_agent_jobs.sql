-- PR-17: 맥에 맡길 작업의 예약과 단일 실행권.
-- 상태: queued → leased(실행권만 받음) → running(CLI 시작을 서버가 수락) → succeeded / failed / canceled.
-- 제한 응답은 waiting_limit, 시작 뒤 실행기 연락이 끊긴 시도는 needs_review로 둔다. 서버가 스스로 CLI를 다시 돌리게 만드는
-- 경로는 '시작 전 임대 만료'와 '공급자가 알려준 제한 해제 시각' 두 가지뿐이다.
-- 모든 시각 비교는 private.agent_now()를 거친다. 테스트는 이 함수를 바꿔 시계를 고정한다.

create function private.agent_now()
returns timestamptz
language sql
stable
set search_path = ''
as $$
  select now();
$$;

create table public.agent_jobs (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users (id) on delete cascade,
  request_id uuid not null,
  device_id uuid not null references public.agent_devices (id) on delete cascade,
  -- 프로젝트 등록을 지우면 작업 기록은 남기고 다음 정리 때 실패로 닫는다.
  project_id uuid references public.agent_projects (id) on delete set null,
  provider text not null check (provider in ('claude')),
  prompt text not null check (char_length(prompt) between 1 and 20000),
  session_id text check (session_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  status text not null default 'queued'
    check (status in ('queued', 'leased', 'running', 'waiting_limit', 'succeeded', 'failed', 'canceled', 'needs_review')),
  -- 이 시각 전에는 실행권을 주지 않는다. waiting_limit에서 null이면 해제 시각을 몰라 사용자 재개를 기다린다.
  not_before timestamptz,
  attempt_count integer not null default 0 check (attempt_count >= 0),
  current_attempt_id uuid,
  lease_expires_at timestamptz,
  cancel_requested_at timestamptz,
  result_summary text check (char_length(result_summary) <= 2000),
  error_code text check (error_code ~ '^[A-Z][A-Z0-9_]{0,39}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  unique (owner_id, request_id),
  check (status <> 'queued' or not_before is not null),
  check ((status in ('leased', 'running')) = (lease_expires_at is not null))
);
create index agent_jobs_claim_idx on public.agent_jobs (device_id, not_before) where status in ('queued', 'waiting_limit');
create index agent_jobs_owner_idx on public.agent_jobs (owner_id, created_at desc);
create index agent_jobs_lease_idx on public.agent_jobs (lease_expires_at) where status in ('leased', 'running');
-- 한 기기는 한 번에 한 작업만 붙든다.
create unique index agent_jobs_one_active_idx on public.agent_jobs (device_id) where status in ('leased', 'running');

create table public.agent_job_attempts (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references public.agent_jobs (id) on delete cascade,
  device_id uuid not null references public.agent_devices (id) on delete cascade,
  attempt_no integer not null check (attempt_no >= 1),
  -- expired: 시작 전에 임대가 끝남(CLI를 부르지 않음). lost: 시작 뒤 연락이 끊김(실행 여부 불명).
  status text not null check (status in ('leased', 'running', 'succeeded', 'failed', 'limited', 'canceled', 'expired', 'lost')),
  leased_at timestamptz not null,
  started_at timestamptz,
  finished_at timestamptz,
  error_code text check (error_code ~ '^[A-Z][A-Z0-9_]{0,39}$'),
  unique (job_id, attempt_no)
);
alter table public.agent_jobs
  add constraint agent_jobs_current_attempt_fkey foreign key (current_attempt_id) references public.agent_job_attempts (id) on delete set null;

alter table public.agent_jobs enable row level security;
alter table public.agent_job_attempts enable row level security;
revoke all on public.agent_jobs, public.agent_job_attempts from public, anon, authenticated;

create function private.agent_job_json(p_job public.agent_jobs)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', p_job.id, 'request_id', p_job.request_id, 'device_id', p_job.device_id, 'project_id', p_job.project_id,
    'provider', p_job.provider, 'prompt', p_job.prompt, 'session_id', p_job.session_id, 'status', p_job.status,
    'not_before', p_job.not_before, 'attempt_count', p_job.attempt_count,
    'cancel_requested', p_job.cancel_requested_at is not null,
    'result_summary', p_job.result_summary, 'error_code', p_job.error_code,
    'created_at', p_job.created_at, 'updated_at', p_job.updated_at,
    'started_at', p_job.started_at, 'finished_at', p_job.finished_at);
$$;

-- 정리: 시작 전 임대 만료는 다시 대기열로, 시작 뒤 임대 만료는 needs_review로.
-- 해지된 기기나 지워진 프로젝트의 대기 작업은 실패로 닫는다. 매분 돌고, 실행기가 claim할 때도 자기 몫을 먼저 돈다.
create function private.agent_recover_jobs(p_device_id uuid default null)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := private.agent_now();
  job public.agent_jobs%rowtype;
  changed integer := 0;
begin
  for job in
    select * from public.agent_jobs
    where status in ('leased', 'running') and lease_expires_at <= v_now
      and (p_device_id is null or device_id = p_device_id)
    for update skip locked
  loop
    if job.status = 'leased' then
      update public.agent_job_attempts set status = 'expired', finished_at = v_now where id = job.current_attempt_id;
      update public.agent_jobs set status = 'queued', not_before = coalesce(not_before, v_now),
        lease_expires_at = null, updated_at = v_now
      where id = job.id;
    else
      update public.agent_job_attempts set status = 'lost', finished_at = v_now, error_code = 'LEASE_LOST'
      where id = job.current_attempt_id;
      update public.agent_jobs set status = 'needs_review', lease_expires_at = null, error_code = 'LEASE_LOST', updated_at = v_now
      where id = job.id;
    end if;
    changed := changed + 1;
  end loop;

  with orphan as (
    select j.id, case when j.project_id is null then 'PROJECT_REMOVED' else 'DEVICE_REVOKED' end as code
    from public.agent_jobs j
    join public.agent_devices d on d.id = j.device_id
    where j.status in ('queued', 'waiting_limit')
      and (p_device_id is null or j.device_id = p_device_id)
      and (j.project_id is null or d.revoked_at is not null)
    for update of j skip locked
  )
  update public.agent_jobs j set status = 'failed', error_code = orphan.code, finished_at = v_now, updated_at = v_now
  from orphan where j.id = orphan.id;
  return changed;
end;
$$;

-- 사용자: 예약. 같은 request_id는 같은 작업을 돌려준다.
create function public.schedule_agent_job(
  p_request_id uuid, p_device_id uuid, p_project_id uuid, p_provider text, p_prompt text,
  p_not_before timestamptz default null, p_session_id text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  v_now timestamptz := private.agent_now();
  job public.agent_jobs%rowtype;
begin
  if actor is null then
    raise exception using errcode = '28000', message = 'UNAUTHENTICATED';
  end if;
  if p_request_id is null then
    raise exception using errcode = '22023', message = 'INVALID_REQUEST';
  end if;
  select * into job from public.agent_jobs where owner_id = actor and request_id = p_request_id;
  if found then
    return private.agent_job_json(job);
  end if;
  if p_provider is distinct from 'claude' then
    raise exception using errcode = '22023', message = 'INVALID_PROVIDER';
  end if;
  if p_prompt is null or char_length(btrim(p_prompt)) = 0 or char_length(p_prompt) > 20000 then
    raise exception using errcode = '22023', message = 'INVALID_PROMPT';
  end if;
  if p_session_id is not null and p_session_id !~ '^[A-Za-z0-9_-]{1,128}$' then
    raise exception using errcode = '22023', message = 'INVALID_SESSION';
  end if;
  if p_not_before is not null and p_not_before > v_now + interval '366 days' then
    raise exception using errcode = '22023', message = 'INVALID_TIME';
  end if;
  perform 1 from public.agent_devices where id = p_device_id and owner_id = actor and revoked_at is null;
  if not found then
    raise exception using errcode = 'P0002', message = 'DEVICE_NOT_FOUND';
  end if;
  perform 1 from public.agent_projects where id = p_project_id and device_id = p_device_id;
  if not found then
    raise exception using errcode = 'P0002', message = 'PROJECT_NOT_FOUND';
  end if;
  if (select count(*) from public.agent_jobs
      where owner_id = actor and status in ('queued', 'leased', 'running', 'waiting_limit')) >= 100 then
    raise exception using errcode = '54000', message = 'TOO_MANY_JOBS';
  end if;

  insert into public.agent_jobs (owner_id, request_id, device_id, project_id, provider, prompt, session_id, not_before, created_at, updated_at)
  values (actor, p_request_id, p_device_id, p_project_id, p_provider, p_prompt, p_session_id, coalesce(p_not_before, v_now), v_now, v_now)
  on conflict (owner_id, request_id) do nothing
  returning * into job;
  if not found then
    select * into job from public.agent_jobs where owner_id = actor and request_id = p_request_id;
  end if;
  return private.agent_job_json(job);
end;
$$;

-- 사용자: 취소. 시작 전이면 바로 닫고, 실행 중이면 요청만 남겨 실행기가 갱신 때 멈춘다. 끝난 작업은 그대로 돌려준다.
create function public.cancel_agent_job(p_job_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  v_now timestamptz := private.agent_now();
  job public.agent_jobs%rowtype;
begin
  if actor is null then
    raise exception using errcode = '28000', message = 'UNAUTHENTICATED';
  end if;
  select * into job from public.agent_jobs where id = p_job_id and owner_id = actor for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'NOT_FOUND';
  end if;
  if job.status in ('queued', 'leased', 'waiting_limit', 'needs_review') then
    if job.status = 'leased' then
      update public.agent_job_attempts set status = 'canceled', finished_at = v_now where id = job.current_attempt_id;
    end if;
    update public.agent_jobs set status = 'canceled', cancel_requested_at = coalesce(cancel_requested_at, v_now),
      lease_expires_at = null, finished_at = v_now, updated_at = v_now
    where id = job.id returning * into job;
  elsif job.status = 'running' and job.cancel_requested_at is null then
    update public.agent_jobs set cancel_requested_at = v_now, updated_at = v_now where id = job.id returning * into job;
  end if;
  return private.agent_job_json(job);
end;
$$;

-- 사용자: 제한 대기·확인 필요·실패 작업을 다시 대기열에 넣는다. 새 시도로 센다.
create function public.resume_agent_job(p_job_id uuid, p_not_before timestamptz default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  v_now timestamptz := private.agent_now();
  job public.agent_jobs%rowtype;
begin
  if actor is null then
    raise exception using errcode = '28000', message = 'UNAUTHENTICATED';
  end if;
  if p_not_before is not null and p_not_before > v_now + interval '366 days' then
    raise exception using errcode = '22023', message = 'INVALID_TIME';
  end if;
  select * into job from public.agent_jobs where id = p_job_id and owner_id = actor for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'NOT_FOUND';
  end if;
  if job.status not in ('waiting_limit', 'needs_review', 'failed') then
    raise exception using errcode = '55000', message = 'NOT_RESUMABLE';
  end if;
  if job.project_id is null then
    raise exception using errcode = 'P0002', message = 'PROJECT_NOT_FOUND';
  end if;
  update public.agent_jobs set status = 'queued', not_before = coalesce(p_not_before, v_now), error_code = null,
    cancel_requested_at = null, finished_at = null, updated_at = v_now
  where id = job.id returning * into job;
  return private.agent_job_json(job);
end;
$$;

create function public.list_agent_jobs(p_limit integer default 50)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
begin
  if actor is null then
    raise exception using errcode = '28000', message = 'UNAUTHENTICATED';
  end if;
  return coalesce((
    select jsonb_agg(row_json order by created_at desc, id desc)
    from (
      select private.agent_job_json(j) || jsonb_build_object('device_name', d.name, 'project_alias', p.alias) as row_json,
        j.created_at, j.id
      from public.agent_jobs j
      join public.agent_devices d on d.id = j.device_id
      left join public.agent_projects p on p.id = j.project_id
      where j.owner_id = actor
      order by j.created_at desc, j.id desc
      limit greatest(1, least(coalesce(p_limit, 50), 200))
    ) rows), '[]'::jsonb);
end;
$$;

-- 실행기: 시각이 된 자기 작업 하나의 실행권을 받는다. 이미 붙든 작업이 있으면 받지 않는다.
create function public.agent_claim_job(p_device_id uuid, p_secret text, p_lease_seconds integer default 120)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  device public.agent_devices%rowtype;
  v_now timestamptz;
  job public.agent_jobs%rowtype;
  attempt_id uuid;
begin
  -- 기기 행을 잠그므로 같은 기기의 claim은 줄을 선다.
  device := private.agent_device(p_device_id, p_secret);
  perform private.agent_recover_jobs(device.id);
  v_now := private.agent_now();
  if exists (select 1 from public.agent_jobs where device_id = device.id and status in ('leased', 'running')) then
    return null;
  end if;
  select * into job from public.agent_jobs
  where device_id = device.id and status in ('queued', 'waiting_limit') and not_before <= v_now and project_id is not null
  order by not_before, created_at, id
  limit 1
  for update skip locked;
  if not found then
    return null;
  end if;
  insert into public.agent_job_attempts (job_id, device_id, attempt_no, status, leased_at)
  values (job.id, device.id, job.attempt_count + 1, 'leased', v_now)
  returning id into attempt_id;
  update public.agent_jobs set status = 'leased', attempt_count = attempt_count + 1, current_attempt_id = attempt_id,
    lease_expires_at = v_now + make_interval(secs => greatest(30, least(coalesce(p_lease_seconds, 120), 600))),
    updated_at = v_now
  where id = job.id returning * into job;
  return jsonb_build_object(
    'job_id', job.id, 'attempt_id', attempt_id, 'attempt_no', job.attempt_count, 'project_id', job.project_id,
    'provider', job.provider, 'prompt', job.prompt, 'session_id', job.session_id, 'lease_expires_at', job.lease_expires_at);
end;
$$;

-- 시도의 작업 행을 잠그고 시도를 돌려준다. 다른 기기의 시도는 없는 것으로 다룬다.
create function private.agent_lock_attempt(p_device_id uuid, p_attempt_id uuid)
returns public.agent_job_attempts
language plpgsql
security definer
set search_path = ''
as $$
declare
  attempt public.agent_job_attempts%rowtype;
begin
  perform 1 from public.agent_jobs
  where id = (select a.job_id from public.agent_job_attempts a where a.id = p_attempt_id and a.device_id = p_device_id)
  for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'ATTEMPT_NOT_FOUND';
  end if;
  select * into attempt from public.agent_job_attempts where id = p_attempt_id;
  return attempt;
end;
$$;

-- 실행기: CLI를 부르기 직전에 시작을 알린다. 이 호출이 성공했을 때만 CLI를 부른다.
create function public.agent_start_job(p_device_id uuid, p_secret text, p_attempt_id uuid, p_lease_seconds integer default 120)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  device public.agent_devices%rowtype;
  v_now timestamptz;
  attempt public.agent_job_attempts%rowtype;
  job public.agent_jobs%rowtype;
begin
  device := private.agent_device(p_device_id, p_secret);
  v_now := private.agent_now();
  attempt := private.agent_lock_attempt(device.id, p_attempt_id);
  select * into job from public.agent_jobs where id = attempt.job_id;
  if attempt.status = 'canceled' or job.status = 'canceled' then
    raise exception using errcode = '55000', message = 'CANCELED';
  end if;
  if job.current_attempt_id is distinct from p_attempt_id or attempt.status <> 'leased'
     or job.status <> 'leased' or job.lease_expires_at <= v_now then
    raise exception using errcode = '55000', message = 'STALE_ATTEMPT';
  end if;
  update public.agent_job_attempts set status = 'running', started_at = v_now where id = p_attempt_id;
  update public.agent_jobs set status = 'running', started_at = v_now, updated_at = v_now,
    lease_expires_at = v_now + make_interval(secs => greatest(30, least(coalesce(p_lease_seconds, 120), 600)))
  where id = job.id returning * into job;
  return jsonb_build_object('job_id', job.id, 'attempt_id', p_attempt_id, 'lease_expires_at', job.lease_expires_at);
end;
$$;

-- 실행기: 임대 갱신. 응답의 cancel_requested가 참이면 실행을 멈추고 canceled로 보고한다.
create function public.agent_renew_job(p_device_id uuid, p_secret text, p_attempt_id uuid, p_lease_seconds integer default 120)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  device public.agent_devices%rowtype;
  v_now timestamptz;
  attempt public.agent_job_attempts%rowtype;
  job public.agent_jobs%rowtype;
begin
  device := private.agent_device(p_device_id, p_secret);
  v_now := private.agent_now();
  attempt := private.agent_lock_attempt(device.id, p_attempt_id);
  select * into job from public.agent_jobs where id = attempt.job_id;
  if attempt.status = 'canceled' or job.status = 'canceled' then
    raise exception using errcode = '55000', message = 'CANCELED';
  end if;
  if job.current_attempt_id is distinct from p_attempt_id or job.status not in ('leased', 'running')
     or attempt.status not in ('leased', 'running') then
    raise exception using errcode = '55000', message = 'STALE_ATTEMPT';
  end if;
  if job.lease_expires_at <= v_now then
    raise exception using errcode = '55000', message = 'LEASE_EXPIRED';
  end if;
  update public.agent_jobs set updated_at = v_now,
    lease_expires_at = v_now + make_interval(secs => greatest(30, least(coalesce(p_lease_seconds, 120), 600)))
  where id = job.id returning * into job;
  return jsonb_build_object('job_id', job.id, 'attempt_id', p_attempt_id, 'lease_expires_at', job.lease_expires_at,
    'cancel_requested', job.cancel_requested_at is not null);
end;
$$;

-- 실행기: 결과 보고. 같은 결과를 다시 보내면 바뀌는 것 없이 현재 상태를 돌려준다.
-- 지금 시도가 아닌 오래된 시도의 보고는 거절한다. 연락이 끊겨 needs_review가 된 시도의 늦은 보고는 받아서 상태를 확정한다.
create function public.agent_finish_job(
  p_device_id uuid, p_secret text, p_attempt_id uuid, p_outcome text,
  p_summary text default null, p_error_code text default null, p_retry_at timestamptz default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  device public.agent_devices%rowtype;
  v_now timestamptz;
  attempt public.agent_job_attempts%rowtype;
  job public.agent_jobs%rowtype;
  final_attempt text;
  summary text := nullif(left(btrim(coalesce(p_summary, '')), 2000), '');
begin
  device := private.agent_device(p_device_id, p_secret);
  v_now := private.agent_now();
  if p_outcome is null or p_outcome not in ('succeeded', 'failed', 'limited', 'canceled') then
    raise exception using errcode = '22023', message = 'INVALID_OUTCOME';
  end if;
  if p_error_code is not null and p_error_code !~ '^[A-Z][A-Z0-9_]{0,39}$' then
    raise exception using errcode = '22023', message = 'INVALID_ERROR_CODE';
  end if;
  final_attempt := p_outcome;
  attempt := private.agent_lock_attempt(device.id, p_attempt_id);
  select * into job from public.agent_jobs where id = attempt.job_id;

  if attempt.status in ('succeeded', 'failed', 'limited', 'canceled') then
    if attempt.status = final_attempt then
      return private.agent_job_json(job);
    end if;
    raise exception using errcode = '55000', message = 'ALREADY_FINISHED';
  end if;
  if job.current_attempt_id is distinct from p_attempt_id or attempt.status not in ('leased', 'running', 'lost')
     or job.status not in ('leased', 'running', 'needs_review') then
    raise exception using errcode = '55000', message = 'STALE_ATTEMPT';
  end if;
  -- 시작을 알리지 않은 시도는 CLI를 부르지 않았으므로 실패·취소만 보고할 수 있다.
  if attempt.status = 'leased' and p_outcome in ('succeeded', 'limited') then
    raise exception using errcode = '55000', message = 'NOT_STARTED';
  end if;
  if p_outcome = 'canceled' and job.cancel_requested_at is null then
    raise exception using errcode = '55000', message = 'CANCEL_NOT_REQUESTED';
  end if;

  update public.agent_job_attempts set status = final_attempt, finished_at = v_now,
    error_code = case when p_outcome in ('failed', 'limited') then coalesce(p_error_code, upper(p_outcome)) end
  where id = p_attempt_id;

  if p_outcome = 'limited' and job.cancel_requested_at is null then
    update public.agent_jobs set status = 'waiting_limit', lease_expires_at = null, updated_at = v_now,
      error_code = coalesce(p_error_code, 'LIMITED'), result_summary = coalesce(summary, result_summary),
      -- 해제 시각을 알면 그 뒤에 한 번 더 시도한다. 모르거나 시도가 너무 많으면 사용자 재개를 기다린다.
      not_before = case
        when p_retry_at is null or job.attempt_count >= 10 then null
        else greatest(p_retry_at, v_now) end
    where id = job.id returning * into job;
  elsif p_outcome = 'limited' or p_outcome = 'canceled' then
    update public.agent_jobs set status = 'canceled', lease_expires_at = null, finished_at = v_now, updated_at = v_now,
      result_summary = coalesce(summary, result_summary)
    where id = job.id returning * into job;
  else
    update public.agent_jobs set status = p_outcome, lease_expires_at = null, finished_at = v_now, updated_at = v_now,
      result_summary = summary,
      error_code = case when p_outcome = 'failed' then coalesce(p_error_code, 'FAILED') end
    where id = job.id returning * into job;
  end if;
  return private.agent_job_json(job);
end;
$$;

revoke execute on function private.agent_now(), private.agent_job_json(public.agent_jobs), private.agent_recover_jobs(uuid),
  private.agent_lock_attempt(uuid, uuid)
  from public, anon, authenticated, service_role;
revoke execute on function
  public.schedule_agent_job(uuid, uuid, uuid, text, text, timestamptz, text), public.cancel_agent_job(uuid),
  public.resume_agent_job(uuid, timestamptz), public.list_agent_jobs(integer),
  public.agent_claim_job(uuid, text, integer), public.agent_start_job(uuid, text, uuid, integer),
  public.agent_renew_job(uuid, text, uuid, integer),
  public.agent_finish_job(uuid, text, uuid, text, text, text, timestamptz)
  from public, anon, authenticated, service_role;
grant execute on function
  public.schedule_agent_job(uuid, uuid, uuid, text, text, timestamptz, text), public.cancel_agent_job(uuid),
  public.resume_agent_job(uuid, timestamptz), public.list_agent_jobs(integer)
  to authenticated;
-- 실행기는 사용자 세션 없이 기기 비밀로 인증한다(PR-16과 같다).
grant execute on function
  public.agent_claim_job(uuid, text, integer), public.agent_start_job(uuid, text, uuid, integer),
  public.agent_renew_job(uuid, text, uuid, integer),
  public.agent_finish_job(uuid, text, uuid, text, text, text, timestamptz)
  to anon, authenticated;

select cron.schedule('dtsync-agent-jobs-recover', '* * * * *', 'select private.agent_recover_jobs()');
