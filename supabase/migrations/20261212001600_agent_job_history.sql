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
