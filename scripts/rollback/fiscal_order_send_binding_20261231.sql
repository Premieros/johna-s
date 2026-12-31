-- Exact binding-only inverse for the disabled kitchen send stage.
-- No private evidence or business row changes. Rehearsal only.
BEGIN;
DO $undo$
DECLARE d text; froms text[]; tos text[]; i int;
 decl constant text:='v_was_served boolean := false;';
 marker constant text:=$m$v_was_served := v_order.kitchen_status = 'served';$m$;
 success constant text:=$m$RETURN v_result || jsonb_build_object('branch_id',v_order.branch_id);$m$;
BEGIN
 d:=pg_get_functiondef('public.send_to_kitchen(uuid,uuid)'::regprocedure);
 froms:=ARRAY[decl||chr(10)||'  v_fiscal_send_scope jsonb;',
 'v_fiscal_send_scope:=private.fiscal_order_send_enter(v_order.branch_id,p_order_id,p_sent_by);'||chr(10)||'  '||marker,
 'PERFORM private.fiscal_order_send_touch(v_fiscal_send_scope,p_order_id,v_result);'||chr(10)||'  '||success];
 tos:=ARRAY[decl,marker,success];
 FOR i IN 1..3 LOOP
  IF (length(d)-length(replace(d,froms[i],'')))/length(froms[i])<>1 THEN RAISE EXCEPTION 'fiscal order send inverse drift'; END IF;
  d:=replace(d,froms[i],tos[i]);
 END LOOP;
 EXECUTE d;
END $undo$;
COMMIT;
