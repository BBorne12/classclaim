-- For each class you're waitlisted for: how many other ClassClaim members joined that
-- waitlist before you. Only counts are returned, never who they are. People who joined
-- on the class site directly can't be seen, so this is a lower bound.

create or replace function public.waitlist_ahead()
returns table (slot_id bigint, ahead int)
language sql stable security definer set search_path = '' as $$
  select me.slot_id,
         (select count(*)::int from public.requests o
           where o.slot_id = me.slot_id and o.status = 'waitlisted' and o.user_id <> me.user_id
             and (coalesce(o.completed_at, o.created_at), o.id) < (coalesce(me.completed_at, me.created_at), me.id))
    from public.requests me
   where me.user_id = auth.uid() and me.status = 'waitlisted'
$$;

revoke all on function public.waitlist_ahead() from public, anon;
grant execute on function public.waitlist_ahead() to authenticated;
