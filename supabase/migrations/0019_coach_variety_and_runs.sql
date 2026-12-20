-- Coach: remember the last few lines (so it doesn't repeat itself), and log each run's token use
-- so the admin page can show what the coach costs.
alter table public.coach_notes add column if not exists recent_lines text[] not null default '{}';

create table if not exists public.coach_runs (
  id                bigserial primary key,
  user_id           uuid references public.profiles on delete cascade,
  at                timestamptz not null default now(),
  model             text,
  input_tokens      integer not null default 0,  -- uncached input, including cache writes
  cache_read_tokens integer not null default 0,
  output_tokens     integer not null default 0
);
create index if not exists coach_runs_at on public.coach_runs (at);
alter table public.coach_runs enable row level security;
revoke all on public.coach_runs from anon, authenticated;
grant all on public.coach_runs to service_role;
grant usage, select on sequence public.coach_runs_id_seq to service_role;
