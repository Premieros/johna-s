-- Disabled first full kitchen send of unchanged newly witnessed saved order.
-- No printing, incremental edits, historical attribution or activation.
BEGIN;
CREATE FUNCTION private.fiscal_order_send_ready(p_org uuid) RETURNS boolean
 LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$;
CREATE TABLE private.fiscal_order_send_source(
 order_id uuid PRIMARY KEY REFERENCES public.orders(id),branch_id uuid NOT NULL REFERENCES public.branches(id),
 shift_id uuid NOT NULL REFERENCES public.shifts(id),effective_date date NOT NULL,actor_id uuid NOT NULL,
 warehouse_id uuid NOT NULL REFERENCES public.warehouses(id),line_count integer NOT NULL CHECK(line_count>0),
 sends_digest text NOT NULL,events_digest text NOT NULL,effects_digest text NOT NULL
);
ALTER TABLE private.fiscal_order_send_source ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_order_send_source FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_order_send_source_immutable BEFORE UPDATE OR DELETE ON private.fiscal_order_send_source
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE FUNCTION private.fiscal_order_send_enter(p_branch uuid,p_order uuid,p_sent_by uuid)
 RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid;v_day date;v_order public.orders%ROWTYPE;v_src private.fiscal_order_create_source%ROWTYPE;
 v_digest text;v_replay boolean;v_send text;v_event text;v_effect text;
BEGIN
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 IF NOT FOUND OR private.fiscal_stage_ready(v_org) IS NOT TRUE OR private.fiscal_order_send_ready(v_org) IS NOT TRUE THEN RETURN NULL; END IF;
 IF auth.uid() IS NULL OR (p_sent_by IS NOT NULL AND p_sent_by IS DISTINCT FROM auth.uid())
 OR NOT public.user_may_access_branch(p_branch) THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 PERFORM 1 FROM private.fiscal_period_registry WHERE branch_id=p_branch AND organization_id=v_org FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 PERFORM 1 FROM public.branch_settings WHERE branch_id=p_branch FOR SHARE;
 PERFORM 1 FROM public.business_day_state WHERE branch_id=p_branch FOR SHARE;
 v_day:=private.fiscal_stage_current_fixed_date(v_org,p_branch);
 IF v_day IS NULL THEN RAISE EXCEPTION 'FISCAL_EFFECTIVE_DATE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,p_branch,v_day);
 SELECT * INTO v_order FROM public.orders WHERE id=p_order FOR UPDATE;
 IF NOT FOUND OR v_order.branch_id IS DISTINCT FROM p_branch OR v_order.cashier_id IS DISTINCT FROM auth.uid()
 OR v_order.status NOT IN('open','held') OR NOT public._pos_order_type_allowed(v_order.order_type,v_order.table_id)
 THEN RAISE EXCEPTION 'FISCAL_ORDER_SEND_SCOPE_UNKNOWN'; END IF;
 SELECT * INTO v_src FROM private.fiscal_order_create_source WHERE order_id=p_order;
 IF NOT FOUND OR v_src.branch_id IS DISTINCT FROM p_branch OR v_src.created_by IS DISTINCT FROM auth.uid()
 OR v_src.effective_date IS DISTINCT FROM v_day OR v_src.created_at IS DISTINCT FROM v_order.created_at
 OR v_src.order_number IS DISTINCT FROM v_order.order_number OR v_src.order_type IS DISTINCT FROM v_order.order_type
 THEN RAISE EXCEPTION 'FISCAL_ORDER_SEND_SOURCE_UNKNOWN'; END IF;
 PERFORM 1 FROM public.shifts WHERE id=v_src.shift_id AND branch_id=p_branch AND cashier_id=auth.uid() AND status='open' FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_ORDER_SEND_SOURCE_UNKNOWN'; END IF;
 SELECT md5(jsonb_agg(to_jsonb(i) ORDER BY id)::text) INTO v_digest FROM public.order_items i WHERE order_id=p_order;
 IF v_digest IS DISTINCT FROM v_src.initial_items_digest THEN RAISE EXCEPTION 'FISCAL_ORDER_SEND_EDIT_UNSUPPORTED'; END IF;
 SELECT EXISTS(SELECT 1 FROM private.fiscal_order_send_source WHERE order_id=p_order) INTO v_replay;
 IF v_replay THEN
  SELECT md5(jsonb_agg(to_jsonb(s) ORDER BY id)::text) INTO v_send FROM public.order_kitchen_sends s WHERE order_id=p_order;
  SELECT md5(jsonb_agg(to_jsonb(e) ORDER BY id)::text) INTO v_event FROM public.order_kitchen_inventory_events e WHERE order_id=p_order;
  SELECT md5(jsonb_agg(to_jsonb(f) ORDER BY f.id)::text) INTO v_effect FROM public.order_kitchen_inventory_effects f JOIN public.order_kitchen_inventory_events e ON e.id=f.event_id WHERE e.order_id=p_order;
  IF NOT EXISTS(SELECT 1 FROM private.fiscal_order_send_source WHERE order_id=p_order AND branch_id=p_branch AND shift_id=v_src.shift_id
   AND effective_date=v_day AND actor_id=auth.uid() AND warehouse_id=v_order.inventory_warehouse_id
   AND sends_digest=v_send AND events_digest=v_event AND effects_digest=v_effect)
  THEN RAISE EXCEPTION 'FISCAL_ORDER_SEND_SOURCE_UNKNOWN'; END IF;
 ELSIF EXISTS(SELECT 1 FROM public.order_kitchen_sends WHERE order_id=p_order)
 OR EXISTS(SELECT 1 FROM public.order_kitchen_inventory_events WHERE order_id=p_order)
 THEN RAISE EXCEPTION 'FISCAL_ORDER_SEND_SOURCE_UNKNOWN'; END IF;
 RETURN jsonb_build_object('branch',p_branch,'organization',v_org,'date',v_day,'shift',v_src.shift_id,'replay',v_replay);
END; $$;
CREATE FUNCTION private.fiscal_order_send_touch(p_scope jsonb,p_order uuid,p_result jsonb)
 RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid;v_branch uuid;v_day date;v_shift uuid;v_warehouse uuid;v_started timestamptz;v_cutoff timestamptz;
 v_lines integer;v_send text;v_event text;v_effect text;v_replay boolean;v_count integer;
BEGIN
 IF p_scope IS NULL OR COALESCE((p_result->>'success')::boolean,false) IS NOT TRUE THEN RETURN; END IF;
 v_org:=(p_scope->>'organization')::uuid;v_branch:=(p_scope->>'branch')::uuid;
 v_day:=(p_scope->>'date')::date;v_shift:=(p_scope->>'shift')::uuid;v_replay:=(p_scope->>'replay')::boolean;
 v_count:=COALESCE((p_result->>'items_sent_count')::integer,0);
 SELECT started_at INTO v_started FROM public.business_day_state WHERE branch_id=v_branch AND business_date=v_day;
 v_cutoff:=private.business_day_fixed_cutoff(v_branch,v_day);
 SELECT inventory_warehouse_id INTO v_warehouse FROM public.orders WHERE id=p_order AND branch_id=v_branch AND cashier_id=auth.uid();
 IF NOT FOUND OR v_warehouse IS NULL OR v_started IS NULL OR v_cutoff IS NULL
 OR private.fiscal_stage_current_fixed_date(v_org,v_branch) IS DISTINCT FROM v_day
 OR (p_result->>'order_id')::uuid IS DISTINCT FROM p_order
 OR COALESCE((p_result->>'all_sent')::boolean,false) IS NOT TRUE THEN RAISE EXCEPTION 'FISCAL_ORDER_SEND_SOURCE_UNKNOWN'; END IF;
 SELECT count(*) INTO v_lines FROM public.order_items WHERE order_id=p_order;
 IF v_lines<=0 OR (SELECT count(*) FROM public.order_kitchen_sends WHERE order_id=p_order)<>v_lines
 OR (SELECT count(*) FROM public.order_kitchen_inventory_events WHERE order_id=p_order)<>v_lines
 OR EXISTS(SELECT 1 FROM public.order_items i
 LEFT JOIN public.order_kitchen_sends s ON s.order_item_id=i.id
 LEFT JOIN public.order_kitchen_inventory_events e ON e.order_item_id=i.id AND e.order_id=p_order
 WHERE i.order_id=p_order AND (s.id IS NULL OR e.id IS NULL OR s.branch_id IS DISTINCT FROM v_branch
 OR s.order_id IS DISTINCT FROM p_order OR s.sent_quantity IS DISTINCT FROM i.quantity
 OR e.branch_id IS DISTINCT FROM v_branch OR e.kitchen_send_id IS DISTINCT FROM s.id
 OR e.warehouse_id IS DISTINCT FROM v_warehouse OR e.sent_quantity IS DISTINCT FROM i.quantity
 OR e.voided_quantity<>0 OR e.settled_sale_id IS NOT NULL OR e.created_by IS DISTINCT FROM auth.uid()
 OR e.created_at<v_started OR e.created_at>=v_cutoff
 OR NOT EXISTS(SELECT 1 FROM public.order_kitchen_inventory_effects f WHERE event_id=e.id)
 OR EXISTS(SELECT 1 FROM public.order_kitchen_inventory_effects f WHERE event_id=e.id AND
 (f.branch_id IS DISTINCT FROM v_branch OR f.warehouse_id IS DISTINCT FROM v_warehouse))))
 THEN RAISE EXCEPTION 'FISCAL_ORDER_SEND_SOURCE_UNKNOWN'; END IF;
 SELECT md5(jsonb_agg(to_jsonb(s) ORDER BY id)::text) INTO v_send FROM public.order_kitchen_sends s WHERE order_id=p_order;
 SELECT md5(jsonb_agg(to_jsonb(e) ORDER BY id)::text) INTO v_event FROM public.order_kitchen_inventory_events e WHERE order_id=p_order;
 SELECT md5(jsonb_agg(to_jsonb(f) ORDER BY f.id)::text) INTO v_effect FROM public.order_kitchen_inventory_effects f JOIN public.order_kitchen_inventory_events e ON e.id=f.event_id WHERE e.order_id=p_order;
 PERFORM private.fiscal_assert_open_date(v_org,v_branch,v_day);
 IF v_replay THEN
  IF v_count<>0 OR NOT EXISTS(SELECT 1 FROM private.fiscal_order_send_source WHERE order_id=p_order AND line_count=v_lines
    AND sends_digest=v_send AND events_digest=v_event AND effects_digest=v_effect)
  THEN RAISE EXCEPTION 'FISCAL_ORDER_SEND_SOURCE_UNKNOWN'; END IF;
  RETURN;
 END IF;
 IF v_count<>v_lines OR jsonb_array_length(p_result->'sent') IS DISTINCT FROM v_lines
 OR EXISTS(SELECT 1 FROM jsonb_array_elements(p_result->'sent') j WHERE NOT EXISTS(
  SELECT 1 FROM public.order_kitchen_sends s WHERE s.id=(j->>'send_id')::uuid AND s.order_id=p_order
  AND s.order_item_id=(j->>'order_item_id')::uuid AND s.sent_quantity=(j->>'quantity')::numeric))
 THEN RAISE EXCEPTION 'FISCAL_ORDER_SEND_SOURCE_UNKNOWN'; END IF;
 INSERT INTO private.fiscal_order_send_source(order_id,branch_id,shift_id,effective_date,actor_id,warehouse_id,line_count,sends_digest,events_digest,effects_digest)
 VALUES(p_order,v_branch,v_shift,v_day,auth.uid(),v_warehouse,v_lines,v_send,v_event,v_effect);
 UPDATE private.fiscal_period_registry SET evidence_revision=evidence_revision+1 WHERE branch_id=v_branch AND organization_id=v_org;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_order_send_ready(uuid),private.fiscal_order_send_enter(uuid,uuid,uuid),
 private.fiscal_order_send_touch(jsonb,uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
DO $bind$
DECLARE d text;
 decl constant text:='v_was_served boolean := false;';
 marker constant text:=$m$v_was_served := v_order.kitchen_status = 'served';$m$;
 success constant text:=$m$RETURN v_result || jsonb_build_object('branch_id',v_order.branch_id);$m$;
BEGIN
 d:=pg_get_functiondef('public.send_to_kitchen(uuid,uuid)'::regprocedure);
 IF (length(d)-length(replace(d,decl,'')))/length(decl)<>1
 OR (length(d)-length(replace(d,marker,'')))/length(marker)<>1
 OR (length(d)-length(replace(d,success,'')))/length(success)<>1
 OR position(marker in d)<position('BRANCH_MISMATCH' in d)
 OR position(marker in d)>position('v_result := public._send_to_kitchen_core_20260914' in d)
 THEN RAISE EXCEPTION 'fiscal order send binding source drift'; END IF;
 d:=replace(d,decl,decl||chr(10)||'  v_fiscal_send_scope jsonb;');
 d:=replace(d,marker,'v_fiscal_send_scope:=private.fiscal_order_send_enter(v_order.branch_id,p_order_id,p_sent_by);'||chr(10)||'  '||marker);
 d:=replace(d,success,'PERFORM private.fiscal_order_send_touch(v_fiscal_send_scope,p_order_id,v_result);'||chr(10)||'  '||success);
 EXECUTE d;
END $bind$;
COMMIT;
