-- Monthly check-in for weekly auto-booking.
-- On the 1st (Indianapolis time) members confirm the weekly classes they still want; anything
-- not confirmed by the end of the 5th is paused ("lapsed"). Pausing only stops new weeks from
-- being added: classes already scheduled still book. Admins and trusted members are exempt.
-- Rules created or turned back on in the 14 days before the 1st count as confirmed.

alter table public.rules add column if not exists confirmed_at timestamptz not null default now();
alter table public.rules add column if not exists lapsed boolean not null default false;
alter table public.rules add column if not exists lapsed_at timestamptz;

alter table public.profiles add column if not exists trusted boolean not null default false;
alter table public.profiles add column if not exists confirm_email boolean not null default true;
alter table public.profiles add column if not exists confirm_notice_on date;     -- last day a reminder went out
alter table public.profiles add column if not exists confirm_notice_cycle date;  -- the month (its 1st) it was for
grant update (confirm_email) on public.profiles to authenticated;

-- Members can change only these on their own rules; confirming goes through confirm_rules().
revoke update on public.rules from authenticated;
grant update (active, join_waitlist) on public.rules to authenticated;

-- New rules, and rules switched back on, count as just confirmed.
create or replace function public.on_rule_stamp() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' or (new.active and not old.active) then
    new.confirmed_at := now(); new.lapsed := false; new.lapsed_at := null;
  end if;
  return new;
end $$;
drop trigger if exists rules_stamp on public.rules;
create trigger rules_stamp before insert or update on public.rules
  for each row execute function public.on_rule_stamp();

-- Paused rules stop adding new weeks.
create or replace function public.materialize_rules() returns int
language sql security definer set search_path = '' as $$
  with ins as (
    insert into public.requests (user_id, slot_id, rule_id, join_waitlist)
    select r.user_id, c.slot_id, r.id, r.join_waitlist
    from public.rules r
    join public.classes c
      on lower(c.name) = lower(r.class_name) and c.weekday = r.weekday and c.local_time = r.local_time
    where r.active and not r.lapsed and c.removed_at is null and c.starts_at > now()
    on conflict (user_id, slot_id) do nothing
    returning 1
  )
  select count(*)::int from ins
$$;

-- The current check-in month (its 1st) and the confirmation cutoff, in the center's time zone.
create or replace function public.checkin_cycle() returns date
language sql stable set search_path = '' as $$
  select date_trunc('month', now() at time zone 'America/Indiana/Indianapolis')::date
$$;

-- Rules that still need confirming this month (exempt members left out).
create or replace function public.rules_pending_confirm()
returns table (user_id uuid, rule_id uuid, class_name text, weekday smallint, local_time text)
language sql stable security definer set search_path = '' as $$
  select r.user_id, r.id, r.class_name, r.weekday, r.local_time
    from public.rules r join public.profiles p on p.id = r.user_id
   where r.active and not r.lapsed and not p.is_admin and not p.trusted
     and r.confirmed_at < ((public.checkin_cycle() - 14)::timestamp at time zone 'America/Indiana/Indianapolis')
   order by r.user_id, r.weekday, r.local_time
$$;

-- After the 5th: pause what wasn't confirmed, for members who were reminded this month.
create or replace function public.lapse_unconfirmed()
returns table (user_id uuid, rule_id uuid, class_name text, weekday smallint, local_time text)
language sql security definer set search_path = '' as $$
  update public.rules r set lapsed = true, lapsed_at = now()
    from public.rules_pending_confirm() pc join public.profiles p on p.id = pc.user_id
   where r.id = pc.rule_id and p.confirm_notice_cycle = public.checkin_cycle()
  returning r.user_id, r.id, r.class_name, r.weekday, r.local_time
$$;

-- Confirm (and un-pause) someone's rules: all of them, or just the ones listed.
create or replace function public.confirm_rules_for(uid uuid, rule_ids uuid[] default null) returns int
language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  update public.rules set confirmed_at = now(), lapsed = false, lapsed_at = null
   where user_id = uid and active and (rule_ids is null or id = any(rule_ids));
  get diagnostics n = row_count;
  perform public.materialize_rules();
  return n;
end $$;

create or replace function public.confirm_rules(rule_ids uuid[] default null) returns int
language sql security definer set search_path = '' as $$
  select public.confirm_rules_for(auth.uid(), rule_ids)
$$;

-- Admin: mark a member as trusted (no monthly check-in).
create or replace function public.set_trusted(uid uuid, value boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_admin() then raise exception 'Only the admin can change this.'; end if;
  update public.profiles set trusted = value where id = uid;
  -- Losing trusted status starts the clock fresh rather than pausing anything right away.
  if not value then update public.rules set confirmed_at = now() where user_id = uid; end if;
end $$;

revoke execute on function public.rules_pending_confirm(), public.lapse_unconfirmed(),
  public.confirm_rules_for(uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.rules_pending_confirm(), public.lapse_unconfirmed(),
  public.confirm_rules_for(uuid, uuid[]) to service_role;
revoke execute on function public.confirm_rules(uuid[]), public.set_trusted(uuid, boolean) from public, anon;
grant execute on function public.confirm_rules(uuid[]), public.set_trusted(uuid, boolean) to authenticated;
