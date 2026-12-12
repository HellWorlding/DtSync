-- PR-19: 작업 한 건의 실행 기록(시도별 상태·시각·이유). 웹에서 '확인 필요' 작업을 다시 실행하기 전에 먼저 보여 준다.
-- 프롬프트·결과 원문은 작업 목록에 이미 있으므로 여기서는 시도의 상태와 시각만 돌려준다.
create function public.list_agent_job_attempts(p_job_id uuid)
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
  perform 1 from public.agent_jobs where id = p_job_id and owner_id = actor;
  if not found then
    raise exception using errcode = 'P0002', message = 'NOT_FOUND';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'attempt_no', a.attempt_no, 'status', a.status, 'device_name', d.name,
      'leased_at', a.leased_at, 'started_at', a.started_at, 'finished_at', a.finished_at, 'error_code', a.error_code)
      order by a.attempt_no desc)
    from public.agent_job_attempts a
    join public.agent_devices d on d.id = a.device_id
    where a.job_id = p_job_id), '[]'::jsonb);
end;
$$;

revoke execute on function public.list_agent_job_attempts(uuid) from public, anon, authenticated, service_role;
grant execute on function public.list_agent_job_attempts(uuid) to authenticated;

-- 목록은 최근 p_limit건에 더해, 아직 끝나지 않았거나 확인이 필요한 작업을 모두 돌려준다.
-- 최근 작업이 많이 쌓여도 오래 기다리는 예약(최대 100건)이나 '확인 필요' 작업이 목록에서 사라져 취소·재실행을 못 하는 일이 없게 한다.
create or replace function public.list_agent_jobs(p_limit integer default 50)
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
        and (j.status in ('queued', 'leased', 'running', 'waiting_limit', 'needs_review')
          or j.id in (
            select recent.id from public.agent_jobs recent
            where recent.owner_id = actor
            order by recent.created_at desc, recent.id desc
            limit greatest(1, least(coalesce(p_limit, 50), 200))))
    ) rows), '[]'::jsonb);
end;
$$;

revoke execute on function public.list_agent_jobs(integer) from public, anon, authenticated, service_role;
grant execute on function public.list_agent_jobs(integer) to authenticated;
