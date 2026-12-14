-- Weekly auto-book follows a class that's been renamed for a week (e.g. "Cycle" listed as
-- "Reindeer Ride"). When a rule finds no class with its name at its day and time on some date,
-- it books the one class at that day and time in the same room and category as the rule's usual
-- class, and marks it as a stand-in so the member is told and can skip it.

alter table public.requests add column if not exists stand_in_for text;            -- the rule's class name
alter table public.requests add column if not exists stand_in_notified boolean not null default false;

create or replace function public.materialize_rules() returns int
language sql security definer set search_path = '' as $$
  with exact as (
    insert into public.requests (user_id, slot_id, rule_id, join_waitlist)
    select r.user_id, c.slot_id, r.id, r.join_waitlist
    from public.rules r
    join public.classes c
      on lower(c.name) = lower(r.class_name) and c.weekday = r.weekday and c.local_time = r.local_time
    where r.active and not r.lapsed and c.removed_at is null and c.starts_at > now()
    on conflict (user_id, slot_id) do nothing
    returning 1
  ),
  -- Where and what kind of class each rule usually is (its most recent class by that name).
  usual as (
    select distinct on (r.id) r.id as rule_id, c.room, c.format
    from public.rules r
    join public.classes c
      on lower(c.name) = lower(r.class_name) and c.weekday = r.weekday and c.local_time = r.local_time
    where r.active and not r.lapsed and c.room is not null
    order by r.id, c.starts_at desc
  ),
  -- Dates with no class by the rule's name, but a differently named one in the same room and category.
  cand as (
    select r.id as rule_id, r.user_id, r.join_waitlist, r.class_name, c.slot_id,
           count(*) over (partition by r.id, c.local_date) as n
    from public.rules r
    join usual u on u.rule_id = r.id
    join public.classes c
      on c.weekday = r.weekday and c.local_time = r.local_time and c.room = u.room
     and c.format is not distinct from u.format and lower(c.name) <> lower(r.class_name)
    where r.active and not r.lapsed and c.removed_at is null and c.starts_at > now()
      and not exists (select 1 from public.classes e
                       where e.local_date = c.local_date and e.local_time = r.local_time
                         and lower(e.name) = lower(r.class_name) and e.removed_at is null)
  ),
  stand as (
    insert into public.requests (user_id, slot_id, rule_id, join_waitlist, stand_in_for)
    select user_id, slot_id, rule_id, join_waitlist, class_name from cand where n = 1 -- never guess between two
    on conflict (user_id, slot_id) do nothing
    returning 1
  )
  select ((select count(*) from exact) + (select count(*) from stand))::int
$$;
