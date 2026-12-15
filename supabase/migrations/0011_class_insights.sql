-- Class insights for the admin: how full classes get, how long the waitlists run,
-- and (from now on) how fast they fill after booking opens.

-- A row each time the hourly sync sees a class's numbers change.
create table if not exists public.class_snapshots (
  slot_id  bigint not null references public.classes (slot_id) on delete cascade,
  at       timestamptz not null default clock_timestamp(),
  capacity int,
  booked   int,
  waitlist int,
  primary key (slot_id, at)
);
alter table public.class_snapshots enable row level security;
-- No policies: only admin_insights() (security definer) reads it.

create or replace function public.on_class_snapshot() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'UPDATE' and old.booked is not distinct from new.booked and old.waitlist is not distinct from new.waitlist
     and old.capacity is not distinct from new.capacity then
    return new;
  end if;
  insert into public.class_snapshots (slot_id, capacity, booked, waitlist)
  values (new.slot_id, new.capacity, new.booked, new.waitlist)
  on conflict do nothing;
  return new;
end $$;
drop trigger if exists classes_snapshot on public.classes;
create trigger classes_snapshot after insert or update of booked, waitlist, capacity on public.classes
  for each row execute function public.on_class_snapshot();

-- Starting point: today's numbers for every class still to come.
insert into public.class_snapshots (slot_id, capacity, booked, waitlist)
select slot_id, capacity, booked, waitlist from public.classes where starts_at > now()
on conflict do nothing;

-- Every class that has happened in the last `days` days, with its final numbers.
-- ff: minutes from booking opening until it was first seen full (only when it was
--     seen not full at or before opening, so the clock started at a known point).
-- cc: how many ClassClaim members were booked into it.
create or replace function public.admin_insights(days int default 400) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_admin() then raise exception 'Only the admin can see this.'; end if;
  return jsonb_build_object(
    'tracking_since', (select min(at) from public.class_snapshots),
    'classes', coalesce((
      select jsonb_agg(jsonb_build_object(
        's', c.slot_id, 'n', c.name, 'i', c.instructor, 'r', c.room, 'f', c.format,
        'w', c.weekday, 't', c.local_time, 'd', c.starts_at, 'o', c.opens_at,
        'cap', c.capacity, 'b', c.booked, 'wl', c.waitlist, 'x', c.removed_at is not null,
        'ff', (select case when min(sn.at) is not null then greatest(0, round(extract(epoch from min(sn.at) - c.opens_at) / 60)) end
               from public.class_snapshots sn
               where sn.slot_id = c.slot_id and sn.booked >= sn.capacity and sn.capacity > 0
                 and exists (select 1 from public.class_snapshots e
                             where e.slot_id = c.slot_id and e.at <= c.opens_at + interval '5 minutes' and e.booked < e.capacity)),
        'cc', (select count(*) from public.requests q where q.slot_id = c.slot_id and q.status = 'booked')
      ) order by c.starts_at)
      from public.classes c
      where c.starts_at < now() and c.starts_at >= now() - make_interval(days => days)), '[]'::jsonb)
  );
end $$;
revoke execute on function public.admin_insights(int) from public, anon;
grant execute on function public.admin_insights(int) to authenticated;

-- The 5 AM readings: update just the counts (the snapshot trigger records any change).
create or replace function public.apply_class_counts(rows jsonb) returns int
language sql security definer set search_path = '' as $$
  with u as (
    update public.classes c
       set capacity = (r->>'capacity')::int, booked = (r->>'booked')::int, waitlist = (r->>'waitlist')::int
      from jsonb_array_elements(rows) r
     where c.slot_id = (r->>'slot_id')::bigint
       and (c.capacity, c.booked, c.waitlist) is distinct from ((r->>'capacity')::int, (r->>'booked')::int, (r->>'waitlist')::int)
    returning 1)
  select count(*)::int from u
$$;
revoke execute on function public.apply_class_counts(jsonb) from public, anon, authenticated;
grant execute on function public.apply_class_counts(jsonb) to service_role;

-- Ask for a reading a few times in the first 45 minutes of every hour; the function only
-- contacts the class site in the hour booking opens.
select cron.unschedule('classclaim-peek') where exists (select 1 from cron.job where jobname = 'classclaim-peek');
select cron.schedule('classclaim-peek', '1,2,3,5,10,15,30,45 * * * *', $$select public.call_classclaim('peek')$$);
