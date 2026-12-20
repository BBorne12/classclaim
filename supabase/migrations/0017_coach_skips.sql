-- "Not for me" on the coach's suggestions. A member hides either a class by name ("not my kind
-- of class") or a day and time ("wrong time"); the coach never suggests a matching class again.

create table if not exists public.coach_skips (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references public.profiles on delete cascade,
  kind       text not null check (kind in ('class', 'time')),
  class_name text,      -- kind 'class': the class name (matched without case)
  weekday    smallint,  -- kind 'time': 0 = Sunday
  local_time text,      -- kind 'time': 'HH:MM'
  created_at timestamptz not null default now(),
  check ((kind = 'class' and class_name is not null) or (kind = 'time' and weekday between 0 and 6 and local_time ~ '^\d\d:\d\d$'))
);
create unique index if not exists coach_skips_once on public.coach_skips
  (user_id, kind, lower(coalesce(class_name, '')), coalesce(weekday, -1), coalesce(local_time, ''));

alter table public.coach_skips enable row level security;
revoke all on public.coach_skips from anon, authenticated;
grant select, insert, delete on public.coach_skips to authenticated;
grant all on public.coach_skips to service_role;
create policy "read own coach skips" on public.coach_skips for select to authenticated using (user_id = auth.uid());
create policy "add own coach skips" on public.coach_skips for insert to authenticated with check (user_id = auth.uid());
create policy "remove own coach skips" on public.coach_skips for delete to authenticated using (user_id = auth.uid());
