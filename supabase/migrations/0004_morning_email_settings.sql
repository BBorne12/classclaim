-- Optional morning email (off by default) and app-wide settings the admin can change.

alter table public.profiles add column if not exists morning_email boolean not null default false;
alter table public.profiles add column if not exists last_morning_on date;
grant update (morning_email) on public.profiles to authenticated;

create table if not exists public.app_settings (
  id int primary key default 1 check (id = 1),
  show_support boolean not null default false,
  updated_at timestamptz not null default now()
);
insert into public.app_settings (id) values (1) on conflict (id) do nothing;

alter table public.app_settings enable row level security;
drop policy if exists "members read settings" on public.app_settings;
create policy "members read settings" on public.app_settings for select to authenticated using (true);
drop policy if exists "admin changes settings" on public.app_settings;
create policy "admin changes settings" on public.app_settings for update to authenticated
  using (exists (select 1 from public.profiles p where p.id = auth.uid() and p.is_admin))
  with check (exists (select 1 from public.profiles p where p.id = auth.uid() and p.is_admin));
revoke all on public.app_settings from anon;
grant select on public.app_settings to authenticated;
grant update (show_support, updated_at) on public.app_settings to authenticated;
grant all on public.app_settings to service_role;
