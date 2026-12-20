-- Streaks that survive schedule mistakes and holidays, and an admin fix for a class removed in error.
-- Run once in the Supabase SQL editor.
--
-- 1. Class history also lists classes the member was booked into that the Monon Center removed from
--    the schedule within 24 hours of their start, as st 'removed'. badges.js counts them toward the
--    weekly streak only (older copies of badges.js ignore them).
-- 2. class_days(): every date that had classes on the schedule, so badges.js can spot holiday closures.
-- 3. admin_class_happened(slot): the admin marks a past class that was removed in error as held, so it
--    shows as attended and counts everywhere again.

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
    'st', case when c.removed_at is null then r.status else 'removed' end,
    'cv', r.cancelled_via,
    'ca', r.completed_at,
    'r', r.rule_id is not null
  ) order by c.starts_at), '[]'::jsonb)
  from public.requests r
  join public.classes c on c.slot_id = r.slot_id
  where r.user_id = auth.uid()
    and c.starts_at < now() + interval '8 days'
    and ((r.status in ('booked', 'cancelled') and c.removed_at is null)
      or (r.status = 'booked' and c.removed_at >= c.starts_at - interval '24 hours'));
$$;
revoke all on function public.my_class_history() from public, anon;
grant execute on function public.my_class_history() to authenticated;

create or replace function public.class_history_for(uid uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    's', c.starts_at, 'd', c.local_date, 't', c.local_time, 'w', c.weekday, 'n', c.name, 'i', c.instructor,
    'f', c.format, 'st', case when c.removed_at is null then r.status else 'removed' end,
    'cv', r.cancelled_via, 'ca', r.completed_at, 'r', r.rule_id is not null
  ) order by c.starts_at), '[]'::jsonb)
  from public.requests r
  join public.classes c on c.slot_id = r.slot_id
  where r.user_id = uid
    and c.starts_at < now() + interval '8 days'
    and ((r.status in ('booked', 'cancelled') and c.removed_at is null)
      or (r.status = 'booked' and c.removed_at >= c.starts_at - interval '24 hours'));
$$;
revoke all on function public.class_history_for(uuid) from public, anon, authenticated;
grant execute on function public.class_history_for(uuid) to service_role;

create or replace function public.class_days()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(d order by d), '[]'::jsonb)
  from (select distinct c.local_date as d from public.classes c where c.removed_at is null) x;
$$;
revoke all on function public.class_days() from public, anon;
grant execute on function public.class_days() to authenticated, service_role;

create or replace function public.admin_class_happened(p_slot bigint)
returns int
language plpgsql
security definer
set search_path = ''
as $$
declare n int;
begin
  if not public.is_admin() then raise exception 'Only the admin can change this.'; end if;
  update public.classes set removed_at = null
   where slot_id = p_slot and removed_at is not null and starts_at <= now();
  get diagnostics n = row_count;
  if n = 0 then raise exception 'Only a class that has started and was removed from the schedule can be marked as held.'; end if;
  delete from public.class_changes where slot_id = p_slot and kind = 'removed';
  return n;
end $$;
revoke all on function public.admin_class_happened(bigint) from public, anon;
grant execute on function public.admin_class_happened(bigint) to authenticated;
