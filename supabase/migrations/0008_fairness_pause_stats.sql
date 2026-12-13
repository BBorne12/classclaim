-- Fairness and trust: a cap on weekly auto-books, an admin "pause all booking" switch,
-- a record of how spots were given back, and the numbers for the Admin page.

-- Emergency stop: while on, ClassClaim doesn't contact the class site at all.
alter table public.app_settings add column if not exists booking_paused boolean not null default false;
grant update (booking_paused) on public.app_settings to authenticated; -- the admin-only policy still applies

-- How a booking was given back: 'app' (in ClassClaim) or 'link' (an email or notification button).
alter table public.requests add column if not exists cancelled_via text;

-- At most 6 weekly auto-books per member (admins and trusted members are exempt).
create or replace function public.weekly_limit() returns int language sql immutable set search_path = '' as $$ select 6 $$;

create or replace function public.on_rule_limit() returns trigger
language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  if not new.active or (tg_op = 'UPDATE' and old.active) then return new; end if;
  if exists (select 1 from public.profiles p where p.id = new.user_id and (p.is_admin or p.trusted)) then return new; end if;
  select count(*) into n from public.rules where user_id = new.user_id and active and id <> new.id;
  if n >= public.weekly_limit() then
    raise exception 'You can auto-book up to % weekly classes. Turn one off or remove it first.', public.weekly_limit()
      using errcode = 'P0001';
  end if;
  return new;
end $$;
drop trigger if exists rules_limit on public.rules;
create trigger rules_limit before insert or update on public.rules
  for each row execute function public.on_rule_limit();

-- Numbers for the Admin page: last 30 days and all time.
create or replace function public.admin_stats() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare since timestamptz := now() - interval '30 days';
begin
  if not public.is_admin() then raise exception 'Only the admin can see this.'; end if;
  return jsonb_build_object(
    'members',        (select count(*) from public.profiles),
    'members_30',     (select count(*) from public.profiles where created_at >= since),
    'weekly',         (select count(*) from public.rules where active and not lapsed),
    'weekly_people',  (select count(distinct user_id) from public.rules where active and not lapsed),
    -- Booked or waitlisted by ClassClaim (not ones people made on the class site themselves).
    'booked_30',      (select count(*) from public.requests where status in ('booked', 'waitlisted') and completed_at >= since
                         and coalesce(message, '') not in ('Booked directly on SuperSaaS.', 'Registered on SuperSaaS.')),
    'booked_all',     (select count(*) from public.requests where status in ('booked', 'waitlisted')
                         and coalesce(message, '') not in ('Booked directly on SuperSaaS.', 'Registered on SuperSaaS.')),
    -- Spots given back: cancelled through ClassClaim.
    'released_30',    (select count(*) from public.requests where status = 'cancelled' and message = 'Cancelled from ClassClaim.' and completed_at >= since),
    'released_all',   (select count(*) from public.requests where status = 'cancelled' and message = 'Cancelled from ClassClaim.'),
    'released_link_30', (select count(*) from public.requests where status = 'cancelled' and cancelled_via = 'link' and completed_at >= since),
    -- Auto-bookings skipped before they happened (the spot was never taken).
    'skipped_30',     (select count(*) from public.requests where status = 'skipped' and completed_at >= since),
    'skipped_all',    (select count(*) from public.requests where status = 'skipped'),
    -- Weekly classes paused because nobody confirmed them at the monthly check-in.
    'paused_30',      (select count(*) from public.rules where lapsed_at >= since),
    'paused_all',     (select count(*) from public.rules where lapsed_at is not null)
  );
end $$;
revoke execute on function public.admin_stats() from public, anon;
grant execute on function public.admin_stats() to authenticated;
