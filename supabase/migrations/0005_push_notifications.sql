-- Push notifications: each device someone turns them on for, the server's signing keys,
-- and a mark so each 30-minute class reminder goes out only once.

create table if not exists public.push_subscriptions (
  endpoint   text primary key,           -- the device's push address (given by its browser)
  user_id    uuid not null references public.profiles on delete cascade,
  p256dh     text not null,               -- the device's public key, for encrypting messages
  auth       text not null,
  device     text,                        -- e.g. "iPhone", for telling devices apart
  created_at timestamptz not null default now(),
  last_ok_at timestamptz
);
create index if not exists push_subscriptions_user on public.push_subscriptions (user_id);

-- Made by the server the first time it's needed; never readable by members.
create table if not exists public.push_keys (
  id          int primary key default 1 check (id = 1),
  public_key  text not null,
  private_jwk jsonb not null,
  created_at  timestamptz not null default now()
);

alter table public.requests add column if not exists reminded_at timestamptz;

-- Only the server (through the api function) reads or writes these.
alter table public.push_subscriptions enable row level security;
alter table public.push_keys enable row level security;
revoke all on public.push_subscriptions, public.push_keys from anon, authenticated;
grant all on public.push_subscriptions, public.push_keys to service_role;

-- Bookings that already started don't need a reminder (avoids a burst on the first run).
update public.requests r set reminded_at = now()
  from public.classes c where c.slot_id = r.slot_id and c.starts_at <= now() + interval '30 minutes' and r.reminded_at is null;
