-- Badges and streaks: each member's class history, for the Badges page.
-- Counts classes the member was booked into (and spots they gave back), from the start of
-- ClassClaim, plus the coming week so the page can show "booked later this week".
-- Runs with the caller's own permissions, so members only ever see their own history.
-- Run once in the Supabase SQL editor.

create or replace function public.my_class_history()
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    's', c.starts_at,
    'd', c.local_date,
    't', c.local_time,
    'w', c.weekday,
    'n', c.name,
    'i', c.instructor,
    'f', c.format,
    'st', r.status,
    'cv', r.cancelled_via,
    'ca', r.completed_at,
    'r', r.rule_id is not null
  ) order by c.starts_at), '[]'::jsonb)
  from public.requests r
  join public.classes c on c.slot_id = r.slot_id
  where r.user_id = auth.uid()
    and r.status in ('booked', 'cancelled')
    and c.removed_at is null
    and c.starts_at < now() + interval '8 days';
$$;

revoke all on function public.my_class_history() from public, anon;
grant execute on function public.my_class_history() to authenticated;
