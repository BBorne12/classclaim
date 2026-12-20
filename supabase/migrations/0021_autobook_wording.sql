-- The feature is now called AutoBook (one word) everywhere members see it.
-- Rewrites the two trigger messages in place, keeping each function as it is otherwise.
do $$
declare d text;
begin
  d := pg_get_functiondef('public.on_rule_limit()'::regprocedure);
  execute replace(d, 'You can auto-book up to % weekly classes.', 'You can have up to % weekly classes on AutoBook.');
  d := pg_get_functiondef('public.on_rule_class_limit()'::regprocedure);
  execute replace(d, 's weekly auto-book spots are all taken', 's weekly AutoBook spots are all taken');
end $$;
