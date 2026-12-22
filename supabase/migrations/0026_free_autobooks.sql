-- Classes that rarely fill don't count toward a member's weekly AutoBook limit.
--
-- A class (name + weekday + time) is free when it filled no more than once in the last 4 times
-- it was held (removed or cancelled dates don't count as held). With only 2 on record it must
-- not have filled at all; with fewer than 2 it counts. "Filled" means every spot was taken at
-- some point, even if someone cancelled later.
-- Rechecked once a week. The admin can override any class. Popular (limited) classes always count.
--
-- Nobody loses an AutoBook: when a free class starts to fill it uses one of the member's spots,
-- and they can't add another class that counts until they're back under.
-- total_limit is the overall cap on weekly AutoBooks per member, free ones included.

alter table public.app_settings add column if not exists total_limit int not null default 15
  check (total_limit between 1 and 60);
grant update (total_limit) on public.app_settings to authenticated; -- the admin-only policy still applies

create table if not exists public.class_quota (
  name_key   text not null,
  weekday    smallint not null check (weekday between 0 and 6),
  local_time text not null check (local_time ~ '^\d\d:\d\d$'),
  held       int not null default 0,       -- how many of the last 4 dates are on record
  filled     int not null default 0,       -- how many of those filled
  free       boolean not null default false,
  override   text check (override in ('free', 'counts')), -- the admin's choice; null = automatic
  checked_at timestamptz not null default now(),
  primary key (name_key, weekday, local_time)
);
alter table public.class_quota enable row level security;
-- No policies: members read it through class_quotas(); the admin changes it through set_class_quota().
revoke all on public.class_quota from anon, authenticated;
grant all on public.class_quota to service_role;

-- Weekly: look at the last 4 times each class was held (within 10 weeks) and update the table.
create or replace function public.refresh_class_quota() returns void
language plpgsql security definer set search_path = '' as $$
begin
  create temp table _quota on commit drop as
    select x.k, x.w, x.t, count(*)::int held, (count(*) filter (where x.was_full))::int filled
    from (
      select lower(btrim(c.name)) k, c.weekday w, c.local_time t,
        (c.booked >= c.capacity or exists (select 1 from public.class_snapshots s
          where s.slot_id = c.slot_id and s.capacity > 0 and s.booked >= s.capacity)) was_full,
        row_number() over (partition by lower(btrim(c.name)), c.weekday, c.local_time order by c.starts_at desc) rn
      from public.classes c
      where c.removed_at is null and c.capacity > 0
        and c.starts_at < now() and c.starts_at > now() - interval '70 days'
    ) x
    where x.rn <= 4
    group by 1, 2, 3;

  insert into public.class_quota as q (name_key, weekday, local_time, held, filled, free, checked_at)
  select k, w, t, held, filled, (held >= 3 and filled <= 1) or (held = 2 and filled = 0), now() from pg_temp._quota
  on conflict (name_key, weekday, local_time)
    do update set held = excluded.held, filled = excluded.filled, free = excluded.free, checked_at = excluded.checked_at;

  -- No longer held: forget it, or keep only the admin's choice.
  delete from public.class_quota q where q.override is null
    and not exists (select 1 from pg_temp._quota n where n.k = q.name_key and n.w = q.weekday and n.t = q.local_time);
  update public.class_quota q set held = 0, filled = 0, free = false, checked_at = now()
   where not exists (select 1 from pg_temp._quota n where n.k = q.name_key and n.w = q.weekday and n.t = q.local_time);
  drop table pg_temp._quota;
end $$;
revoke execute on function public.refresh_class_quota() from public, anon, authenticated;
grant execute on function public.refresh_class_quota() to service_role;

-- Does this class use one of a member's weekly spots?
create or replace function public.class_counts(p_name text, p_weekday int, p_time text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.class_limits l
                 where l.name_key = lower(btrim(p_name)) and l.weekday = p_weekday and l.local_time = p_time)
    or not coalesce((select case q.override when 'free' then true when 'counts' then false else q.free end
                     from public.class_quota q
                     where q.name_key = lower(btrim(p_name)) and q.weekday = p_weekday and q.local_time = p_time), false)
$$;
revoke execute on function public.class_counts(text, int, text) from public, anon, authenticated;
grant execute on function public.class_counts(text, int, text) to service_role;

-- The weekly limit now looks only at classes that count, plus an overall cap.
-- Admins and trusted members stay exempt.
create or replace function public.on_rule_limit() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  n int; counted int;
  cap int := coalesce((select total_limit from public.app_settings where id = 1), 15);
begin
  if not new.active or (tg_op = 'UPDATE' and old.active) then return new; end if;
  if exists (select 1 from public.profiles p where p.id = new.user_id and (p.is_admin or p.trusted)) then return new; end if;
  select count(*), count(*) filter (where public.class_counts(r.class_name, r.weekday, r.local_time)) into n, counted
    from public.rules r where r.user_id = new.user_id and r.active and r.id <> new.id;
  if n >= cap then
    raise exception 'You can have up to % weekly classes on AutoBook in all. Turn one off or remove it first.', cap
      using errcode = 'P0001';
  end if;
  if counted >= public.weekly_limit() and public.class_counts(new.class_name, new.weekday, new.local_time) then
    raise exception 'This class counts toward your limit of % weekly AutoBook classes, and you''ve used them all. Turn one off first, or choose a class that rarely fills: those don''t count.', public.weekly_limit()
      using errcode = 'P0001';
  end if;
  return new;
end $$;

-- What members see for each class: whether it counts, and why. No names or member data.
create or replace function public.class_quotas() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('n', q.name_key, 'w', q.weekday, 't', q.local_time,
    'held', q.held, 'filled', q.filled, 'o', q.override,
    'counts', public.class_counts(q.name_key, q.weekday, q.local_time))), '[]'::jsonb)
  from public.class_quota q
$$;
revoke execute on function public.class_quotas() from public, anon;
grant execute on function public.class_quotas() to authenticated;

-- Admin: 'free', 'counts', or 'auto' to go back to the weekly check.
create or replace function public.set_class_quota(p_name text, p_weekday int, p_time text, p_mode text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_admin() then raise exception 'Only the admin can change this.'; end if;
  if p_mode is null or p_mode not in ('free', 'counts', 'auto') then raise exception 'Unknown choice.'; end if;
  insert into public.class_quota as q (name_key, weekday, local_time, override)
  values (lower(btrim(p_name)), p_weekday, p_time, nullif(p_mode, 'auto'))
  on conflict (name_key, weekday, local_time) do update set override = excluded.override;
end $$;
revoke execute on function public.set_class_quota(text, int, text, text) from public, anon;
grant execute on function public.set_class_quota(text, int, text, text) to authenticated;

-- First check now, then every Monday early morning (Indianapolis time).
select public.refresh_class_quota();
select cron.unschedule('classclaim-quota') where exists (select 1 from cron.job where jobname = 'classclaim-quota');
select cron.schedule('classclaim-quota', '30 7 * * 1', $$select public.refresh_class_quota()$$);
