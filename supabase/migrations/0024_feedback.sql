-- Feedback and questions sent from the app (account menu) and the welcome screen.
-- Run once in the Supabase SQL editor. Only the server reads or writes this table; each message is
-- also emailed to FEEDBACK_TO (or the admins), with Reply-To set to the sender.

create table if not exists public.feedback (
  id          uuid primary key default gen_random_uuid(),
  created_at  timestamptz not null default now(),
  kind        text not null check (kind in ('feedback', 'question')),
  user_id     uuid references public.profiles on delete set null,
  email       text not null,
  name        text,
  message     text not null,
  page        text
);

create index if not exists feedback_created_idx on public.feedback (created_at desc);

alter table public.feedback enable row level security;
revoke all on public.feedback from anon, authenticated;
grant all on public.feedback to service_role;
