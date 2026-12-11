-- Rows and revisions belong to a single authenticated account.
create table public.items (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  request_id uuid not null,
  request_hash bytea not null,
  kind text not null check (kind in ('text', 'file')),
  state text not null check (state in ('pending', 'ready', 'deleted')),
  source_label text,
  body text,
  title text,
  created_at timestamptz not null default now(),
  ready_at timestamptz,
  created_revision bigint,
  unique (owner_id, request_id),
  check (source_label is null or char_length(source_label) <= 80),
  check (state <> 'ready' or ready_at is not null),
  check (kind <> 'text' or state <> 'ready' or (body is not null and title is not null))
);

create index items_owner_ready_order on public.items (owner_id, ready_at desc, id desc)
  where state = 'ready';

create table public.inbox_versions (
  owner_id uuid primary key references auth.users(id) on delete cascade,
  revision bigint not null default 0 check (revision >= 0)
);

alter table public.items enable row level security;
alter table public.inbox_versions enable row level security;

revoke all on public.items, public.inbox_versions from public, anon, authenticated;
grant select on public.items, public.inbox_versions to authenticated;

create policy items_select_own_ready on public.items for select to authenticated
  using (owner_id = (select auth.uid()) and state = 'ready');
create policy inbox_versions_select_own on public.inbox_versions for select to authenticated
  using (owner_id = (select auth.uid()));

create function public.initialize_inbox_version()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.inbox_versions (owner_id) values (new.id)
  on conflict (owner_id) do nothing;
  return new;
end;
$$;

revoke all on function public.initialize_inbox_version() from public, anon, authenticated;

create trigger initialize_inbox_after_user_created
after insert on auth.users
for each row execute function public.initialize_inbox_version();

insert into public.inbox_versions (owner_id)
select id from auth.users
on conflict (owner_id) do nothing;
