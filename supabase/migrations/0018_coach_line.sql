-- The coach now writes one personal line a day (plus an occasional class suggestion).
-- Remember when a suggestion last went out, so they stay occasional (about once a week).
alter table public.coach_notes add column if not exists last_suggested_at timestamptz;
