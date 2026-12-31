-- Preserve exact collected VND on Full Paid invalidation.
-- Patch only the existing expression, not the complete mutation function:
-- this preserves the installed schema generation and every other business rule.
DO $migration$
DECLARE
  v_sql text := pg_get_functiondef('public.mee_ops_mutate(text,text,text,text,jsonb)'::regprocedure);
  v_old constant text := $old$o.full_paid_total::text||' đ'$old$;
  v_new constant text := $new$trim_scale(o.full_paid_total)::text||' đ'$new$;
BEGIN
  IF strpos(v_sql, v_old) > 0 THEN
    IF length(v_sql) - length(replace(v_sql, v_old, '')) <> length(v_old) THEN
      RAISE EXCEPTION 'Unexpected duplicate Full Paid invalidation expression; review installed function before patching';
    END IF;
    EXECUTE replace(v_sql, v_old, v_new);
  ELSIF strpos(v_sql, v_new) = 0 THEN
    RAISE EXCEPTION 'Unexpected Full Paid invalidation expression; review installed function before patching';
  END IF;
END
$migration$;
