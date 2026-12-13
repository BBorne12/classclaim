-- Evening summary email. Run once in the Supabase SQL editor.

alter table public.profiles add column if not exists daily_email boolean not null default true;
alter table public.profiles add column if not exists last_digest_on date;
grant update (daily_email) on public.profiles to authenticated;

-- Instant per-booking emails stay off unless a member turns them on later.
alter table public.profiles alter column notify_email set default false;
update public.profiles set notify_email = false;

-- Check every hour; the server only sends at 7 PM local time, once per member per day.
select cron.schedule('classclaim-digest', '0 * * * *', $$select public.call_classclaim('digest')$$);
