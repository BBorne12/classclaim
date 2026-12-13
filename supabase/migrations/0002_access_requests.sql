-- Access requests: anyone registered on the class site can ask to join; the admin approves.
-- Run once in the Supabase SQL editor.

create table public.access_requests (
  id          uuid primary key default gen_random_uuid(),
  email       text not null unique,
  full_name   text,
  status      text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  created_at  timestamptz not null default now(),
  decided_at  timestamptz,
  decided_by  uuid references public.profiles on delete set null
);

alter table public.access_requests enable row level security;
revoke all on public.access_requests from anon;
revoke all on public.access_requests from authenticated;
grant select on public.access_requests to authenticated;
grant all on public.access_requests to service_role;

-- Only the admin can see requests; deciding goes through the server, which checks the admin flag.
create policy "admins read access requests" on public.access_requests for select to authenticated
  using (public.is_admin());

-- Everyone who already has an account counts as approved.
insert into public.access_requests (email, full_name, status, decided_at)
select email, full_name, 'approved', now() from public.profiles
on conflict (email) do nothing;
