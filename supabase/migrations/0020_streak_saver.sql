-- Streak saver: one push on Saturday morning when a single class today keeps a member's streak going.
-- Remember the day it was sent, so it goes out at most once.
alter table public.profiles add column if not exists last_streak_push_on date;
