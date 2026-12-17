-- Some members sign in to the Monon schedule with a username rather than their email.
-- Empty means "same as the email" (most people). Only the server sets it, after checking the
-- login works, so members can't point their account at someone else's.
-- Run once in the Supabase SQL editor.

alter table public.profiles add column if not exists supersaas_login text;
alter table public.access_requests add column if not exists supersaas_login text;
