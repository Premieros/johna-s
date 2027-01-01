-- Inactive same-work-date own order edit before any kitchen send.
BEGIN;
CREATE FUNCTION private.fiscal_order_edit_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$;
CREATE TABLE private.fiscal_order_edit_source(
 order_id uuid NOT NULL REFERENCES public.orders(id),edit_seq bigint NOT NULL CHECK(edit_seq>0),
 branch_id uuid NOT NULL REFERENCES public.branches(id),shift_id uuid NOT NULL REFERENCES public.shifts(id),
 effective_date date NOT NULL,actor_id uuid NOT NULL,prior_items_digest text NOT NULL,new_items_digest text NOT NULL,
 prior_header_digest text NOT NULL,new_header_digest text NOT NULL,
 PRIMARY KEY(order_id,edit_seq)
);
ALTER TABLE private.fiscal_order_edit_source ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_order_edit_source FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_order_edit_source_immutable BEFORE UPDATE OR DELETE ON private.fiscal_order_edit_source
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE FUNCTION private.fiscal_order_latest_items_digest(p_order uuid,p_branch uuid,p_shift uuid,p_day date,p_initial text)
 RETURNS text LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT COALESCE((SELECT new_items_digest FROM private.fiscal_order_edit_source
 WHERE order_id=p_order AND branch_id=p_branch AND shift_id=p_shift AND effective_date=p_day ORDER BY edit_seq DESC LIMIT 1),p_initial)
$$;
CREATE FUNCTION private.fiscal_order_edit_enter(p_order uuid,p_type text,p_table uuid,p_customer uuid,p_status text)
 RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_order public.orders%ROWTYPE;v_src private.fiscal_order_create_source%ROWTYPE;
 v_org uuid;v_day date;v_branch uuid;v_digest text;v_header text;v_prev private.fiscal_order_edit_source%ROWTYPE;v_seq bigint;
BEGIN
 SELECT o.branch_id,b.organization_id INTO v_branch,v_org FROM public.orders o JOIN public.branches b ON b.id=o.branch_id AND b.is_active WHERE o.id=p_order;
 IF NOT FOUND OR private.fiscal_stage_ready(v_org) IS NOT TRUE OR private.fiscal_order_edit_ready(v_org) IS NOT TRUE THEN RETURN NULL; END IF;
 IF auth.uid() IS NULL OR NOT public.user_may_access_branch(v_branch) OR NOT public.can_permission('pos.order.edit')
 THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 PERFORM 1 FROM private.fiscal_period_registry WHERE branch_id=v_branch AND organization_id=v_org FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 PERFORM 1 FROM public.branch_settings WHERE branch_id=v_branch FOR SHARE;
 PERFORM 1 FROM public.business_day_state WHERE branch_id=v_branch FOR SHARE;
 v_day:=private.fiscal_stage_current_fixed_date(v_org,v_branch);
 IF v_day IS NULL THEN RAISE EXCEPTION 'FISCAL_EFFECTIVE_DATE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,v_branch,v_day);
 SELECT * INTO v_order FROM public.orders WHERE id=p_order FOR UPDATE;
 IF NOT FOUND OR v_order.branch_id IS DISTINCT FROM v_branch OR v_order.cashier_id IS DISTINCT FROM auth.uid()
 OR v_order.status IS DISTINCT FROM 'open' OR p_status IS DISTINCT FROM 'open'
 OR p_type IS DISTINCT FROM v_order.order_type OR p_table IS DISTINCT FROM v_order.table_id OR p_customer IS DISTINCT FROM v_order.customer_id
 OR NOT public._pos_order_type_allowed(v_order.order_type,v_order.table_id)
 THEN RAISE EXCEPTION 'FISCAL_ORDER_EDIT_SCOPE_UNSUPPORTED'; END IF;
 SELECT * INTO v_src FROM private.fiscal_order_create_source WHERE order_id=p_order;
 IF NOT FOUND OR v_src.branch_id IS DISTINCT FROM v_branch OR v_src.created_by IS DISTINCT FROM auth.uid()
 OR v_src.effective_date IS DISTINCT FROM v_day OR v_src.order_type IS DISTINCT FROM v_order.order_type
 OR v_src.created_at IS DISTINCT FROM v_order.created_at OR v_src.order_number IS DISTINCT FROM v_order.order_number
 OR EXISTS(SELECT 1 FROM private.fiscal_order_send_source WHERE order_id=p_order)
 OR EXISTS(SELECT 1 FROM public.order_kitchen_sends WHERE order_id=p_order)
 OR EXISTS(SELECT 1 FROM public.order_kitchen_inventory_events WHERE order_id=p_order)
 OR EXISTS(SELECT 1 FROM public.sales WHERE source_order_id=p_order)
 THEN RAISE EXCEPTION 'FISCAL_ORDER_EDIT_SOURCE_UNKNOWN'; END IF;
 PERFORM 1 FROM public.shifts WHERE id=v_src.shift_id AND branch_id=v_branch AND cashier_id=auth.uid() AND status='open' FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_ORDER_EDIT_SOURCE_UNKNOWN'; END IF;
 SELECT md5(jsonb_agg(to_jsonb(i) ORDER BY id)::text) INTO v_digest FROM public.order_items i WHERE order_id=p_order;
 v_header:=md5((to_jsonb(v_order)-'updated_at')::text);
 SELECT * INTO v_prev FROM private.fiscal_order_edit_source WHERE order_id=p_order ORDER BY edit_seq DESC LIMIT 1;
 v_seq:=COALESCE(v_prev.edit_seq,0)+1;
 IF v_digest IS NULL OR v_digest IS DISTINCT FROM private.fiscal_order_latest_items_digest(p_order,v_branch,v_src.shift_id,v_day,v_src.initial_items_digest)
 OR (v_prev.edit_seq IS NOT NULL AND (v_prev.branch_id IS DISTINCT FROM v_branch OR v_prev.shift_id IS DISTINCT FROM v_src.shift_id
 OR v_prev.effective_date IS DISTINCT FROM v_day OR v_prev.actor_id IS DISTINCT FROM auth.uid() OR v_prev.new_header_digest IS DISTINCT FROM v_header))
 THEN RAISE EXCEPTION 'FISCAL_ORDER_EDIT_SOURCE_UNKNOWN'; END IF;
 RETURN jsonb_build_object('branch',v_branch,'organization',v_org,'date',v_day,'shift',v_src.shift_id,'seq',v_seq,'items',v_digest,'header',v_header);
END; $$;
CREATE FUNCTION private.fiscal_order_edit_touch(p_scope jsonb,p_order uuid)
 RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_branch uuid;v_org uuid;v_day date;v_shift uuid;v_seq bigint;v_order public.orders%ROWTYPE;v_digest text;v_header text;
BEGIN
 IF p_scope IS NULL THEN RETURN; END IF;
 v_branch:=(p_scope->>'branch')::uuid;v_org:=(p_scope->>'organization')::uuid;v_day:=(p_scope->>'date')::date;
 v_shift:=(p_scope->>'shift')::uuid;v_seq:=(p_scope->>'seq')::bigint;
 SELECT * INTO v_order FROM public.orders WHERE id=p_order AND branch_id=v_branch AND cashier_id=auth.uid() AND status='open';
 IF NOT FOUND OR private.fiscal_stage_current_fixed_date(v_org,v_branch) IS DISTINCT FROM v_day
 OR EXISTS(SELECT 1 FROM public.order_kitchen_sends WHERE order_id=p_order)
 OR EXISTS(SELECT 1 FROM public.order_kitchen_inventory_events WHERE order_id=p_order)
 OR EXISTS(SELECT 1 FROM public.order_items i JOIN public.products p ON p.id=i.product_id WHERE i.order_id=p_order AND p.branch_id IS DISTINCT FROM v_branch)
 THEN RAISE EXCEPTION 'FISCAL_ORDER_EDIT_SOURCE_UNKNOWN'; END IF;
 SELECT md5(jsonb_agg(to_jsonb(i) ORDER BY id)::text) INTO v_digest FROM public.order_items i WHERE order_id=p_order;
 v_header:=md5((to_jsonb(v_order)-'updated_at')::text);
 IF v_digest IS NULL THEN RAISE EXCEPTION 'FISCAL_ORDER_EDIT_SOURCE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,v_branch,v_day);
 -- Native repeated edit can write timestamps; if the exact source items and
 -- business-relevant header are unchanged, no new revision is required.
 IF v_digest IS NOT DISTINCT FROM (p_scope->>'items') AND v_header IS NOT DISTINCT FROM (p_scope->>'header') THEN RETURN; END IF;
 INSERT INTO private.fiscal_order_edit_source(order_id,edit_seq,branch_id,shift_id,effective_date,actor_id,prior_items_digest,new_items_digest,prior_header_digest,new_header_digest)
 VALUES(p_order,v_seq,v_branch,v_shift,v_day,auth.uid(),p_scope->>'items',v_digest,p_scope->>'header',v_header);
 UPDATE private.fiscal_period_registry SET evidence_revision=evidence_revision+1 WHERE branch_id=v_branch AND organization_id=v_org;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_order_edit_ready(uuid),private.fiscal_order_latest_items_digest(uuid,uuid,uuid,date,text),
 private.fiscal_order_edit_enter(uuid,text,uuid,uuid,text),private.fiscal_order_edit_touch(jsonb,uuid) FROM PUBLIC,anon,authenticated,service_role;
DO $bind$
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
BEGIN
 d:=pg_get_functiondef('public.update_order(uuid,text,uuid,uuid,integer,text,jsonb,numeric,numeric,text,numeric,numeric,text)'::regprocedure);
 s:=pg_get_functiondef('private.fiscal_order_send_enter(uuid,uuid,uuid)'::regprocedure);
 IF cardinality(string_to_array(d,decl))<>2 OR cardinality(string_to_array(d,marker))<>2 OR cardinality(string_to_array(d,success))<>2
 OR cardinality(string_to_array(s,send_old))<>2 THEN RAISE EXCEPTION 'fiscal order edit source drift'; END IF;
 d:=replace(d,decl,decl||chr(10)||'  v_fiscal_edit_scope jsonb;');
 d:=replace(d,marker,'v_fiscal_edit_scope:=private.fiscal_order_edit_enter(p_order_id,p_order_type,p_table_id,p_customer_id,p_status);'||chr(10)||'    '||marker);
 d:=replace(d,success,'PERFORM private.fiscal_order_edit_touch(v_fiscal_edit_scope,p_order_id);'||chr(10)||'    '||success);
 s:=replace(s,send_old,$m$IF v_digest IS DISTINCT FROM private.fiscal_order_latest_items_digest(p_order,p_branch,v_src.shift_id,v_day,v_src.initial_items_digest)
 OR (EXISTS(SELECT 1 FROM private.fiscal_order_edit_source WHERE order_id=p_order)
 AND NOT EXISTS(SELECT 1 FROM private.fiscal_order_edit_source q WHERE q.order_id=p_order
  AND q.edit_seq=(SELECT max(z.edit_seq) FROM private.fiscal_order_edit_source z WHERE z.order_id=p_order)
  AND q.branch_id=p_branch AND q.shift_id=v_src.shift_id AND q.effective_date=v_day
  AND (EXISTS(SELECT 1 FROM private.fiscal_order_send_source WHERE order_id=p_order)
       OR q.new_header_digest=md5((to_jsonb(v_order)-'updated_at')::text))))
 THEN RAISE EXCEPTION 'FISCAL_ORDER_SEND_EDIT_UNSUPPORTED'; END IF;$m$);
 EXECUTE d; EXECUTE s;
END $bind$;
COMMIT;
