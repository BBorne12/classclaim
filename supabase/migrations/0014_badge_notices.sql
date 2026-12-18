-- Badge notices: remember which badges each member has been told about, so the hourly job
-- can send a notification (and an evening-email line) only for new ones.
-- Run once in the Supabase SQL editor.

create table if not exists public.badge_awards (
  user_id    uuid not null references public.profiles on delete cascade,
  badge      text not null,
  level      int  not null,
  title      text,                            -- e.g. "🏅 Milestones (level 2)", as shown in notices
  detail     text,                            -- what it took, e.g. "Take 25 classes"
  earned_on  date,
  awarded_at timestamptz not null default now(),
  quiet      boolean not null default false,  -- recorded without a notice (badges people had before notices existed)
  emailed_at timestamptz,                     -- included in an evening email
  primary key (user_id, badge, level)
);
alter table public.badge_awards enable row level security;
revoke all on public.badge_awards from anon, authenticated;
grant select on public.badge_awards to authenticated;
grant all on public.badge_awards to service_role;
drop policy if exists "read own badges" on public.badge_awards;
create policy "read own badges" on public.badge_awards for select to authenticated using (user_id = auth.uid());

-- Set once a member's existing badges have been recorded quietly.
alter table public.profiles add column if not exists badges_started_at timestamptz;

-- Class history for any member (the server's hourly badge check). Members use my_class_history().
create or replace function public.class_history_for(uid uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    's', c.starts_at, 'd', c.local_date, 't', c.local_time, 'w', c.weekday, 'n', c.name, 'i', c.instructor,
    'f', c.format, 'st', r.status, 'cv', r.cancelled_via, 'ca', r.completed_at, 'r', r.rule_id is not null
  ) order by c.starts_at), '[]'::jsonb)
  from public.requests r
  join public.classes c on c.slot_id = r.slot_id
  where r.user_id = uid
    and r.status in ('booked', 'cancelled')
    and c.removed_at is null
    and c.starts_at < now() + interval '8 days';
$$;
revoke all on function public.class_history_for(uuid) from public, anon, authenticated;
grant execute on function public.class_history_for(uuid) to service_role;
