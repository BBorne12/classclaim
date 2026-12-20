-- AI coach: a short card at the top of My classes with heads-ups and suggestions for the week.
-- The server writes one row per member (at most once a day, or when their classes change);
-- members can only read their own row.

create table if not exists public.coach_notes (
  user_id       uuid primary key references public.profiles on delete cascade,
  notes         jsonb not null default '[]'::jsonb,   -- [{kind, text, slot_id}]
  basis         text,                                  -- fingerprint of what the notes were written from
  generated_at  timestamptz not null default now(),
  model         text,
  input_tokens  int,
  output_tokens int
);
alter table public.coach_notes enable row level security;
revoke all on public.coach_notes from anon, authenticated;
grant select on public.coach_notes to authenticated;
grant all on public.coach_notes to service_role;
drop policy if exists "read own coach notes" on public.coach_notes;
create policy "read own coach notes" on public.coach_notes for select to authenticated
  using (user_id = auth.uid());

-- What the member is after (picked on the coach's welcome card). Null = not asked yet.
alter table public.profiles add column if not exists coach_goals text[];
grant update (coach_goals) on public.profiles to authenticated;

-- Admin on/off switch.
alter table public.app_settings add column if not exists coach_enabled boolean not null default true;
grant update (coach_enabled) on public.app_settings to authenticated; -- the admin-only policy still applies
