-- Inert selected same-branch product transfer report projection. Assessment is external and unimplemented.
BEGIN;
CREATE TABLE private.fiscal_prospective_product_transfer_opening_evidence(
 receipt_id uuid NOT NULL REFERENCES private.fiscal_prospective_receipt(id),branch_id uuid NOT NULL REFERENCES public.branches(id),
 product_id uuid NOT NULL REFERENCES public.products(id),base_unit_id uuid NOT NULL REFERENCES public.product_units(id),
 from_warehouse_id uuid NOT NULL REFERENCES public.warehouses(id),to_warehouse_id uuid NOT NULL REFERENCES public.warehouses(id),
 from_lot_id uuid NOT NULL REFERENCES public.inventory_batches(id),to_lot_id uuid NOT NULL REFERENCES public.inventory_batches(id),
 from_lot_at_cutoff jsonb NOT NULL CHECK(jsonb_typeof(from_lot_at_cutoff)='object'),
 to_lot_at_cutoff jsonb NOT NULL CHECK(jsonb_typeof(to_lot_at_cutoff)='object'),
 base_unit_at_cutoff jsonb NOT NULL CHECK(jsonb_typeof(base_unit_at_cutoff)='object'),
 PRIMARY KEY(receipt_id,branch_id,product_id,from_warehouse_id,to_warehouse_id),
 CHECK(from_warehouse_id<>to_warehouse_id AND from_lot_id<>to_lot_id)
);
ALTER TABLE private.fiscal_prospective_product_transfer_opening_evidence ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_prospective_product_transfer_opening_evidence FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_prospective_product_transfer_opening_immutable BEFORE UPDATE OR DELETE
 ON private.fiscal_prospective_product_transfer_opening_evidence FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE FUNCTION private.fiscal_prospective_product_transfer_projection(p_org uuid,p_branch uuid,p_product uuid,p_from uuid,p_to uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE; e private.fiscal_prospective_product_transfer_opening_evidence%ROWTYPE;
 old public.daily_closes%ROWTYPE; src public.inventory_batches%ROWTYPE; dst public.inventory_batches%ROWTYPE;
 received public.inventory_batches%ROWTYPE; base public.product_units%ROWTYPE; f private.fiscal_product_transfer_source%ROWTYPE;
 out_row public.inventory_ledger%ROWTYPE; in_row public.inventory_ledger%ROWTYPE; h public.warehouse_transfers%ROWTYPE; i public.warehouse_transfer_items%ROWTYPE;
 v_scope uuid[]; day date; old_cutoff timestamptz; new_cutoff timestamptz; n bigint; ids jsonb;
 from_open numeric; to_open numeric; cost numeric; moved numeric:=0; from_end numeric; to_end numeric;
 from_current numeric; to_current numeric; from_lots bigint; to_lots bigint; from_qty numeric; to_qty numeric; from_value numeric; to_value numeric;
BEGIN
 IF NOT private.fiscal_stage_owner(p_org) OR NOT public.user_may_access_branch(p_branch)
 OR NOT COALESCE(public.can_permission('inventory.view') AND public.can_permission('warehouses.view')
 AND public.can_permission('inventory.ledger.view') AND public.can_permission('reports.costing'),false)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_REPORT_ACCESS_REQUIRED'); END IF;
 SELECT * INTO r FROM private.fiscal_prospective_receipt WHERE organization_id=p_org AND final_boundaries ? p_branch::text;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_RECEIPT_REQUIRED'); END IF;
 SELECT array_agg(id ORDER BY id) INTO v_scope FROM public.branches WHERE organization_id=p_org;
 IF v_scope IS NULL OR EXISTS(SELECT 1 FROM public.branches WHERE organization_id=p_org AND is_active IS DISTINCT FROM true)
 OR EXISTS(SELECT 1 FROM unnest(v_scope) b(id) WHERE NOT public.user_may_access_branch(b.id))
 OR (SELECT array_agg(key::uuid ORDER BY key::uuid) FROM jsonb_object_keys(r.final_boundaries) t(key)) IS DISTINCT FROM v_scope
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN'); END IF;
 SELECT * INTO old FROM public.daily_closes WHERE id=(r.final_boundaries->p_branch::text->>'daily_close_id')::uuid
 AND branch_id=p_branch AND business_date=r.through_date AND status='closed';
 IF NOT FOUND OR md5(to_jsonb(old)::text) IS DISTINCT FROM r.final_boundaries->p_branch::text->>'digest'
 OR NOT COALESCE(pg_input_is_valid(r.final_boundaries->p_branch::text->>'window_end','timestamp with time zone'),false)
 OR NOT COALESCE(pg_input_is_valid(old.report_snapshot->>'window_end','timestamp with time zone'),false)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ORIGINAL_BOUNDARY_CHANGED'); END IF;
 old_cutoff:=(r.final_boundaries->p_branch::text->>'window_end')::timestamptz;
 IF (old.report_snapshot->>'window_end')::timestamptz IS DISTINCT FROM old_cutoff
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ORIGINAL_BOUNDARY_CHANGED'); END IF;
 day:=private.fiscal_stage_current_fixed_date(p_org,p_branch);
 IF day IS NULL OR day IS DISTINCT FROM r.through_date+1 OR day IS DISTINCT FROM CURRENT_DATE
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_REPORT_DATE_CONFLICT'); END IF;
 new_cutoff:=private.business_day_fixed_cutoff(p_branch,day);
 IF new_cutoff IS NULL OR new_cutoff<=old_cutoff OR
 NOT EXISTS(SELECT 1 FROM public.business_day_state WHERE branch_id=p_branch AND business_date=day AND started_at=old_cutoff)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_REPORT_WINDOW_UNVERIFIED'); END IF;
 IF p_from IS NULL OR p_to IS NULL OR p_from=p_to
 OR (SELECT count(*) FROM public.warehouses WHERE id IN(p_from,p_to) AND branch_id=p_branch AND is_active)<>2
 OR NOT EXISTS(SELECT 1 FROM public.products WHERE id=p_product AND branch_id=p_branch AND is_active)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_REPORT_COORDINATE_UNVERIFIED'); END IF;
 SELECT * INTO e FROM private.fiscal_prospective_product_transfer_opening_evidence WHERE receipt_id=r.id AND branch_id=p_branch
 AND product_id=p_product AND from_warehouse_id=p_from AND to_warehouse_id=p_to;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_OPENING_UNASSESSED'); END IF;
 SELECT * INTO src FROM public.inventory_batches WHERE id=e.from_lot_id AND branch_id=p_branch AND warehouse_id=p_from AND product_id=p_product;
 IF NOT FOUND OR (to_jsonb(src)-ARRAY['quantity','updated_at']) IS DISTINCT FROM (e.from_lot_at_cutoff-ARRAY['quantity','updated_at'])
 OR src.created_at>=old_cutoff OR src.source_type IS DISTINCT FROM 'opening'
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_OPENING_SOURCE_CHANGED_OR_UNSUPPORTED'); END IF;
 SELECT * INTO dst FROM public.inventory_batches WHERE id=e.to_lot_id AND branch_id=p_branch AND warehouse_id=p_to AND product_id=p_product;
 IF NOT FOUND OR to_jsonb(dst) IS DISTINCT FROM e.to_lot_at_cutoff OR dst.created_at>=old_cutoff OR dst.source_type IS DISTINCT FROM 'opening'
 OR src.batch_number IS NOT DISTINCT FROM dst.batch_number OR src.unit_cost IS NULL OR src.unit_cost<=0 OR dst.unit_cost IS DISTINCT FROM src.unit_cost
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_OPENING_SOURCE_CHANGED_OR_UNSUPPORTED'); END IF;
 SELECT * INTO base FROM public.product_units WHERE id=e.base_unit_id AND product_id=p_product AND is_base AND conversion_factor=1;
 IF NOT FOUND OR to_jsonb(base) IS DISTINCT FROM e.base_unit_at_cutoff
 OR (SELECT count(*) FROM public.product_units WHERE product_id=p_product AND is_base)<>1
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_REPORT_UNIT_UNVERIFIED'); END IF;
 -- Opening belongs exclusively to assessed immutable cutoff snapshots.
 from_open:=(e.from_lot_at_cutoff->>'quantity')::numeric;
 to_open:=(e.to_lot_at_cutoff->>'quantity')::numeric;
 cost:=(e.from_lot_at_cutoff->>'unit_cost')::numeric;
 IF from_open IS NULL OR from_open<=0 OR to_open IS NULL OR to_open<=0 OR cost IS NULL OR cost<=0
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_OPENING_SOURCE_CHANGED_OR_UNSUPPORTED'); END IF;
 SELECT count(*) INTO n FROM public.inventory_ledger WHERE branch_id=p_branch AND product_id=p_product AND warehouse_id IN(p_from,p_to) AND created_at>=old_cutoff;
 IF n NOT IN(0,2) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_REPORT_MOVEMENT_UNSUPPORTED'); END IF;
 IF n=2 THEN
  SELECT * INTO out_row FROM public.inventory_ledger WHERE branch_id=p_branch AND product_id=p_product AND warehouse_id=p_from AND created_at>=old_cutoff;
  IF NOT FOUND OR out_row.reference_type IS DISTINCT FROM 'warehouse_transfer' OR out_row.reference_id IS NULL
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_REPORT_MOVEMENT_UNSUPPORTED'); END IF;
  SELECT * INTO f FROM private.fiscal_product_transfer_source WHERE transfer_id=out_row.reference_id
  AND branch_id=p_branch AND product_id=p_product AND from_warehouse_id=p_from AND to_warehouse_id=p_to AND base_unit_id=e.base_unit_id;
  IF NOT FOUND OR f.effective_date IS DISTINCT FROM day OR f.requested_at<old_cutoff OR f.requested_at>=new_cutoff
  OR f.approved_at<f.requested_at OR f.approved_at>=new_cutoff OR f.quantity<=0 OR f.quantity>=from_open
  OR f.recorded_cost IS DISTINCT FROM f.quantity*cost
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_REPORT_SOURCE_UNVERIFIED'); END IF;
  moved:=f.quantity;
  SELECT * INTO in_row FROM public.inventory_ledger WHERE branch_id=p_branch AND product_id=p_product AND warehouse_id=p_to
  AND reference_type='warehouse_transfer' AND reference_id=f.transfer_id AND created_at>=old_cutoff;
  IF NOT FOUND OR in_row.created_at>=new_cutoff OR out_row.created_at>=new_cutoff
  OR in_row.raw_material_id IS NOT NULL OR out_row.raw_material_id IS NOT NULL
  OR in_row.entry_type IS DISTINCT FROM 'transfer' OR out_row.entry_type IS DISTINCT FROM 'transfer'
  OR out_row.quantity IS DISTINCT FROM -moved OR in_row.quantity IS DISTINCT FROM moved
  OR out_row.unit_cost IS DISTINCT FROM cost OR in_row.unit_cost IS DISTINCT FROM cost
  OR out_row.total_cost IS DISTINCT FROM -moved*cost OR in_row.total_cost IS DISTINCT FROM moved*cost
  OR out_row.batch_number IS DISTINCT FROM src.batch_number OR in_row.batch_number IS DISTINCT FROM src.batch_number
  OR out_row.before_qty IS DISTINCT FROM from_open OR out_row.after_qty IS DISTINCT FROM from_open-moved
  OR in_row.before_qty IS DISTINCT FROM to_open OR in_row.after_qty IS DISTINCT FROM to_open+moved
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_REPORT_LEDGER_UNVERIFIED'); END IF;
  SELECT jsonb_agg(id ORDER BY id) INTO ids FROM public.inventory_ledger WHERE reference_type='warehouse_transfer' AND reference_id=f.transfer_id;
  IF ids IS DISTINCT FROM f.ledger_ids OR jsonb_array_length(ids)<>2
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_REPORT_LEDGER_UNVERIFIED'); END IF;
  SELECT * INTO h FROM public.warehouse_transfers WHERE id=f.transfer_id AND branch_id=p_branch AND from_warehouse_id=p_from AND to_warehouse_id=p_to AND status='approved';
  IF NOT FOUND OR COALESCE(h.to_branch_id,h.branch_id) IS DISTINCT FROM p_branch OR h.created_at IS DISTINCT FROM f.requested_at
  OR h.approved_at IS DISTINCT FROM f.approved_at OR (SELECT count(*) FROM public.warehouse_transfer_items WHERE transfer_id=f.transfer_id)<>1
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_REPORT_SOURCE_UNVERIFIED'); END IF;
  SELECT * INTO i FROM public.warehouse_transfer_items WHERE id=f.transfer_item_id AND transfer_id=f.transfer_id AND product_id=p_product AND destination_product_id=p_product;
  IF NOT FOUND OR i.raw_material_id IS NOT NULL OR i.destination_raw_material_id IS NOT NULL OR i.quantity IS DISTINCT FROM moved
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_REPORT_SOURCE_UNVERIFIED'); END IF;
  IF (SELECT count(*) FROM public.stock_transactions st WHERE st.branch_id=p_branch AND st.product_id=p_product AND st.warehouse_id IN(p_from,p_to) AND st.created_at>=old_cutoff)<>2
  OR NOT EXISTS(SELECT 1 FROM public.stock_transactions st WHERE st.reference_type='warehouse_transfer' AND st.reference_id=f.transfer_id AND st.branch_id=p_branch AND st.product_id=p_product AND st.warehouse_id=p_from
   AND st.transaction_type='transfer' AND NOT st.component_flow AND st.quantity=-moved AND st.before_quantity=from_open AND st.after_quantity=from_open-moved AND st.unit_cost=cost AND st.created_at>=old_cutoff AND st.created_at<new_cutoff)
  OR NOT EXISTS(SELECT 1 FROM public.stock_transactions st WHERE st.reference_type='warehouse_transfer' AND st.reference_id=f.transfer_id AND st.branch_id=p_branch AND st.product_id=p_product AND st.warehouse_id=p_to
   AND st.transaction_type='transfer' AND NOT st.component_flow AND st.quantity=moved AND st.before_quantity=to_open AND st.after_quantity=to_open+moved AND st.unit_cost=cost AND st.created_at>=old_cutoff AND st.created_at<new_cutoff)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_REPORT_TRANSACTION_UNVERIFIED'); END IF;
  SELECT * INTO received FROM public.inventory_batches WHERE branch_id=p_branch AND warehouse_id=p_to AND product_id=p_product AND source_type='warehouse_transfer' AND source_id=f.transfer_id;
  IF NOT FOUND OR received.created_at<old_cutoff OR received.created_at>=new_cutoff OR received.quantity IS DISTINCT FROM moved
  OR received.unit_cost IS DISTINCT FROM cost OR received.batch_number IS DISTINCT FROM src.batch_number
  OR received.production_date IS DISTINCT FROM src.production_date OR received.expiry_date IS DISTINCT FROM src.expiry_date
  OR (SELECT count(*) FROM public.inventory_batches WHERE source_type='warehouse_transfer' AND source_id=f.transfer_id)<>1
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_REPORT_RECEIPT_LOT_UNVERIFIED'); END IF;
  -- Same branch stock transfer is internal, not a new GL entry.
  IF EXISTS(SELECT 1 FROM public.journal_entries WHERE reference_type='warehouse_transfer' AND reference_id=f.transfer_id)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_REPORT_UNEXPECTED_JOURNAL'); END IF;
 ELSE
  IF EXISTS(SELECT 1 FROM public.stock_transactions st WHERE st.branch_id=p_branch AND st.product_id=p_product AND st.warehouse_id IN(p_from,p_to) AND st.created_at>=old_cutoff)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_REPORT_TRANSACTION_UNVERIFIED'); END IF;
 END IF;
 from_end:=from_open-moved;to_end:=to_open+moved;
 IF src.quantity IS DISTINCT FROM from_end OR dst.quantity IS DISTINCT FROM to_open
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_REPORT_SOURCE_LOT_QUANTITY_CONFLICT'); END IF;
 SELECT quantity INTO from_current FROM public.inventory WHERE branch_id=p_branch AND product_id=p_product AND warehouse_id=p_from;
 SELECT quantity INTO to_current FROM public.inventory WHERE branch_id=p_branch AND product_id=p_product AND warehouse_id=p_to;
 IF from_current IS DISTINCT FROM from_end OR to_current IS DISTINCT FROM to_end
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_REPORT_CURRENT_MIRROR_CONFLICT'); END IF;
 SELECT count(*),sum(quantity),sum(quantity*unit_cost) INTO from_lots,from_qty,from_value FROM public.inventory_batches WHERE branch_id=p_branch AND product_id=p_product AND warehouse_id=p_from;
 SELECT count(*),sum(quantity),sum(quantity*unit_cost) INTO to_lots,to_qty,to_value FROM public.inventory_batches WHERE branch_id=p_branch AND product_id=p_product AND warehouse_id=p_to;
 IF from_lots<>1 OR to_lots<>1+n/2 OR from_qty IS DISTINCT FROM from_end OR to_qty IS DISTINCT FROM to_end OR from_value IS DISTINCT FROM from_end*cost OR to_value IS DISTINCT FROM to_end*cost
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_REPORT_LOT_SCOPE_UNSUPPORTED'); END IF;
 RETURN jsonb_build_object('success',true,'ready',false,'historically_certified',false,'selected_pair_only',true,'receipt_id',r.id,
 'product_id',p_product,'base_unit_id',e.base_unit_id,'from_warehouse_id',p_from,'to_warehouse_id',p_to,'period_start',day,'period_end',day,
 'old_boundary_digest',r.final_boundaries->p_branch::text->>'digest','old_origin_digest',md5(e.from_lot_at_cutoff::text),'old_destination_digest',md5(e.to_lot_at_cutoff::text),
 'opening_mode','carried_known','unit_cost',cost,'from_opening_quantity',from_open,'from_opening_value',from_open*cost,
 'to_opening_quantity',to_open,'to_opening_value',to_open*cost,'transfer_quantity',moved,'transfer_value',moved*cost,
 'from_ending_quantity',from_end,'from_ending_value',from_end*cost,'to_ending_quantity',to_end,'to_ending_value',to_end*cost,
 'operational_from_quantity',from_current,'operational_to_quantity',to_current,
 'branch_net_transfer_quantity',0,'branch_net_transfer_value',0,'journal_expected',false,
 'transfer_id',f.transfer_id,'ledger_ids',f.ledger_ids,'received_lot_id',received.id);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_prospective_product_transfer_projection(uuid,uuid,uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
