-- Inert same-branch, single product warehouse transfer approval proof.
-- Current verified request date only. No new grants, production rows or activation.
BEGIN;
CREATE FUNCTION private.fiscal_product_transfer_ready(p_org uuid) RETURNS boolean
 LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$;
CREATE TABLE private.fiscal_product_transfer_source(
 transfer_id uuid PRIMARY KEY REFERENCES public.warehouse_transfers(id),
 transfer_item_id uuid NOT NULL UNIQUE REFERENCES public.warehouse_transfer_items(id),
 branch_id uuid NOT NULL REFERENCES public.branches(id),product_id uuid NOT NULL REFERENCES public.products(id),
 from_warehouse_id uuid NOT NULL REFERENCES public.warehouses(id),to_warehouse_id uuid NOT NULL REFERENCES public.warehouses(id),
 base_unit_id uuid NOT NULL REFERENCES public.product_units(id),effective_date date NOT NULL,
 requested_at timestamptz NOT NULL,approved_at timestamptz NOT NULL,
 quantity numeric NOT NULL CHECK(quantity>0),recorded_cost numeric NOT NULL CHECK(recorded_cost>=0),
 ledger_ids jsonb NOT NULL CHECK(jsonb_typeof(ledger_ids)='array' AND jsonb_array_length(ledger_ids)>=2),
 CHECK(from_warehouse_id<>to_warehouse_id)
);
ALTER TABLE private.fiscal_product_transfer_source ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_product_transfer_source FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_product_transfer_source_immutable BEFORE UPDATE OR DELETE ON private.fiscal_product_transfer_source
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE FUNCTION private.fiscal_product_transfer_enter(p_transfer uuid)
 RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE h public.warehouse_transfers%ROWTYPE; v_org uuid; v_dest_org uuid; v_day date; v_start timestamptz; v_end timestamptz;
BEGIN
 SELECT * INTO h FROM public.warehouse_transfers WHERE id=p_transfer;
 IF NOT FOUND THEN RETURN NULL; END IF;
 SELECT organization_id INTO v_org FROM public.branches WHERE id=h.branch_id AND is_active;
 SELECT organization_id INTO v_dest_org FROM public.branches WHERE id=COALESCE(h.to_branch_id,h.branch_id) AND is_active;
 IF NOT ((private.fiscal_stage_ready(v_org) IS TRUE AND private.fiscal_product_transfer_ready(v_org) IS TRUE)
 OR (private.fiscal_stage_ready(v_dest_org) IS TRUE AND private.fiscal_product_transfer_ready(v_dest_org) IS TRUE)) THEN RETURN NULL; END IF;
 -- Preserve ordinary authorization and terminal error contracts.
 IF auth.uid() IS NULL OR NOT (public.is_pos_admin() OR public.can_permission('inventory.transfer.approve'))
 OR NOT public.user_may_access_branch(h.branch_id) OR NOT public.user_may_access_branch(COALESCE(h.to_branch_id,h.branch_id))
 OR h.status IS DISTINCT FROM 'pending' THEN RETURN NULL; END IF;
 IF h.branch_id IS DISTINCT FROM COALESCE(h.to_branch_id,h.branch_id) OR v_org IS NULL OR v_org IS DISTINCT FROM v_dest_org
 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_TRANSFER_SCOPE_UNSUPPORTED'; END IF;
 PERFORM 1 FROM private.fiscal_period_registry WHERE branch_id=h.branch_id AND organization_id=v_org FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 PERFORM 1 FROM public.branch_settings WHERE branch_id=h.branch_id FOR SHARE;
 PERFORM 1 FROM public.business_day_state WHERE branch_id=h.branch_id FOR SHARE;
 v_day:=private.fiscal_stage_current_fixed_date(v_org,h.branch_id);
 IF v_day IS NULL THEN RAISE EXCEPTION 'FISCAL_EFFECTIVE_DATE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,h.branch_id,v_day);
 SELECT started_at INTO v_start FROM public.business_day_state WHERE branch_id=h.branch_id AND business_date=v_day;
 v_end:=private.business_day_fixed_cutoff(h.branch_id,v_day);
 IF v_start IS NULL OR v_end IS NULL OR v_start>=v_end THEN RAISE EXCEPTION 'FISCAL_EFFECTIVE_DATE_UNKNOWN'; END IF;
 RETURN jsonb_build_object('branch',h.branch_id,'organization',v_org,'day',v_day,'start',v_start,'end',v_end);
END; $$;
CREATE FUNCTION private.fiscal_product_transfer_validate(p_transfer uuid,p_context jsonb)
 RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE h public.warehouse_transfers%ROWTYPE; i public.warehouse_transfer_items%ROWTYPE; v_org uuid; v_dest_org uuid;
 v_start timestamptz; v_end timestamptz; v_unit uuid; v_from numeric; v_to numeric;
BEGIN
 SELECT * INTO STRICT h FROM public.warehouse_transfers WHERE id=p_transfer AND status='pending';
 SELECT organization_id INTO v_org FROM public.branches WHERE id=h.branch_id AND is_active;
 SELECT organization_id INTO v_dest_org FROM public.branches WHERE id=COALESCE(h.to_branch_id,h.branch_id) AND is_active;
 IF p_context IS NULL THEN
  IF (private.fiscal_stage_ready(v_org) IS TRUE AND private.fiscal_product_transfer_ready(v_org) IS TRUE)
  OR (private.fiscal_stage_ready(v_dest_org) IS TRUE AND private.fiscal_product_transfer_ready(v_dest_org) IS TRUE)
  THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
  RETURN NULL;
 END IF;
 IF (p_context->>'branch')::uuid IS DISTINCT FROM h.branch_id OR (p_context->>'organization')::uuid IS DISTINCT FROM v_org
 OR h.branch_id IS DISTINCT FROM COALESCE(h.to_branch_id,h.branch_id) OR h.from_warehouse_id=h.to_warehouse_id
 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_TRANSFER_SCOPE_UNSUPPORTED'; END IF;
 v_start:=(p_context->>'start')::timestamptz;v_end:=(p_context->>'end')::timestamptz;
 IF h.created_at IS NULL OR h.created_at<v_start OR h.created_at>=v_end
 THEN RAISE EXCEPTION 'FISCAL_TRANSFER_REQUEST_DATE_UNKNOWN'; END IF;
 IF (SELECT count(*) FROM public.warehouses WHERE id IN(h.from_warehouse_id,h.to_warehouse_id) AND branch_id=h.branch_id AND is_active)<>2
 OR (SELECT count(*) FROM public.warehouse_transfer_items WHERE transfer_id=p_transfer)<>1
 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_TRANSFER_SCOPE_UNSUPPORTED'; END IF;
 SELECT * INTO STRICT i FROM public.warehouse_transfer_items WHERE transfer_id=p_transfer FOR UPDATE;
 IF i.product_id IS NULL OR i.destination_product_id IS DISTINCT FROM i.product_id OR i.raw_material_id IS NOT NULL
 OR i.destination_raw_material_id IS NOT NULL OR i.quantity IS NULL OR i.quantity<=0
 OR NOT EXISTS(SELECT 1 FROM public.products WHERE id=i.product_id AND branch_id=h.branch_id AND is_active)
 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_TRANSFER_SCOPE_UNSUPPORTED'; END IF;
 IF (SELECT count(*) FROM public.product_units WHERE product_id=i.product_id AND is_base)<>1 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_TRANSFER_UNIT_UNKNOWN'; END IF;
 SELECT id INTO v_unit FROM public.product_units WHERE product_id=i.product_id AND is_base AND conversion_factor=1 FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_PRODUCT_TRANSFER_UNIT_UNKNOWN'; END IF;
 PERFORM 1 FROM public.inventory WHERE product_id=i.product_id AND warehouse_id IN(h.from_warehouse_id,h.to_warehouse_id) ORDER BY warehouse_id FOR UPDATE;
 SELECT quantity INTO v_from FROM public.inventory WHERE product_id=i.product_id AND warehouse_id=h.from_warehouse_id AND branch_id=h.branch_id;
 SELECT quantity INTO v_to FROM public.inventory WHERE product_id=i.product_id AND warehouse_id=h.to_warehouse_id AND branch_id=h.branch_id;
 IF v_from IS NULL OR v_from<i.quantity OR COALESCE(v_to,0)<0
 OR v_from IS DISTINCT FROM (SELECT COALESCE(sum(quantity),0) FROM public.inventory_batches WHERE product_id=i.product_id AND warehouse_id=h.from_warehouse_id AND branch_id=h.branch_id)
 OR COALESCE(v_to,0) IS DISTINCT FROM (SELECT COALESCE(sum(quantity),0) FROM public.inventory_batches WHERE product_id=i.product_id AND warehouse_id=h.to_warehouse_id AND branch_id=h.branch_id)
 OR EXISTS(SELECT 1 FROM public.inventory_batches WHERE product_id=i.product_id AND warehouse_id IN(h.from_warehouse_id,h.to_warehouse_id) AND (branch_id IS DISTINCT FROM h.branch_id OR quantity<0 OR unit_cost IS NULL OR unit_cost<0))
 OR EXISTS(SELECT 1 FROM public.inventory_ledger WHERE reference_type='warehouse_transfer' AND reference_id=p_transfer)
 OR EXISTS(SELECT 1 FROM public.journal_entries WHERE reference_type='warehouse_transfer' AND reference_id=p_transfer)
 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_TRANSFER_SOURCE_UNKNOWN'; END IF;
 RETURN p_context||jsonb_build_object('item',i.id,'product',i.product_id,'quantity',i.quantity,'unit',v_unit,
 'from',h.from_warehouse_id,'to',h.to_warehouse_id,'from_before',v_from,'to_before',COALESCE(v_to,0),'requested',h.created_at);
END; $$;
CREATE FUNCTION private.fiscal_product_transfer_touch(p_transfer uuid,p_context jsonb)
 RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE h public.warehouse_transfers%ROWTYPE; v_branch uuid;v_org uuid;v_day date;v_product uuid;v_from uuid;v_to uuid;
 v_qty numeric;v_from_before numeric;v_to_before numeric;v_start timestamptz;v_end timestamptz;v_out numeric;v_in numeric;v_out_cost numeric;v_in_cost numeric;v_ids jsonb;
BEGIN
 IF p_context IS NULL THEN RETURN; END IF;
 v_branch:=(p_context->>'branch')::uuid;v_org:=(p_context->>'organization')::uuid;v_day:=(p_context->>'day')::date;
 v_product:=(p_context->>'product')::uuid;v_from:=(p_context->>'from')::uuid;v_to:=(p_context->>'to')::uuid;v_qty:=(p_context->>'quantity')::numeric;
 v_from_before:=(p_context->>'from_before')::numeric;v_to_before:=(p_context->>'to_before')::numeric;
 v_start:=(p_context->>'start')::timestamptz;v_end:=(p_context->>'end')::timestamptz;
 SELECT * INTO STRICT h FROM public.warehouse_transfers WHERE id=p_transfer AND branch_id=v_branch AND from_warehouse_id=v_from AND to_warehouse_id=v_to AND status='approved';
 IF h.approved_by IS DISTINCT FROM auth.uid() OR h.approved_at IS NULL OR h.approved_at<v_start OR h.approved_at>=v_end
 OR h.created_at IS DISTINCT FROM (p_context->>'requested')::timestamptz
 OR NOT EXISTS(SELECT 1 FROM public.inventory WHERE product_id=v_product AND warehouse_id=v_from AND branch_id=v_branch AND quantity=v_from_before-v_qty)
 OR NOT EXISTS(SELECT 1 FROM public.inventory WHERE product_id=v_product AND warehouse_id=v_to AND branch_id=v_branch AND quantity=v_to_before+v_qty)
 OR EXISTS(SELECT 1 FROM public.inventory_ledger WHERE reference_type='warehouse_transfer' AND reference_id=p_transfer AND
 (branch_id IS DISTINCT FROM v_branch OR product_id IS DISTINCT FROM v_product OR raw_material_id IS NOT NULL OR warehouse_id NOT IN(v_from,v_to)
 OR entry_type IS DISTINCT FROM 'transfer' OR created_at<v_start OR created_at>=v_end OR unit_cost IS NULL OR unit_cost<0
 OR total_cost IS DISTINCT FROM quantity*unit_cost OR (warehouse_id=v_from AND quantity>=0) OR (warehouse_id=v_to AND quantity<=0)))
 OR EXISTS(SELECT 1 FROM public.journal_entries WHERE reference_type='warehouse_transfer' AND reference_id=p_transfer)
 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_TRANSFER_SOURCE_UNKNOWN'; END IF;
 SELECT sum(-quantity) FILTER(WHERE warehouse_id=v_from),sum(quantity) FILTER(WHERE warehouse_id=v_to),
 sum(-total_cost) FILTER(WHERE warehouse_id=v_from),sum(total_cost) FILTER(WHERE warehouse_id=v_to),jsonb_agg(id ORDER BY id)
 INTO v_out,v_in,v_out_cost,v_in_cost,v_ids FROM public.inventory_ledger WHERE reference_type='warehouse_transfer' AND reference_id=p_transfer;
 IF v_out IS DISTINCT FROM v_qty OR v_in IS DISTINCT FROM v_qty OR v_out_cost IS NULL OR v_out_cost IS DISTINCT FROM v_in_cost
 OR EXISTS(SELECT 1 FROM public.inventory_ledger WHERE reference_type='warehouse_transfer' AND reference_id=p_transfer GROUP BY batch_number,unit_cost HAVING sum(quantity)<>0 OR sum(total_cost)<>0)
 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_TRANSFER_COST_SOURCE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,v_branch,v_day);
 INSERT INTO private.fiscal_product_transfer_source(transfer_id,transfer_item_id,branch_id,product_id,from_warehouse_id,to_warehouse_id,base_unit_id,effective_date,requested_at,approved_at,quantity,recorded_cost,ledger_ids)
 VALUES(p_transfer,(p_context->>'item')::uuid,v_branch,v_product,v_from,v_to,(p_context->>'unit')::uuid,v_day,h.created_at,h.approved_at,v_qty,v_out_cost,v_ids);
 UPDATE private.fiscal_period_registry SET evidence_revision=evidence_revision+1 WHERE branch_id=v_branch AND organization_id=v_org;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_product_transfer_ready(uuid),private.fiscal_product_transfer_enter(uuid),private.fiscal_product_transfer_validate(uuid,jsonb),private.fiscal_product_transfer_touch(uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
DO $bind$
DECLARE d text;w text;
 decl constant text:='v_transfer record;';
 lock_marker constant text:=$m$SELECT wt.* INTO v_transfer
  FROM public.warehouse_transfers wt$m$;
 pending_marker constant text:=$m$IF v_transfer.status <> 'pending' THEN RETURN jsonb_build_object('success', false, 'error', 'INVALID_STATUS', 'status', v_transfer.status); END IF;$m$;
 success constant text:=$m$RETURN jsonb_build_object('success', true, 'transfer_id', p_transfer_id$m$;
 wrapper_lock constant text:=$m$SELECT * INTO v_transfer
  FROM public.warehouse_transfers
  WHERE id=p_transfer_id
  FOR UPDATE;$m$;
BEGIN
 d:=pg_get_functiondef('public.approve_warehouse_transfer(uuid)'::regprocedure);
 w:=pg_get_functiondef('public.approve_previewed_warehouse_transfer(uuid,jsonb)'::regprocedure);
 IF cardinality(string_to_array(d,decl))<>2 OR cardinality(string_to_array(d,lock_marker))<>2
 OR cardinality(string_to_array(d,pending_marker))<>2 OR cardinality(string_to_array(d,success))<>2
 OR cardinality(string_to_array(w,wrapper_lock))<>2 OR position('RETURN public.approve_warehouse_transfer(p_transfer_id)' IN w)=0
 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_TRANSFER_BINDING_SOURCE_DRIFT'; END IF;
 d:=replace(d,decl,decl||chr(10)||'  v_fiscal_product_transfer_context jsonb;');
 d:=replace(d,lock_marker,'v_fiscal_product_transfer_context:=private.fiscal_product_transfer_enter(p_transfer_id);'||chr(10)||'  '||lock_marker);
 d:=replace(d,pending_marker,pending_marker||chr(10)||'  v_fiscal_product_transfer_context:=private.fiscal_product_transfer_validate(p_transfer_id,v_fiscal_product_transfer_context);');
 d:=replace(d,success,'PERFORM private.fiscal_product_transfer_touch(p_transfer_id,v_fiscal_product_transfer_context);'||chr(10)||'  '||success);
 w:=replace(w,wrapper_lock,$m$BEGIN PERFORM private.fiscal_product_transfer_enter(p_transfer_id);
  EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object('success',false,'error','TRANSACTION_FAILED','detail',SQLERRM); END;$m$||chr(10)||'  '||wrapper_lock);
 EXECUTE d;EXECUTE w;
END $bind$;
COMMIT;
