-- Synthetic rows only. Limits: 5000 live items, 20 unfinished uploads, 2 GiB of files.
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(1);
insert into auth.users (id, email) values
  ('90000000-0000-4000-8000-000000000001', 'quota-files@example.test'),
  ('90000000-0000-4000-8000-000000000002', 'quota-items@example.test');

-- 102 stored files of the largest size leave less than one more such file.
insert into public.items (owner_id, request_id, request_hash, kind, state, enc_meta, object_key, expected_bytes, stored_bytes, ready_at)
select '90000000-0000-4000-8000-000000000001', gen_random_uuid(), '\x00', 'file', 'ready', repeat('A', 40),
       '90000000-0000-4000-8000-000000000001/' || gen_random_uuid(), 20971584, 20971584, now()
from generate_series(1, 102);

select set_config('request.jwt.claim.sub', '90000000-0000-4000-8000-000000000001', true);
set local role authenticated;
do $$
declare first jsonb; n integer;
begin
  begin
    perform public.begin_file(gen_random_uuid(), repeat('A', 40), 20971584, auth.uid());
    raise exception 'file beyond the byte quota accepted';
  exception when raise_exception then if sqlerrm <> 'QUOTA_EXCEEDED' then raise; end if; end;
  -- Smaller files still fit, up to the limit on unfinished uploads.
  first := public.begin_file('91000000-0000-4000-8000-000000000001', repeat('A', 40), 29, auth.uid());
  for n in 2..20 loop
    perform public.begin_file(gen_random_uuid(), repeat('A', 40), 29, auth.uid());
  end loop;
  begin
    perform public.begin_file(gen_random_uuid(), repeat('A', 40), 29, auth.uid());
    raise exception 'twenty-first unfinished upload accepted';
  exception when raise_exception then if sqlerrm <> 'QUOTA_EXCEEDED' then raise; end if; end;
  -- A retry of a stored request is still answered at the limit.
  if first <> public.begin_file('91000000-0000-4000-8000-000000000001', repeat('A', 40), 29, auth.uid()) then
    raise exception 'retry at the limit changed its answer';
  end if;
  -- Text is not subject to the file limits.
  perform public.send_text(gen_random_uuid(), repeat('A', 40), repeat('A', 40), auth.uid());
end $$;
reset role;

insert into public.items (owner_id, request_id, request_hash, kind, state, enc_meta, enc_body, ready_at)
select '90000000-0000-4000-8000-000000000002', gen_random_uuid(), '\x00', 'text', 'ready', repeat('A', 40), repeat('A', 40), now()
from generate_series(1, 4999);
select set_config('request.jwt.claim.sub', '90000000-0000-4000-8000-000000000002', true);
set local role authenticated;
do $$
declare last_one jsonb;
begin
  last_one := public.send_text('92000000-0000-4000-8000-000000000001', repeat('A', 40), repeat('A', 40), auth.uid());
  begin
    perform public.send_text(gen_random_uuid(), repeat('A', 40), repeat('A', 40), auth.uid());
    raise exception 'item beyond the count quota accepted';
  exception when raise_exception then if sqlerrm <> 'QUOTA_EXCEEDED' then raise; end if; end;
  if last_one <> public.send_text('92000000-0000-4000-8000-000000000001', repeat('A', 40), repeat('A', 40), auth.uid()) then
    raise exception 'retry at the item limit changed its answer';
  end if;
  -- Deleting frees room again.
  perform public.delete_item((last_one->>'id')::uuid);
  perform public.send_text(gen_random_uuid(), repeat('A', 40), repeat('A', 40), auth.uid());
end $$;
reset role;
select pass('account quotas hold and retries are still answered');
select * from finish();
rollback;
