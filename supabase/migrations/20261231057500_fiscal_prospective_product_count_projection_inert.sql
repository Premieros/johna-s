-- Inactive selected product/warehouse opening lot and one positive count projection.
BEGIN;
CREATE TABLE private.fiscal_prospective_product_opening_evidence(
 receipt_id uuid NOT NULL REFERENCES private.fiscal_prospective_receipt(id),
 branch_id uuid NOT NULL REFERENCES public.branches(id), warehouse_id uuid NOT NULL REFERENCES public.warehouses(id),
 product_id uuid NOT NULL REFERENCES public.products(id), base_unit_id uuid NOT NULL REFERENCES public.product_units(id),
 old_lot_id uuid NOT NULL REFERENCES public.inventory_batches(id),
 lot_at_cutoff jsonb NOT NULL CHECK(jsonb_typeof(lot_at_cutoff)='object'),
 base_unit_at_cutoff jsonb NOT NULL CHECK(jsonb_typeof(base_unit_at_cutoff)='object'),
 PRIMARY KEY(receipt_id,branch_id,warehouse_id,product_id)
);
ALTER TABLE private.fiscal_prospective_product_opening_evidence ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_prospective_product_opening_evidence FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_prospective_product_opening_immutable BEFORE UPDATE OR DELETE
 ON private.fiscal_prospective_product_opening_evidence FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE FUNCTION private.fiscal_prospective_product_count_projection(p_org uuid,p_branch uuid,p_warehouse uuid,p_product uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE; e private.fiscal_prospective_product_opening_evidence%ROWTYPE;
 old public.daily_closes%ROWTYPE; lot public.inventory_batches%ROWTYPE; new_lot public.inventory_batches%ROWTYPE;
 base public.product_units%ROWTYPE; f private.fiscal_product_count_apply_source%ROWTYPE;
 l public.inventory_ledger%ROWTYPE; h public.stock_counts%ROWTYPE; item public.stock_count_items%ROWTYPE; j public.journal_entries%ROWTYPE;
 v_scope uuid[]; day date; old_cutoff timestamptz; new_cutoff timestamptz;
 opening_qty numeric; cost numeric; increase_qty numeric:=0; ending_qty numeric; operational_qty numeric;
 n bigint; v_lot_count bigint; v_lot_qty numeric; v_lot_value numeric;
 v_expected_value numeric; v_debit numeric; v_credit numeric; v_fg numeric; v_variance numeric;
BEGIN
 IF NOT private.fiscal_stage_owner(p_org) OR NOT public.user_may_access_branch(p_branch)
 OR NOT COALESCE(public.can_permission('inventory.view') AND public.can_permission('inventory.ledger.view')
 AND public.can_permission('warehouses.view') AND public.can_permission('reports.costing'),false)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_REPORT_ACCESS_REQUIRED'); END IF;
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
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_REPORT_POSTING_DATE_CONFLICT'); END IF;
 new_cutoff:=private.business_day_fixed_cutoff(p_branch,day);
 IF new_cutoff IS NULL OR new_cutoff<=old_cutoff OR
 NOT EXISTS(SELECT 1 FROM public.business_day_state WHERE branch_id=p_branch AND business_date=day AND started_at=old_cutoff)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_REPORT_WINDOW_UNVERIFIED'); END IF;
 IF NOT EXISTS(SELECT 1 FROM public.warehouses WHERE id=p_warehouse AND branch_id=p_branch AND is_active)
 OR NOT EXISTS(SELECT 1 FROM public.products WHERE id=p_product AND branch_id=p_branch AND is_active)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_REPORT_COORDINATE_UNVERIFIED'); END IF;
 SELECT * INTO e FROM private.fiscal_prospective_product_opening_evidence
 WHERE receipt_id=r.id AND branch_id=p_branch AND warehouse_id=p_warehouse AND product_id=p_product;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_OPENING_UNASSESSED'); END IF;
 SELECT * INTO lot FROM public.inventory_batches WHERE id=e.old_lot_id AND branch_id=p_branch AND warehouse_id=p_warehouse AND product_id=p_product;
 IF NOT FOUND OR to_jsonb(lot) IS DISTINCT FROM e.lot_at_cutoff OR lot.created_at>=old_cutoff
 OR lot.quantity<=0 OR lot.unit_cost<=0 OR lot.source_type IS DISTINCT FROM 'opening'
 OR NOT EXISTS(SELECT 1 FROM public.products WHERE id=p_product AND branch_id=p_branch AND cost_price=lot.unit_cost)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_OPENING_SOURCE_CHANGED_OR_UNSUPPORTED'); END IF;
 SELECT * INTO base FROM public.product_units WHERE id=e.base_unit_id AND product_id=p_product AND is_base AND conversion_factor=1;
 IF NOT FOUND OR to_jsonb(base) IS DISTINCT FROM e.base_unit_at_cutoff
 OR (SELECT count(*) FROM public.product_units WHERE product_id=p_product AND is_base)<>1
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_REPORT_BASE_UNIT_UNVERIFIED'); END IF;
 -- Read assessed immutable evidence, not current aggregate or an assumed zero.
 opening_qty:=(e.lot_at_cutoff->>'quantity')::numeric; cost:=(e.lot_at_cutoff->>'unit_cost')::numeric;
 SELECT count(*) INTO n FROM public.inventory_ledger
 WHERE branch_id=p_branch AND warehouse_id=p_warehouse AND product_id=p_product AND created_at>=old_cutoff;
 IF n>1 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_REPORT_MOVEMENT_UNSUPPORTED'); END IF;
 IF n=1 THEN
  SELECT * INTO l FROM public.inventory_ledger
  WHERE branch_id=p_branch AND warehouse_id=p_warehouse AND product_id=p_product AND created_at>=old_cutoff;
  IF l.created_at>=new_cutoff OR l.raw_material_id IS NOT NULL OR l.reference_type IS DISTINCT FROM 'stock_count' OR l.reference_id IS NULL
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_REPORT_MOVEMENT_UNSUPPORTED'); END IF;
  SELECT * INTO f FROM private.fiscal_product_count_apply_source WHERE stock_count_id=l.reference_id AND ledger_id=l.id
  AND branch_id=p_branch AND warehouse_id=p_warehouse AND product_id=p_product AND base_unit_id=e.base_unit_id;
  IF NOT FOUND OR f.effective_date IS DISTINCT FROM day OR f.before_quantity IS DISTINCT FROM opening_qty
  OR f.unit_cost IS DISTINCT FROM cost OR f.counted_quantity<=opening_qty OR f.counted_at<old_cutoff OR f.counted_at>=new_cutoff
  OR f.applied_at<f.counted_at OR f.applied_at>=new_cutoff
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_REPORT_COUNT_SOURCE_UNVERIFIED'); END IF;
  increase_qty:=f.counted_quantity-f.before_quantity;
  IF l.quantity IS DISTINCT FROM increase_qty OR l.unit_cost IS DISTINCT FROM cost OR l.total_cost IS DISTINCT FROM increase_qty*cost
  OR l.before_qty IS DISTINCT FROM opening_qty OR l.after_qty IS DISTINCT FROM f.counted_quantity
  OR (SELECT count(*) FROM public.inventory_ledger WHERE reference_type='stock_count' AND reference_id=f.stock_count_id)<>1
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_REPORT_LEDGER_UNVERIFIED'); END IF;
  IF (SELECT count(*) FROM public.stock_transactions st WHERE st.branch_id=p_branch AND st.warehouse_id=p_warehouse AND st.product_id=p_product AND st.created_at>=old_cutoff)<>1
  OR NOT EXISTS(SELECT 1 FROM public.stock_transactions st WHERE st.branch_id=p_branch AND st.warehouse_id=p_warehouse AND st.product_id=p_product
   AND st.reference_type='stock_count' AND st.reference_id=f.stock_count_id AND st.transaction_type='adjustment' AND NOT st.component_flow
   AND st.quantity=increase_qty AND st.before_quantity=opening_qty AND st.after_quantity=f.counted_quantity AND st.unit_cost=cost
   AND st.created_at>=old_cutoff AND st.created_at<new_cutoff)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_REPORT_TRANSACTION_UNVERIFIED'); END IF;
  SELECT * INTO h FROM public.stock_counts WHERE id=f.stock_count_id AND branch_id=p_branch AND warehouse_id=p_warehouse AND status='applied';
  IF NOT FOUND OR h.created_at IS DISTINCT FROM f.counted_at OR h.applied_at IS DISTINCT FROM f.applied_at
  OR h.approved_at IS NULL OR h.approved_at<h.created_at OR h.approved_at>h.applied_at
  OR (SELECT count(*) FROM public.stock_count_items WHERE stock_count_id=f.stock_count_id)<>1
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_REPORT_COUNT_SOURCE_UNVERIFIED'); END IF;
  SELECT * INTO item FROM public.stock_count_items WHERE stock_count_id=f.stock_count_id AND product_id=p_product AND raw_material_id IS NULL;
  IF NOT FOUND OR item.system_quantity IS DISTINCT FROM opening_qty OR item.counted_quantity IS DISTINCT FROM f.counted_quantity
  OR item.unit_cost IS DISTINCT FROM cost
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_REPORT_COUNT_SOURCE_UNVERIFIED'); END IF;
  SELECT * INTO new_lot FROM public.inventory_batches WHERE branch_id=p_branch AND warehouse_id=p_warehouse AND product_id=p_product
  AND source_type='stock_count' AND source_id=f.stock_count_id;
  IF NOT FOUND OR new_lot.created_at<old_cutoff OR new_lot.created_at>=new_cutoff OR new_lot.unit_cost IS DISTINCT FROM cost
  OR new_lot.quantity IS DISTINCT FROM increase_qty OR new_lot.batch_number IS DISTINCT FROM l.batch_number
  OR (SELECT count(*) FROM public.inventory_batches WHERE source_type='stock_count' AND source_id=f.stock_count_id)<>1
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_REPORT_NEW_LOT_UNVERIFIED'); END IF;
  SELECT * INTO j FROM public.journal_entries WHERE id=f.journal_id AND branch_id=p_branch AND reference_type='stock_count'
  AND reference_id=f.stock_count_id AND entry_date=day;
  IF NOT FOUND OR j.created_at<old_cutoff OR j.created_at>=new_cutoff
  OR (SELECT count(*) FROM public.journal_entries WHERE reference_type='stock_count' AND reference_id=f.stock_count_id)<>1
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_REPORT_JOURNAL_UNVERIFIED'); END IF;
  v_expected_value:=round(increase_qty*cost,2);
  SELECT sum(jl.debit),sum(jl.credit),sum(jl.debit-jl.credit) FILTER(WHERE a.semantic_key='inventory_fg'),
   sum(jl.credit-jl.debit) FILTER(WHERE a.semantic_key='stock_variance')
  INTO v_debit,v_credit,v_fg,v_variance FROM public.journal_entry_lines jl
  LEFT JOIN public.account_mappings a ON a.branch_id=p_branch AND a.account_id=jl.account_id
  AND a.semantic_key IN('inventory_fg','stock_variance') WHERE jl.journal_entry_id=j.id;
  IF v_debit IS DISTINCT FROM v_expected_value OR v_credit IS DISTINCT FROM v_expected_value
  OR v_fg IS DISTINCT FROM v_expected_value OR v_variance IS DISTINCT FROM v_expected_value
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_REPORT_JOURNAL_UNVERIFIED'); END IF;
 END IF;
 IF n=0 AND EXISTS(SELECT 1 FROM public.stock_transactions st WHERE st.branch_id=p_branch AND st.warehouse_id=p_warehouse AND st.product_id=p_product AND st.created_at>=old_cutoff)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_REPORT_TRANSACTION_UNVERIFIED'); END IF;
 ending_qty:=opening_qty+increase_qty;
 SELECT quantity INTO operational_qty FROM public.inventory WHERE branch_id=p_branch AND warehouse_id=p_warehouse AND product_id=p_product;
 IF NOT FOUND OR operational_qty IS DISTINCT FROM ending_qty
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_REPORT_CURRENT_MIRROR_CONFLICT'); END IF;
 SELECT count(*),sum(quantity),sum(quantity*unit_cost) INTO v_lot_count,v_lot_qty,v_lot_value FROM public.inventory_batches
 WHERE branch_id=p_branch AND warehouse_id=p_warehouse AND product_id=p_product;
 IF v_lot_count IS DISTINCT FROM (n+1) OR v_lot_qty IS DISTINCT FROM ending_qty OR v_lot_value IS DISTINCT FROM ending_qty*cost
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_REPORT_LOT_SCOPE_UNSUPPORTED'); END IF;
 RETURN jsonb_build_object('success',true,'ready',false,'historically_certified',false,'selected_coordinate_only',true,
 'receipt_id',r.id,'warehouse_id',p_warehouse,'product_id',p_product,'base_unit_id',e.base_unit_id,'period_start',day,'period_end',day,
 'old_boundary_digest',r.final_boundaries->p_branch::text->>'digest','old_lot_digest',md5(e.lot_at_cutoff::text),
 'opening_mode','carried_known','old_observed_quantity',opening_qty,'old_observed_value',opening_qty*cost,
 'new_opening_quantity',opening_qty,'new_opening_value',opening_qty*cost,'unit_cost',cost,
 'new_count_increase',increase_qty,'new_count_value',increase_qty*cost,'new_ending_quantity',ending_qty,'new_ending_value',ending_qty*cost,
 'operational_current_quantity',operational_qty,'new_lot_id',new_lot.id,'stock_count_id',f.stock_count_id,'ledger_id',f.ledger_id,'journal_id',f.journal_id);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_prospective_product_count_projection(uuid,uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
