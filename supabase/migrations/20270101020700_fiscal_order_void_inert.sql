-- Disabled full sole sent-line cancellation, exact existing raw effects,
-- manager-approved path only. No historical or partial restoration inference.
BEGIN;
CREATE FUNCTION private.fiscal_order_void_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$;
CREATE TABLE private.fiscal_order_void_source(
 void_id uuid PRIMARY KEY REFERENCES public.order_kitchen_voids(id),order_id uuid UNIQUE NOT NULL REFERENCES public.orders(id),
 order_item_id uuid NOT NULL,send_id uuid NOT NULL,event_id uuid UNIQUE NOT NULL REFERENCES public.order_kitchen_inventory_events(id),
 branch_id uuid NOT NULL REFERENCES public.branches(id),shift_id uuid NOT NULL REFERENCES public.shifts(id),effective_date date NOT NULL,
 actor_id uuid NOT NULL,approval_id uuid UNIQUE NOT NULL REFERENCES public.approval_requests(id),
 quantity numeric NOT NULL CHECK(quantity>0), effects_digest text NOT NULL,restore_digest text NOT NULL
);
ALTER TABLE private.fiscal_order_void_source ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_order_void_source FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_order_void_source_immutable BEFORE UPDATE OR DELETE ON private.fiscal_order_void_source
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE FUNCTION private.fiscal_order_void_enter(p_order uuid,p_item uuid,p_qty numeric)
 RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid;v_branch uuid;v_day date;v_order public.orders%ROWTYPE;v_sent private.fiscal_order_send_source%ROWTYPE;
 v_send text;v_event text;v_effect text;v_send_id uuid;v_event_id uuid;v_shift uuid;
BEGIN
 SELECT o.branch_id,b.organization_id INTO v_branch,v_org FROM public.orders o JOIN public.branches b ON b.id=o.branch_id AND b.is_active WHERE o.id=p_order;
 IF NOT FOUND OR private.fiscal_stage_ready(v_org) IS NOT TRUE OR private.fiscal_order_void_ready(v_org) IS NOT TRUE THEN RETURN NULL; END IF;
 IF auth.uid() IS NULL OR NOT public.user_may_access_branch(v_branch) THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 PERFORM 1 FROM private.fiscal_period_registry WHERE branch_id=v_branch AND organization_id=v_org FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 SELECT * INTO v_order FROM public.orders WHERE id=p_order FOR UPDATE;
 IF NOT FOUND OR v_order.branch_id IS DISTINCT FROM v_branch THEN RAISE EXCEPTION 'FISCAL_ORDER_VOID_SOURCE_UNKNOWN'; END IF;
 -- Leave native completed/cancelled no-op rejection intact, without a write.
 IF v_order.status NOT IN('open','held') THEN RETURN NULL; END IF;
 PERFORM 1 FROM public.branch_settings WHERE branch_id=v_branch FOR SHARE;
 PERFORM 1 FROM public.business_day_state WHERE branch_id=v_branch FOR SHARE;
 v_day:=private.fiscal_stage_current_fixed_date(v_org,v_branch);
 IF v_day IS NULL THEN RAISE EXCEPTION 'FISCAL_EFFECTIVE_DATE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,v_branch,v_day);
 -- Raw restoration posts canonical CURRENT_DATE; no implicit date override.
 IF v_day IS DISTINCT FROM CURRENT_DATE THEN RAISE EXCEPTION 'FISCAL_ORDER_VOID_POSTING_DATE_CONFLICT'; END IF;
 SELECT * INTO v_sent FROM private.fiscal_order_send_source WHERE order_id=p_order;
 IF NOT FOUND OR v_sent.branch_id IS DISTINCT FROM v_branch OR v_sent.actor_id IS DISTINCT FROM auth.uid()
 OR v_order.cashier_id IS DISTINCT FROM auth.uid() OR v_sent.effective_date IS DISTINCT FROM v_day
 OR v_sent.line_count<>1 OR v_order.inventory_warehouse_id IS DISTINCT FROM v_sent.warehouse_id
 OR EXISTS(SELECT 1 FROM public.sales WHERE source_order_id=p_order)
 OR EXISTS(SELECT 1 FROM public.order_kitchen_voids WHERE order_id=p_order)
 OR (SELECT count(*) FROM public.order_items WHERE order_id=p_order)<>1
 OR NOT EXISTS(SELECT 1 FROM public.order_items WHERE id=p_item AND order_id=p_order AND quantity=p_qty AND quantity>0)
 THEN RAISE EXCEPTION 'FISCAL_ORDER_VOID_SOURCE_UNKNOWN'; END IF;
 v_shift:=v_sent.shift_id;
 PERFORM 1 FROM public.shifts WHERE id=v_shift AND branch_id=v_branch AND cashier_id=auth.uid() AND status='open' FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_ORDER_VOID_SOURCE_UNKNOWN'; END IF;
 SELECT id INTO STRICT v_send_id FROM public.order_kitchen_sends WHERE order_id=p_order AND order_item_id=p_item AND sent_quantity=p_qty AND branch_id=v_branch;
 SELECT id INTO STRICT v_event_id FROM public.order_kitchen_inventory_events WHERE order_id=p_order AND order_item_id=p_item
 AND kitchen_send_id=v_send_id AND sent_quantity=p_qty AND voided_quantity=0 AND settled_sale_id IS NULL AND branch_id=v_branch;
 SELECT md5(jsonb_agg(to_jsonb(s) ORDER BY id)::text) INTO v_send FROM public.order_kitchen_sends s WHERE order_id=p_order;
 SELECT md5(jsonb_agg(to_jsonb(e) ORDER BY id)::text) INTO v_event FROM public.order_kitchen_inventory_events e WHERE order_id=p_order;
 SELECT md5(jsonb_agg(to_jsonb(f) ORDER BY f.id)::text) INTO v_effect FROM public.order_kitchen_inventory_effects f JOIN public.order_kitchen_inventory_events e ON e.id=f.event_id WHERE e.order_id=p_order;
 IF v_send IS DISTINCT FROM v_sent.sends_digest OR v_event IS DISTINCT FROM v_sent.events_digest OR v_effect IS DISTINCT FROM v_sent.effects_digest
 OR NOT EXISTS(SELECT 1 FROM public.order_kitchen_inventory_effects WHERE event_id=v_event_id AND target_type='raw_material')
 OR EXISTS(SELECT 1 FROM public.order_kitchen_inventory_effects WHERE event_id=v_event_id AND (target_type IS DISTINCT FROM 'raw_material' OR branch_id IS DISTINCT FROM v_branch OR warehouse_id IS DISTINCT FROM v_sent.warehouse_id))
 OR EXISTS(SELECT 1 FROM public.inventory_ledger WHERE reference_type='kitchen_send' AND reference_id=v_event_id AND entry_type='kitchen_void')
 THEN RAISE EXCEPTION 'FISCAL_ORDER_VOID_SOURCE_UNKNOWN'; END IF;
 RETURN jsonb_build_object('branch',v_branch,'organization',v_org,'date',v_day,'shift',v_shift,'send',v_send_id,'event',v_event_id,'warehouse',v_sent.warehouse_id,'effects',v_effect);
END; $$;
CREATE FUNCTION private.fiscal_order_void_touch(p_scope jsonb,p_order uuid,p_item uuid,p_qty numeric)
 RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid;v_branch uuid;v_day date;v_shift uuid;v_event uuid;v_send uuid;v_warehouse uuid;
 v_void public.order_kitchen_voids%ROWTYPE;v_effect text;v_restore text;v_started timestamptz;v_cutoff timestamptz;
BEGIN
 IF p_scope IS NULL THEN RETURN; END IF;
 v_org:=(p_scope->>'organization')::uuid;v_branch:=(p_scope->>'branch')::uuid;v_day:=(p_scope->>'date')::date;
 v_shift:=(p_scope->>'shift')::uuid;v_event:=(p_scope->>'event')::uuid;v_send:=(p_scope->>'send')::uuid;v_warehouse:=(p_scope->>'warehouse')::uuid;
 SELECT started_at INTO v_started FROM public.business_day_state WHERE branch_id=v_branch AND business_date=v_day;
 v_cutoff:=private.business_day_fixed_cutoff(v_branch,v_day);
 SELECT * INTO STRICT v_void FROM public.order_kitchen_voids WHERE order_id=p_order AND order_item_id=p_item AND branch_id=v_branch
 AND quantity=p_qty AND voided_by=auth.uid();
 IF v_started IS NULL OR v_cutoff IS NULL OR private.fiscal_stage_current_fixed_date(v_org,v_branch) IS DISTINCT FROM v_day
 OR v_void.approval_request_id IS NULL OR NOT EXISTS(SELECT 1 FROM public.approval_requests WHERE id=v_void.approval_request_id
  AND requester_id=auth.uid() AND branch_id=v_branch AND action_type='cancel_sent_item' AND entity_id=p_item AND status='consumed')
 OR NOT EXISTS(SELECT 1 FROM public.orders WHERE id=p_order AND branch_id=v_branch AND status='cancelled' AND total=0)
 OR EXISTS(SELECT 1 FROM public.order_items WHERE order_id=p_order)
 OR EXISTS(SELECT 1 FROM public.order_kitchen_sends WHERE order_id=p_order)
 OR NOT EXISTS(SELECT 1 FROM public.order_kitchen_inventory_events WHERE id=v_event AND order_id=p_order AND order_item_id=p_item
 AND branch_id=v_branch AND sent_quantity=p_qty AND voided_quantity=p_qty AND settled_sale_id IS NULL AND warehouse_id=v_warehouse)
 THEN RAISE EXCEPTION 'FISCAL_ORDER_VOID_RESULT_UNKNOWN'; END IF;
 SELECT md5(jsonb_agg(to_jsonb(f) ORDER BY f.id)::text) INTO v_effect FROM public.order_kitchen_inventory_effects f WHERE event_id=v_event;
 IF v_effect IS DISTINCT FROM (p_scope->>'effects') THEN RAISE EXCEPTION 'FISCAL_ORDER_VOID_RESULT_UNKNOWN'; END IF;
 IF EXISTS(SELECT 1 FROM public.order_kitchen_inventory_effects f WHERE event_id=v_event AND
  (SELECT count(*) FROM public.inventory_ledger l WHERE l.reference_type='kitchen_send' AND l.reference_id=v_event AND l.entry_type='kitchen_void'
   AND l.raw_material_id=f.target_id AND l.branch_id=v_branch AND l.warehouse_id=v_warehouse AND l.quantity=f.quantity
   AND round(l.total_cost,6)=round(f.total_cost,6) AND l.created_at>=v_started AND l.created_at<v_cutoff)<>1)
 OR (SELECT count(*) FROM public.inventory_ledger WHERE reference_type='kitchen_send' AND reference_id=v_event AND entry_type='kitchen_void')
 <> (SELECT count(*) FROM public.order_kitchen_inventory_effects WHERE event_id=v_event)
 THEN RAISE EXCEPTION 'FISCAL_ORDER_VOID_RESTORE_UNKNOWN'; END IF;
 SELECT md5(jsonb_agg(to_jsonb(l) ORDER BY id)::text) INTO v_restore FROM public.inventory_ledger l WHERE reference_type='kitchen_send' AND reference_id=v_event AND entry_type='kitchen_void';
 IF v_restore IS NULL THEN RAISE EXCEPTION 'FISCAL_ORDER_VOID_RESTORE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,v_branch,v_day);
 INSERT INTO private.fiscal_order_void_source(void_id,order_id,order_item_id,send_id,event_id,branch_id,shift_id,effective_date,actor_id,approval_id,quantity,effects_digest,restore_digest)
 VALUES(v_void.id,p_order,p_item,v_send,v_event,v_branch,v_shift,v_day,auth.uid(),v_void.approval_request_id,p_qty,v_effect,v_restore);
 UPDATE private.fiscal_period_registry SET evidence_revision=evidence_revision+1 WHERE branch_id=v_branch AND organization_id=v_org;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_order_void_ready(uuid),private.fiscal_order_void_enter(uuid,uuid,numeric),private.fiscal_order_void_touch(jsonb,uuid,uuid,numeric)
 FROM PUBLIC,anon,authenticated,service_role;
DO $bind$
DECLARE d text;
 decl constant text:=$m$DECLARE
  v_user public.users%ROWTYPE;$m$;
 marker constant text:=$m$SELECT * INTO v_order
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;$m$;
 success constant text:=$m$RETURN jsonb_build_object(
    'success', true,
    'order_id', p_order_id,$m$;
BEGIN
 d:=pg_get_functiondef('public.cancel_sent_order_item_exact(uuid,uuid,numeric,text)'::regprocedure);
 IF cardinality(string_to_array(d,decl))<>2 OR cardinality(string_to_array(d,marker))<>2 OR cardinality(string_to_array(d,success))<>2
 THEN RAISE EXCEPTION 'fiscal order void source drift'; END IF;
 d:=replace(d,decl,decl||chr(10)||'  v_fiscal_void_scope jsonb;');
 d:=replace(d,marker,'v_fiscal_void_scope:=private.fiscal_order_void_enter(p_order_id,p_order_item_id,p_quantity);'||chr(10)||'  '||marker);
 d:=replace(d,success,'PERFORM private.fiscal_order_void_touch(v_fiscal_void_scope,p_order_id,p_order_item_id,p_quantity);'||chr(10)||'  '||success);
 EXECUTE d;
END $bind$;
COMMIT;
