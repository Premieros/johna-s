-- Binding-only inverse; no private facts/business rows removed.
BEGIN;
DO $undo$
DECLARE d text;s text;
 decl constant text:=$m$DECLARE
  v_branch_id uuid;$m$;
 marker constant text:=$m$SELECT branch_id, table_id, status, cashier_id
    INTO v_branch_id, v_old_table, v_old_status, v_owner_id
    FROM public.orders
    WHERE id = p_order_id
    FOR UPDATE;$m$;
 success constant text:=$m$RETURN jsonb_build_object('success', true, 'order_id', p_order_id, 'status', p_status);$m$;
 send_old constant text:=$m$IF v_digest IS DISTINCT FROM v_src.initial_items_digest THEN RAISE EXCEPTION 'FISCAL_ORDER_SEND_EDIT_UNSUPPORTED'; END IF;$m$;
 froms text[];tos text[];i int;send_new text;
BEGIN
 d:=pg_get_functiondef('public.update_order(uuid,text,uuid,uuid,integer,text,jsonb,numeric,numeric,text,numeric,numeric,text)'::regprocedure);
 s:=pg_get_functiondef('private.fiscal_order_send_enter(uuid,uuid,uuid)'::regprocedure);
 froms:=ARRAY[decl||chr(10)||'  v_fiscal_edit_scope jsonb;',
 'v_fiscal_edit_scope:=private.fiscal_order_edit_enter(p_order_id,p_order_type,p_table_id,p_customer_id,p_status);'||chr(10)||'    '||marker,
 'PERFORM private.fiscal_order_edit_touch(v_fiscal_edit_scope,p_order_id);'||chr(10)||'    '||success];
 tos:=ARRAY[decl,marker,success];
 FOR i IN 1..3 LOOP
  IF cardinality(string_to_array(d,froms[i]))<>2 THEN RAISE EXCEPTION 'fiscal order edit inverse drift'; END IF;
  d:=replace(d,froms[i],tos[i]);
 END LOOP;
 send_new:=$m$IF v_digest IS DISTINCT FROM private.fiscal_order_latest_items_digest(p_order,p_branch,v_src.shift_id,v_day,v_src.initial_items_digest)
 OR (EXISTS(SELECT 1 FROM private.fiscal_order_edit_source WHERE order_id=p_order)
 AND NOT EXISTS(SELECT 1 FROM private.fiscal_order_edit_source q WHERE q.order_id=p_order
  AND q.edit_seq=(SELECT max(z.edit_seq) FROM private.fiscal_order_edit_source z WHERE z.order_id=p_order)
  AND q.branch_id=p_branch AND q.shift_id=v_src.shift_id AND q.effective_date=v_day
  AND (EXISTS(SELECT 1 FROM private.fiscal_order_send_source WHERE order_id=p_order)
       OR q.new_header_digest=md5((to_jsonb(v_order)-'updated_at')::text))))
 THEN RAISE EXCEPTION 'FISCAL_ORDER_SEND_EDIT_UNSUPPORTED'; END IF;$m$;
 IF cardinality(string_to_array(s,send_new))<>2 THEN RAISE EXCEPTION 'fiscal order edit inverse send drift'; END IF;
 s:=replace(s,send_new,send_old);
 EXECUTE d; EXECUTE s;
END $undo$;
COMMIT;
