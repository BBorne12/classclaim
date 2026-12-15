-- "Remind me when it opens": for members who'd rather book themselves. Instead of booking,
-- ClassClaim sends a notification (or an email, if the member has no notifications on) the moment
-- booking opens, with a button to book. One-time reminders are for a single class; weekly ones
-- add a reminder for every upcoming class at that day and time, like weekly auto-book does.
-- Reminders don't take a spot, so they don't count toward the weekly auto-book limit.

create table if not exists public.reminder_rules (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references public.profiles on delete cascade,
  class_name  text not null,
  weekday     smallint not null check (weekday between 0 and 6),
  local_time  text not null check (local_time ~ '^\d\d:\d\d$'),
  created_at  timestamptz not null default now(),
  unique (user_id, class_name, weekday, local_time)
);

create table if not exists public.open_reminders (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references public.profiles on delete cascade,
  slot_id     bigint not null references public.classes on delete cascade,
  rule_id     uuid references public.reminder_rules on delete cascade,
  status      text not null default 'pending' check (status in ('pending', 'sent', 'cancelled')),
  sent_at     timestamptz,
  created_at  timestamptz not null default now(),
  unique (user_id, slot_id)
);
create index if not exists open_reminders_pending on public.open_reminders (status) where status = 'pending';

alter table public.reminder_rules enable row level security;
alter table public.open_reminders enable row level security;
grant all on public.reminder_rules, public.open_reminders to service_role;
revoke all on public.reminder_rules, public.open_reminders from anon, authenticated;

-- Weekly reminders: add and remove your own.
grant select, insert, delete on public.reminder_rules to authenticated;
create policy "own reminder rules" on public.reminder_rules for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- One-time reminders: read, add and cancel (or set again) your own, only before they're sent.
grant select, insert on public.open_reminders to authenticated;
grant update (status) on public.open_reminders to authenticated;
create policy "read own reminders" on public.open_reminders for select to authenticated
  using (user_id = auth.uid());
create policy "add own reminders" on public.open_reminders for insert to authenticated
  with check (user_id = auth.uid() and status = 'pending' and rule_id is null);
create policy "change own reminders" on public.open_reminders for update to authenticated
  using (user_id = auth.uid() and status in ('pending', 'cancelled'))
  with check (user_id = auth.uid() and status in ('pending', 'cancelled'));

-- A reminder only makes sense before booking opens.
create or replace function public.on_open_reminder_check() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.status = 'pending' and (tg_op = 'INSERT' or old.status <> 'pending') and exists (
    select 1 from public.classes c where c.slot_id = new.slot_id and (c.opens_at <= now() or c.removed_at is not null)
  ) then
    raise exception 'Booking for this class is already open, so there''s nothing to remind you about.' using errcode = 'P0001';
  end if;
  return new;
end $$;
drop trigger if exists open_reminders_check on public.open_reminders;
create trigger open_reminders_check before insert or update on public.open_reminders
  for each row execute function public.on_open_reminder_check();

-- Turn weekly reminders into one reminder per upcoming class that hasn't opened yet.
create or replace function public.materialize_reminders() returns int
language sql security definer set search_path = '' as $$
  with ins as (
    insert into public.open_reminders (user_id, slot_id, rule_id)
    select r.user_id, c.slot_id, r.id
    from public.reminder_rules r
    join public.classes c
      on lower(c.name) = lower(r.class_name) and c.weekday = r.weekday and c.local_time = r.local_time
    where c.removed_at is null and c.opens_at > now()
    on conflict (user_id, slot_id) do nothing
    returning 1
  )
  select count(*)::int from ins
$$;

create or replace function public.on_reminder_rule_save() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform public.materialize_reminders();
  return null;
end $$;
drop trigger if exists reminder_rules_saved on public.reminder_rules;
create trigger reminder_rules_saved after insert on public.reminder_rules
  for each row execute function public.on_reminder_rule_save();

-- Claim reminders for classes opening within the next minute or so, so each goes out once.
create or replace function public.claim_due_reminders(lookahead_seconds int)
returns table (user_id uuid, slot_id bigint, name text, starts_at timestamptz, opens_at timestamptz,
               instructor text, room text, email text)
language sql security definer set search_path = '' as $$
  update public.open_reminders o
     set status = 'sent', sent_at = now()
    from public.classes c, public.profiles p
   where c.slot_id = o.slot_id and p.id = o.user_id
     and o.status = 'pending'
     and c.removed_at is null
     and c.starts_at > now()
     and c.opens_at <= now() + make_interval(secs => lookahead_seconds)
  returning o.user_id, o.slot_id, c.name, c.starts_at, c.opens_at, c.instructor, c.room, p.email
$$;

revoke execute on function public.materialize_reminders(), public.claim_due_reminders(int) from public, anon, authenticated;
grant execute on function public.materialize_reminders(), public.claim_due_reminders(int) to service_role;
