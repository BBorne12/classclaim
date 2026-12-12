-- ClassClaim database schema.
-- Run this once in the Supabase SQL editor (or with `supabase db push`).
-- Every table has row-level security: people see only their own plans; classes are
-- readable by any signed-in member; only the server (service role) writes bookings.

-- ---------------------------------------------------------------------------
-- Members
create table public.profiles (
  id           uuid primary key references auth.users on delete cascade,
  email        text not null unique,
  full_name    text,                 -- name as it appears on SuperSaaS
  is_admin     boolean not null default false,
  notify_email boolean not null default true,
  linked_at    timestamptz,          -- last time we confirmed the SuperSaaS account
  created_at   timestamptz not null default now()
);

create function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, email) values (new.id, lower(new.email))
  on conflict (id) do nothing;
  return new;
end $$;

create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

create function public.is_admin() returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select is_admin from public.profiles where id = auth.uid()), false)
$$;

-- ---------------------------------------------------------------------------
-- The class schedule, mirrored from SuperSaaS by the sync job
create table public.classes (
  slot_id       bigint primary key,   -- SuperSaaS id for this class occurrence
  name          text not null,
  instructor    text,
  description   text,
  room          text,
  format        int,                  -- color group: 1 cardio, 2 mind/body, 4 strength, 10 aqua, 14 seniors
  capacity      int,
  booked        int,
  waitlist      int,
  starts_at     timestamptz not null,
  ends_at       timestamptz not null,
  opens_at      timestamptz not null, -- when booking opens
  local_date    date not null,
  local_time    text not null,        -- 'HH:MM' in the center's time zone
  weekday       smallint not null,    -- 0 = Sunday
  removed_at    timestamptz,          -- set when the class disappears from the schedule
  first_seen_at timestamptz not null default now(),
  last_seen_at  timestamptz not null default now()
);
create index classes_starts_at on public.classes (starts_at);
create index classes_match on public.classes (lower(name), weekday, local_time);

create table public.class_changes (
  id          bigint generated always as identity primary key,
  slot_id     bigint not null,
  class_name  text,
  starts_at   timestamptz,
  kind        text not null check (kind in ('removed', 'restored', 'time', 'instructor', 'name', 'room')),
  old_value   text,
  new_value   text,
  detected_at timestamptz not null default now()
);
create index class_changes_detected on public.class_changes (detected_at desc);

create table public.site_status (
  id              int primary key default 1 check (id = 1),
  last_sync_at    timestamptz,
  last_sync_ok    boolean,
  last_sync_error text,
  lead_hours      int,
  open_minutes    jsonb,
  class_count     int
);

-- ---------------------------------------------------------------------------
-- What people want booked
create table public.rules (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null default auth.uid() references public.profiles on delete cascade,
  class_name    text not null,
  weekday       smallint not null check (weekday between 0 and 6),
  local_time    text not null check (local_time ~ '^\d\d:\d\d$'),
  join_waitlist boolean not null default true,
  active        boolean not null default true,
  created_at    timestamptz not null default now(),
  unique (user_id, class_name, weekday, local_time)
);

create table public.requests (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references public.profiles on delete cascade,
  slot_id       bigint not null references public.classes on delete cascade,
  rule_id       uuid references public.rules on delete set null,
  join_waitlist boolean not null default true,
  status        text not null default 'scheduled' check (status in
                  ('scheduled', 'in_progress', 'booked', 'waitlisted', 'failed', 'cancelled', 'skipped', 'class_removed')),
  booking_id    bigint,
  message       text,
  attempts      int not null default 0,
  claimed_at    timestamptz,
  completed_at  timestamptz,
  created_at    timestamptz not null default now(),
  unique (user_id, slot_id)
);
create index requests_status on public.requests (status);

create table public.invites (
  code       text primary key default replace(gen_random_uuid()::text, '-', ''),
  created_by uuid references public.profiles on delete set null,
  note       text,
  max_uses   int not null default 1 check (max_uses > 0),
  uses       int not null default 0,
  expires_at timestamptz,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Row-level security
alter table public.profiles      enable row level security;
alter table public.classes       enable row level security;
alter table public.class_changes enable row level security;
alter table public.site_status   enable row level security;
alter table public.rules         enable row level security;
alter table public.requests      enable row level security;
alter table public.invites       enable row level security;

-- The server (service role) manages everything; newer projects don't grant this automatically.
grant usage on schema public to service_role;
grant all on all tables in schema public to service_role;
grant usage, select on all sequences in schema public to service_role;

revoke all on all tables in schema public from anon;
revoke all on public.profiles, public.classes, public.class_changes, public.site_status,
              public.rules, public.requests, public.invites from authenticated;

grant select on public.classes, public.class_changes, public.site_status to authenticated;
create policy "members read classes" on public.classes for select to authenticated using (true);
create policy "members read changes" on public.class_changes for select to authenticated using (true);
create policy "members read status"  on public.site_status   for select to authenticated using (true);

-- Profiles: read your own (admins read all); change only your notification setting.
grant select on public.profiles to authenticated;
grant update (notify_email) on public.profiles to authenticated;
create policy "read own profile" on public.profiles for select to authenticated
  using (id = auth.uid() or public.is_admin());
create policy "update own profile" on public.profiles for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());

-- Rules: full control over your own.
grant select, insert, update, delete on public.rules to authenticated;
create policy "own rules" on public.rules for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- Requests: read your own; the only direct change allowed is skip/un-skip an upcoming
-- auto-booking. Booking and cancelling go through the server.
grant select on public.requests to authenticated;
grant update (status) on public.requests to authenticated;
create policy "read own requests" on public.requests for select to authenticated
  using (user_id = auth.uid());
create policy "skip own requests" on public.requests for update to authenticated
  using (user_id = auth.uid() and status in ('scheduled', 'skipped'))
  with check (user_id = auth.uid() and status in ('scheduled', 'skipped'));

-- Invites: admins only.
grant select, delete on public.invites to authenticated;
create policy "admins read invites" on public.invites for select to authenticated using (public.is_admin());
create policy "admins delete invites" on public.invites for delete to authenticated using (public.is_admin());

-- ---------------------------------------------------------------------------
-- Server-side helpers (service role only)

-- Turn weekly rules into individual requests for every matching upcoming class.
create function public.materialize_rules() returns int
language sql security definer set search_path = '' as $$
  with ins as (
    insert into public.requests (user_id, slot_id, rule_id, join_waitlist)
    select r.user_id, c.slot_id, r.id, r.join_waitlist
    from public.rules r
    join public.classes c
      on lower(c.name) = lower(r.class_name) and c.weekday = r.weekday and c.local_time = r.local_time
    where r.active and c.removed_at is null and c.starts_at > now()
    on conflict (user_id, slot_id) do nothing
    returning 1
  )
  select count(*)::int from ins
$$;

-- Atomically claim requests whose booking window opens soon, so no two runs book twice.
create function public.claim_due_requests(lookahead_seconds int) returns setof public.requests
language sql security definer set search_path = '' as $$
  update public.requests q
     set status = 'in_progress', claimed_at = now(), attempts = q.attempts + 1
    from public.classes c
   where c.slot_id = q.slot_id
     and q.status = 'scheduled'
     and c.removed_at is null
     and c.starts_at > now()
     and c.opens_at <= now() + make_interval(secs => lookahead_seconds)
  returning q.*
$$;

-- Housekeeping: retry runs that died midway; give up on classes that already started.
create function public.tidy_requests() returns void
language sql security definer set search_path = '' as $$
  update public.requests
     set status = case when attempts >= 3 then 'failed' else 'scheduled' end,
         message = case when attempts >= 3 then 'Booking attempt did not finish.' else message end
   where status = 'in_progress' and claimed_at < now() - interval '10 minutes';
  update public.requests q
     set status = 'failed', message = 'The class started before it could be booked.', completed_at = now()
    from public.classes c
   where c.slot_id = q.slot_id and q.status = 'scheduled' and c.starts_at <= now();
$$;

create function public.consume_invite(invite_code text) returns boolean
language sql security definer set search_path = '' as $$
  with u as (
    update public.invites set uses = uses + 1
     where code = invite_code and uses < max_uses and (expires_at is null or expires_at > now())
    returning 1
  )
  select exists (select 1 from u)
$$;

-- Keep requests in step with rules.
-- Before delete (so it runs before the foreign key clears rule_id): drop pending bookings.
create function public.on_rule_delete() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.requests where rule_id = old.id and status = 'scheduled';
  return old;
end $$;

create trigger rules_deleting before delete on public.rules
  for each row execute function public.on_rule_delete();

create function public.on_rule_save() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.active then
    perform public.materialize_rules();
  else
    delete from public.requests where rule_id = new.id and status = 'scheduled';
  end if;
  return null;
end $$;

create trigger rules_saved after insert or update on public.rules
  for each row execute function public.on_rule_save();

revoke execute on function public.materialize_rules(), public.claim_due_requests(int),
  public.tidy_requests(), public.consume_invite(text) from public, anon, authenticated;
grant execute on function public.materialize_rules(), public.claim_due_requests(int),
  public.tidy_requests(), public.consume_invite(text) to service_role;
