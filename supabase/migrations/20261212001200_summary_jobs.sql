-- PR-14: 텍스트 한 건의 AI 설명 요청. 사용자가 명시적으로 요청한 항목만 작업을 만든다.
-- 같은 항목·같은 원문(입력 해시)은 작업 한 건으로 합친다. 처리기는 PR-15에서 붙인다.
create table public.summary_jobs (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users (id) on delete cascade,
  item_id uuid not null references public.items (id) on delete cascade,
  input_hash bytea not null,
  status text not null default 'queued' check (status in ('queued', 'running', 'succeeded', 'failed')),
  model_id text,
  title text check (title is null or char_length(title) <= 80),
  summary text check (summary is null or char_length(summary) <= 400),
  tags text[] check (tags is null or cardinality(tags) <= 3),
  error_code text,
  attempts integer not null default 0 check (attempts >= 0),
  requested_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  finished_at timestamptz,
  unique (item_id, input_hash),
  check (status <> 'succeeded' or (title is not null and summary is not null and model_id is not null))
);
create index summary_jobs_queue_idx on public.summary_jobs (requested_at) where status = 'queued';

alter table public.summary_jobs enable row level security;
revoke all on public.summary_jobs from public, anon, authenticated;

-- 항목이 지워지면 설명도 함께 지운다. 처리기가 늦게 돌아와도 기록할 작업이 없다.
create function private.drop_summaries_of_deleted_item()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.summary_jobs where item_id = new.id;
  return new;
end;
$$;
create trigger items_drop_summaries after update of state on public.items
  for each row when (new.state = 'deleted' and old.state is distinct from 'deleted')
  execute function private.drop_summaries_of_deleted_item();

create function private.summary_json(job public.summary_jobs)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select jsonb_build_object(
    'job_id', job.id, 'item_id', job.item_id, 'status', job.status,
    'title', job.title, 'summary', job.summary, 'tags', coalesce(to_jsonb(job.tags), '[]'::jsonb),
    'model_id', job.model_id, 'error_code', job.error_code, 'updated_at', job.updated_at);
$$;

-- 소유자의 ready 텍스트만 받는다. 같은 원문이면 기존 작업을 돌려주고, 실패한 작업은 사용자가 다시 요청할 때만 대기열로 되돌린다.
create function public.request_summary(p_item_id uuid)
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
    set status = 'queued', error_code = null, updated_at = now(), finished_at = null
    where item_id = item.id and input_hash = hash and status = 'failed'
    returning * into job;
    if not found then
      select * into job from public.summary_jobs where item_id = item.id and input_hash = hash;
    end if;
  end if;
  return private.summary_json(job);
end;
$$;

-- 항목의 지금 원문에 대한 설명 상태. 요청한 적이 없으면 null.
create function public.get_summary(p_item_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  job public.summary_jobs%rowtype;
begin
  if actor is null then
    raise exception using errcode = '28000', message = 'UNAUTHENTICATED';
  end if;
  select j.* into job
  from public.summary_jobs j
  join public.items i on i.id = j.item_id
  where j.item_id = p_item_id and i.owner_id = actor and j.owner_id = actor and i.state = 'ready'
    and j.input_hash = sha256(convert_to(i.body, 'UTF8'));
  if not found then
    return null;
  end if;
  return private.summary_json(job);
end;
$$;

revoke all on function private.summary_json(public.summary_jobs) from public, anon, authenticated;
revoke all on function public.request_summary(uuid) from public, anon;
revoke all on function public.get_summary(uuid) from public, anon;
grant execute on function public.request_summary(uuid) to authenticated;
grant execute on function public.get_summary(uuid) to authenticated;
