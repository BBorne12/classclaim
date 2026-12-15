-- ClassClaim scheduled jobs. Run this AFTER deploying the `api` Edge Function.
-- Replace YOUR-PROJECT-REF with your Supabase project ref (from the project URL).

create extension if not exists pg_cron;
create extension if not exists pg_net;

create or replace function public.call_classclaim(action text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform net.http_post(
    url := 'https://YOUR-PROJECT-REF.supabase.co/functions/v1/api',
    headers := jsonb_build_object('content-type', 'application/json'),
    body := jsonb_build_object('action', action),
    timeout_milliseconds := 150000
  );
end $$;
revoke execute on function public.call_classclaim(text) from public, anon, authenticated;

-- Refresh the class list every hour (at :17 past).
select cron.schedule('classclaim-sync', '17 * * * *', $$select public.call_classclaim('sync')$$);

-- Every minute: book anything whose window opens in the next ~75 seconds.
-- (Most runs find nothing and finish in milliseconds.)
select cron.schedule('classclaim-run', '* * * * *', $$select public.call_classclaim('run')$$);

-- A few extra readings just after booking opens (for the admin's class insights).
-- Only contacts the class site in the hour a class opened.
select cron.schedule('classclaim-peek', '1,2,3,5,10,15,30,45 * * * *', $$select public.call_classclaim('peek')$$);

-- Run a first sync right now:
select public.call_classclaim('sync');
