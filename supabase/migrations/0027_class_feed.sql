-- A private, read-only list of one member's upcoming classes, for their own devices
-- (first use: warming up a car before class). Run once in the Supabase SQL editor.
-- Only a SHA-256 of each key is stored. Deleting the row turns the key off.

create table if not exists public.feed_keys (
  key_hash    text primary key check (key_hash ~ '^[0-9a-f]{64}$'),
  user_id     uuid not null references public.profiles on delete cascade,
  label       text,
  checked_at  timestamptz,           -- last time this key prompted a check with SuperSaaS
  created_at  timestamptz not null default now()
);

alter table public.feed_keys enable row level security;
revoke all on public.feed_keys from anon, authenticated;
grant all on public.feed_keys to service_role;
