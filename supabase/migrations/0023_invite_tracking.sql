-- Invite tracking: who invited whom, so a member can see (and celebrate) friends who joined.
-- Run once in the Supabase SQL editor.
--
-- 1. Every member gets a short invite code; invite links carry it as ?invite=<code>.
-- 2. An access request remembers the member whose link brought them (invited_by).
-- 3. my_invitees(): first names and join dates of the people a member invited who now have an account.

alter table public.profiles add column if not exists invite_code text unique
  default substr(md5(random()::text || clock_timestamp()::text), 1, 8);
update public.profiles set invite_code = substr(md5(random()::text || id::text), 1, 8) where invite_code is null;

alter table public.access_requests add column if not exists invited_by uuid references public.profiles on delete set null;

create or replace function public.my_invitees()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'name', nullif(split_part(coalesce(p.full_name, ''), ' ', 1), ''),
    'joined', p.created_at
  ) order by p.created_at), '[]'::jsonb)
  from public.access_requests r
  join public.profiles p on p.email = r.email
  where r.invited_by = auth.uid() and r.status = 'approved'
$$;

revoke all on function public.my_invitees() from public, anon;
grant execute on function public.my_invitees() to authenticated;
