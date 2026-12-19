-- Popular class limits. On classes the admin marks as popular (ones that fill within about
-- an hour of booking opening), only a share of the spots (50% by default) can be held by
-- ClassClaim auto-books: weekly auto-books, plus one-off "auto-book when it opens" requests
-- for a single date. Classes that aren't marked stay unlimited.
--
-- When a limited class's weekly auto-book spots are taken, members can join a line. When a
-- spot frees up, the first person in line is offered it (held for them for 24 hours) by a
-- notification or email; the hourly job makes the offers (see offerLimitSpots in the api function).
--
-- Nobody loses a weekly auto-book they already have: the limit only stops new ones.
-- Also makes the per-member weekly limit (was a fixed 6) a setting the admin can change.

alter table public.app_settings add column if not exists popular_share int not null default 50
  check (popular_share between 10 and 100);
alter table public.app_settings add column if not exists weekly_limit int not null default 6
  check (weekly_limit between 1 and 30);
grant update (popular_share, weekly_limit) on public.app_settings to authenticated; -- the admin-only policy still applies

create or replace function public.weekly_limit() returns int language sql stable set search_path = '' as $$
  select coalesce((select weekly_limit from public.app_settings where id = 1), 6)
$$;

-- Classes (by name, weekday and start time) the admin has limited.
create table if not exists public.class_limits (
  class_name text not null,
  name_key   text generated always as (lower(btrim(class_name))) stored,
  weekday    smallint not null check (weekday between 0 and 6),
  local_time text not null check (local_time ~ '^\d\d:\d\d$'),
  created_at timestamptz not null default now(),
  primary key (name_key, weekday, local_time)
);
alter table public.class_limits enable row level security;
-- No policies: members see counts through limits_status(); the admin changes them through set_class_limit().
grant all on public.class_limits to service_role;

-- The line for a weekly spot. offered_at/expires_at are set when a spot is held for the person.
create table if not exists public.limit_waits (
  user_id    uuid not null default auth.uid() references public.profiles on delete cascade,
  class_name text not null,
  name_key   text generated always as (lower(btrim(class_name))) stored,
  weekday    smallint not null check (weekday between 0 and 6),
  local_time text not null check (local_time ~ '^\d\d:\d\d$'),
  created_at timestamptz not null default now(),
  offered_at timestamptz,
  expires_at timestamptz,
  primary key (user_id, name_key, weekday, local_time)
);
alter table public.limit_waits enable row level security;
drop policy if exists "own place in line" on public.limit_waits;
create policy "own place in line" on public.limit_waits for select to authenticated using (user_id = auth.uid());
drop policy if exists "join the line" on public.limit_waits;
create policy "join the line" on public.limit_waits for insert to authenticated
  with check (user_id = auth.uid() and offered_at is null and expires_at is null
    and exists (select 1 from public.class_limits l
                where l.name_key = lower(btrim(limit_waits.class_name)) and l.weekday = limit_waits.weekday and l.local_time = limit_waits.local_time));
drop policy if exists "leave the line" on public.limit_waits;
create policy "leave the line" on public.limit_waits for delete to authenticated using (user_id = auth.uid());
revoke all on public.limit_waits from anon;
grant select, delete on public.limit_waits to authenticated;
grant insert (class_name, weekday, local_time) on public.limit_waits to authenticated;
grant all on public.limit_waits to service_role;

-- Room left for `uid` on a limited class: for weekly auto-book (slot null) or for a
-- one-off auto-book on one date (slot given). Null when the class isn't limited.
-- Counts other people only, so a person's own auto-book never blocks them.
--   weekly:  others' active weekly auto-books
--   held:    spots held for others who were offered one (24 hours)
--   ahead:   others in line before uid who haven't been offered yet (no jumping the line)
--   oneoff:  others' one-off auto-books waiting for that date to open (slot only)
create or replace function public.limit_room(p_name text, p_weekday int, p_time text, p_slot bigint, p_uid uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  k text := lower(btrim(p_name));
  share int := coalesce((select popular_share from public.app_settings where id = 1), 50);
  capacity int; cap int; weekly int; held int; ahead int; oneoff int := 0; my_since timestamptz;
begin
  if not exists (select 1 from public.class_limits l where l.name_key = k and l.weekday = p_weekday and l.local_time = p_time) then
    return null;
  end if;
  if p_slot is not null then
    select c.capacity into capacity from public.classes c where c.slot_id = p_slot;
  end if;
  if capacity is null then
    select max(c.capacity) into capacity from public.classes c
     where lower(btrim(c.name)) = k and c.weekday = p_weekday and c.local_time = p_time
       and c.removed_at is null and c.starts_at > now();
  end if;
  if capacity is null then
    select c.capacity into capacity from public.classes c
     where lower(btrim(c.name)) = k and c.weekday = p_weekday and c.local_time = p_time
     order by c.starts_at desc limit 1;
  end if;
  cap := greatest(1, floor(coalesce(capacity, 0) * share / 100.0)::int);

  select count(distinct r.user_id) into weekly from public.rules r
   where lower(btrim(r.class_name)) = k and r.weekday = p_weekday and r.local_time = p_time
     and r.active and not r.lapsed and r.user_id is distinct from p_uid;
  select count(*) into held from public.limit_waits w
   where w.name_key = k and w.weekday = p_weekday and w.local_time = p_time
     and w.expires_at > now() and w.user_id is distinct from p_uid;
  select w.created_at into my_since from public.limit_waits w
   where w.name_key = k and w.weekday = p_weekday and w.local_time = p_time and w.user_id = p_uid;
  select count(*) into ahead from public.limit_waits w
   where w.name_key = k and w.weekday = p_weekday and w.local_time = p_time
     and w.offered_at is null and w.user_id is distinct from p_uid
     and (my_since is null or w.created_at < my_since);
  if p_slot is not null then
    select count(distinct q.user_id) into oneoff from public.requests q
     where q.slot_id = p_slot and q.status = 'scheduled' and q.user_id is distinct from p_uid
       and not exists (select 1 from public.rules r
                       where r.user_id = q.user_id and lower(btrim(r.class_name)) = k and r.weekday = p_weekday
                         and r.local_time = p_time and r.active and not r.lapsed);
  end if;
  return jsonb_build_object('cap', cap, 'weekly', weekly, 'held', held, 'ahead', ahead, 'oneoff', oneoff,
    -- One-off auto-books don't wait in line, so `ahead` only counts for weekly spots.
    'free', cap - weekly - held - oneoff - case when p_slot is null then ahead else 0 end);
end $$;
revoke execute on function public.limit_room(text, int, text, bigint, uuid) from public, anon, authenticated;
grant execute on function public.limit_room(text, int, text, bigint, uuid) to service_role;

-- New weekly auto-books on a limited class need a free spot. Turning a paused one back on counts
-- as new; confirming one paused at the monthly check-in doesn't (nobody loses what they had).
create or replace function public.on_rule_class_limit() returns trigger
language plpgsql security definer set search_path = '' as $$
declare room jsonb;
begin
  if not new.active or new.lapsed then return new; end if;
  if tg_op = 'UPDATE' and old.active and lower(btrim(old.class_name)) = lower(btrim(new.class_name))
     and old.weekday = new.weekday and old.local_time = new.local_time then
    return new;
  end if;
  room := public.limit_room(new.class_name, new.weekday, new.local_time, null, new.user_id);
  if room is not null and (room->>'free')::int <= 0 then
    raise exception 'This popular class''s weekly auto-book spots are all taken (% of %). Tap "Notify me" to get the next one that opens.',
      (room->>'cap')::int, (room->>'cap')::int using errcode = 'P0001';
  end if;
  return new;
end $$;
drop trigger if exists rules_class_limit on public.rules;
create trigger rules_class_limit before insert or update on public.rules
  for each row execute function public.on_rule_class_limit();

-- Getting a weekly spot takes you out of the line.
create or replace function public.on_rule_leave_line() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.active and not new.lapsed then
    delete from public.limit_waits w
     where w.user_id = new.user_id and w.name_key = lower(btrim(new.class_name))
       and w.weekday = new.weekday and w.local_time = new.local_time;
  end if;
  return new;
end $$;
drop trigger if exists rules_leave_line on public.rules;
create trigger rules_leave_line after insert or update on public.rules
  for each row execute function public.on_rule_leave_line();

-- What a member sees: every limited class, its counts, their place in line, and room
-- for one-off auto-books on dates that haven't opened yet. Counts only, never names.
create or replace function public.limits_status() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'n', l.class_name, 'w', l.weekday, 't', l.local_time,
    'room', public.limit_room(l.class_name, l.weekday, l.local_time, null, auth.uid()),
    'line', (select count(*) from public.limit_waits w
             where w.name_key = l.name_key and w.weekday = l.weekday and w.local_time = l.local_time and w.offered_at is null),
    'mine', (select jsonb_build_object('since', w.created_at, 'offered_at', w.offered_at, 'expires_at', w.expires_at,
               'pos', (select count(*) + 1 from public.limit_waits o
                       where o.name_key = w.name_key and o.weekday = w.weekday and o.local_time = w.local_time
                         and o.offered_at is null and o.created_at < w.created_at))
             from public.limit_waits w
             where w.user_id = auth.uid() and w.name_key = l.name_key and w.weekday = l.weekday and w.local_time = l.local_time),
    'slots', (select coalesce(jsonb_object_agg(c.slot_id::text,
                (public.limit_room(l.class_name, l.weekday, l.local_time, c.slot_id, auth.uid())->>'free')::int), '{}'::jsonb)
              from public.classes c
              where lower(btrim(c.name)) = l.name_key and c.weekday = l.weekday and c.local_time = l.local_time
                and c.removed_at is null and c.opens_at > now())
  )), '[]'::jsonb)
  from public.class_limits l
$$;
revoke execute on function public.limits_status() from public, anon;
grant execute on function public.limits_status() to authenticated;

-- Admin: mark or unmark a class. Unmarking clears its line.
create or replace function public.set_class_limit(p_name text, p_weekday int, p_time text, p_on boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_admin() then raise exception 'Only the admin can change this.'; end if;
  if p_on then
    insert into public.class_limits (class_name, weekday, local_time) values (btrim(p_name), p_weekday, p_time)
    on conflict do nothing;
  else
    delete from public.class_limits l where l.name_key = lower(btrim(p_name)) and l.weekday = p_weekday and l.local_time = p_time;
    delete from public.limit_waits w where w.name_key = lower(btrim(p_name)) and w.weekday = p_weekday and w.local_time = p_time;
  end if;
end $$;
revoke execute on function public.set_class_limit(text, int, text, boolean) from public, anon;
grant execute on function public.set_class_limit(text, int, text, boolean) to authenticated;

-- Admin: the limited classes with their numbers, and suggestions. A class is suggested when,
-- over the last 6 weeks of fill-speed tracking, it filled within about an hour of booking
-- opening at least half the times it was measured.
create or replace function public.admin_limits() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_admin() then raise exception 'Only the admin can see this.'; end if;
  return jsonb_build_object(
    'share', (select popular_share from public.app_settings where id = 1),
    'weekly_limit', (select weekly_limit from public.app_settings where id = 1),
    'limited', coalesce((
      select jsonb_agg(jsonb_build_object('n', l.class_name, 'w', l.weekday, 't', l.local_time,
        'room', public.limit_room(l.class_name, l.weekday, l.local_time, null, null),
        'line', (select count(*) from public.limit_waits w
                 where w.name_key = l.name_key and w.weekday = l.weekday and w.local_time = l.local_time))
        order by l.weekday, l.local_time)
      from public.class_limits l), '[]'::jsonb),
    'suggested', coalesce((
      select jsonb_agg(s order by (s->>'fast')::int desc, (s->>'med')::int)
      from (
        select jsonb_build_object('n', max(m.name), 'w', m.weekday, 't', m.local_time, 'cap', max(m.capacity),
          'measured', count(*), 'fast', count(*) filter (where m.ff <= 75),
          'med', percentile_disc(0.5) within group (order by coalesce(m.ff, 100000))) s
        from (
          select c.name, c.weekday, c.local_time, c.capacity,
            (select round(extract(epoch from min(sn.at) - c.opens_at) / 60)
               from public.class_snapshots sn
              where sn.slot_id = c.slot_id and sn.booked >= sn.capacity and sn.capacity > 0) ff
          from public.classes c
          where c.removed_at is null and c.opens_at < now() - interval '2 hours' and c.opens_at > now() - interval '42 days'
            and exists (select 1 from public.class_snapshots e
                        where e.slot_id = c.slot_id and e.at <= c.opens_at + interval '5 minutes' and e.booked < e.capacity)
        ) m
        where not exists (select 1 from public.class_limits l
                          where l.name_key = lower(btrim(m.name)) and l.weekday = m.weekday and l.local_time = m.local_time)
        group by lower(btrim(m.name)), m.weekday, m.local_time
        having count(*) filter (where m.ff <= 75) * 2 >= count(*) and count(*) filter (where m.ff <= 75) > 0
      ) x), '[]'::jsonb)
  );
end $$;
revoke execute on function public.admin_limits() from public, anon;
grant execute on function public.admin_limits() to authenticated;

-- Hourly: drop offers nobody took, then offer each free weekly spot to the next person in line.
-- Returns the new offers so the api function can notify those people.
create or replace function public.offer_limit_spots()
returns table (user_id uuid, class_name text, weekday smallint, local_time text, expires_at timestamptz)
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
declare l record; nxt record; room jsonb;
begin
  delete from public.limit_waits w where w.expires_at <= now();
  for l in select * from public.class_limits loop
    loop
      room := public.limit_room(l.class_name, l.weekday, l.local_time, null, null);
      -- With nobody to exclude, `ahead` counts everyone not yet offered; add them back to get the free spots.
      exit when room is null or (room->>'free')::int + (room->>'ahead')::int <= 0;
      select w.* into nxt from public.limit_waits w
       where w.name_key = l.name_key and w.weekday = l.weekday and w.local_time = l.local_time and w.offered_at is null
       order by w.created_at limit 1;
      exit when not found;
      update public.limit_waits w set offered_at = now(), expires_at = now() + interval '24 hours'
       where w.user_id = nxt.user_id and w.name_key = nxt.name_key and w.weekday = nxt.weekday and w.local_time = nxt.local_time;
      user_id := nxt.user_id; class_name := l.class_name; weekday := l.weekday; local_time := l.local_time;
      expires_at := now() + interval '24 hours';
      return next;
    end loop;
  end loop;
end $$;
revoke execute on function public.offer_limit_spots() from public, anon, authenticated;
grant execute on function public.offer_limit_spots() to service_role;

-- Start with the classes that filled within an hour on the first weekend of tracking (Dec 2026).
insert into public.class_limits (class_name, weekday, local_time) values
  ('Aqua Tabata', 5, '09:30'),
  ('Cycle', 6, '08:30'),
  ('Strictly Strength', 6, '09:30'),
  ('Strictly Strength', 6, '10:30')
on conflict do nothing;
