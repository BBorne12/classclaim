-- Approval of new members becomes an admin switch.
-- Run once in the Supabase SQL editor.
--
-- On:  as before: new people wait until an admin approves them.
-- Off: anyone found on the Monon class schedule gets an account and a sign-in email right away
--      (people an admin rejected or removed stay blocked).
-- Ships turned off.

alter table public.app_settings add column if not exists require_approval boolean not null default true;
update public.app_settings set require_approval = false where id = 1;
grant update (require_approval) on public.app_settings to authenticated; -- the admin-only policy still applies

-- The welcome screen and the public guides say whether joining needs approval, before anyone signs in.
create or replace function public.approval_required()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select require_approval from public.app_settings where id = 1), true)
$$;

grant execute on function public.approval_required() to anon, authenticated;
