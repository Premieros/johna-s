-- Expose exact receipt-era approved raw count movement, never treating the
-- variance valuation as physical stock balance or full inventory value.
BEGIN;
CREATE FUNCTION private.fiscal_recorded_raw_count_movements(p_org uuid,p_branch uuid,p_warehouse uuid,p_raw uuid,p_day date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE;v_start timestamptz;v_end timestamptz;n bigint;qty numeric;value numeric;v record;amount numeric;
BEGIN
 IF auth.uid() IS NULL OR NOT private.fiscal_stage_owner(p_org) OR NOT public.can_review_fiscal_period(p_branch) OR NOT public.user_may_access_branch(p_branch)
 OR NOT public.can_permission('inventory.ledger.view') OR NOT public.can_permission('inventory.view') OR NOT public.can_permission('warehouses.view')
 OR NOT public.can_permission('raw_materials.view') OR p_warehouse IS NULL OR p_raw IS NULL OR p_day IS NULL
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_COUNT_REPORT_ACCESS_REQUIRED'); END IF;
 SELECT * INTO r FROM private.fiscal_prospective_receipt WHERE organization_id=p_org;
 IF NOT FOUND OR NOT private.fiscal_report_receipt_scope_valid(p_branch,r.id) OR p_day<>r.through_date+1
 OR private.fiscal_old_daily_report_guard(p_branch,r.through_date,NULL)->>'success' IS DISTINCT FROM 'true'
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_COUNT_REPORT_BOUNDARY_UNVERIFIED'); END IF;
 SELECT count(*),min(window_start),min(window_end),sum(counted_quantity-before_quantity),sum((counted_quantity-before_quantity)*approved_unit_cost)
 INTO n,v_start,v_end,qty,value FROM private.fiscal_raw_count_apply_source
 WHERE organization_id=p_org AND branch_id=p_branch AND warehouse_id=p_warehouse AND raw_material_id=p_raw AND effective_date=p_day;
 IF n=0 THEN RETURN jsonb_build_object('success',true,'recorded_count_available',false,'recorded_count_documents',0,'recorded_quantity_delta',NULL,'recorded_approved_movement_value',NULL,'opening_assessed',false,'full_balance',false); END IF;
 IF n>500 OR v_start IS NULL OR v_end IS NULL OR v_start>=v_end
 OR NOT COALESCE(pg_input_is_valid(r.final_boundaries->p_branch::text->>'window_end','timestamp with time zone'),false)
 OR v_start IS DISTINCT FROM (r.final_boundaries->p_branch::text->>'window_end')::timestamptz
 OR EXISTS(SELECT 1 FROM private.fiscal_raw_count_apply_source f WHERE f.organization_id=p_org AND f.branch_id=p_branch AND f.warehouse_id=p_warehouse AND f.raw_material_id=p_raw AND f.effective_date=p_day
 AND (f.window_start<>v_start OR f.window_end<>v_end))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_COUNT_REPORT_WINDOW_UNVERIFIED'); END IF;
 FOR v IN
  SELECT f.*,l.quantity ledger_qty,l.unit_cost ledger_cost,l.total_cost ledger_value,l.created_at ledger_at,l.approved_cost_basis basis,l.approved_price_source price_source,
   l.approved_price_at price_at,l.approved_price_ref price_ref,l.approved_cost_recorded_at cost_recorded_at,j.entry_date journal_date,
   h.status,h.created_at header_created,h.applied_at header_applied,i.system_quantity,i.counted_quantity item_counted,i.unit_cost item_cost,
   (SELECT sum(jl.debit) FROM public.journal_entry_lines jl WHERE jl.journal_entry_id=f.journal_id) journal_debit,
   (SELECT sum(jl.credit) FROM public.journal_entry_lines jl WHERE jl.journal_entry_id=f.journal_id) journal_credit,
   (SELECT sum(jl.debit-jl.credit) FROM public.journal_entry_lines jl WHERE jl.journal_entry_id=f.journal_id AND jl.account_id=f.rm_account_id) inventory_rm,
   (SELECT sum(jl.credit-jl.debit) FROM public.journal_entry_lines jl WHERE jl.journal_entry_id=f.journal_id AND jl.account_id=f.variance_account_id) stock_variance
  FROM private.fiscal_raw_count_apply_source f
  LEFT JOIN public.inventory_ledger l ON l.id=f.ledger_id AND l.reference_id=f.stock_count_id AND l.reference_type='stock_count' AND l.branch_id=f.branch_id AND l.warehouse_id=f.warehouse_id AND l.raw_material_id=f.raw_material_id
  LEFT JOIN public.journal_entries j ON j.id=f.journal_id AND j.branch_id=f.branch_id AND j.reference_type='stock_count' AND j.reference_id=f.stock_count_id
  LEFT JOIN public.stock_counts h ON h.id=f.stock_count_id AND h.branch_id=f.branch_id AND h.warehouse_id=f.warehouse_id
  LEFT JOIN public.stock_count_items i ON i.id=f.stock_count_item_id AND i.stock_count_id=f.stock_count_id AND i.raw_material_id=f.raw_material_id
  WHERE f.organization_id=p_org AND f.branch_id=p_branch AND f.warehouse_id=p_warehouse AND f.raw_material_id=p_raw AND f.effective_date=p_day
 LOOP
  amount:=(v.counted_quantity-v.before_quantity)*v.approved_unit_cost;
  IF v.ledger_qty IS DISTINCT FROM v.counted_quantity-v.before_quantity OR v.ledger_cost IS DISTINCT FROM v.approved_unit_cost OR v.ledger_value IS DISTINCT FROM amount
  OR v.ledger_at IS DISTINCT FROM v.counted_at OR v.basis IS DISTINCT FROM 'approved_last_known' OR v.price_source IS DISTINCT FROM v.approved_price_source
  OR v.price_at IS DISTINCT FROM v.approved_price_at OR v.price_ref IS DISTINCT FROM v.approved_price_ref OR v.cost_recorded_at IS NULL OR v.cost_recorded_at<v_start OR v.cost_recorded_at>=v_end
  OR v.journal_date IS DISTINCT FROM p_day OR v.status IS DISTINCT FROM 'applied' OR v.header_created IS DISTINCT FROM v.counted_at OR v.header_applied IS DISTINCT FROM v.applied_at
  OR v.system_quantity IS DISTINCT FROM v.before_quantity OR v.item_counted IS DISTINCT FROM v.counted_quantity OR v.item_cost IS DISTINCT FROM v.approved_unit_cost
  OR v.journal_debit IS DISTINCT FROM abs(amount) OR v.journal_credit IS DISTINCT FROM abs(amount) OR v.inventory_rm IS DISTINCT FROM amount OR v.stock_variance IS DISTINCT FROM amount
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_COUNT_REPORT_SOURCE_CHANGED'); END IF;
 END LOOP;
 IF EXISTS(SELECT 1 FROM public.inventory_ledger l WHERE l.branch_id=p_branch AND l.warehouse_id=p_warehouse AND l.raw_material_id=p_raw
 AND l.reference_type='stock_count' AND l.created_at>=v_start AND l.created_at<v_end
 AND NOT EXISTS(SELECT 1 FROM private.fiscal_raw_count_apply_source f WHERE f.ledger_id=l.id AND f.branch_id=p_branch AND f.warehouse_id=p_warehouse AND f.raw_material_id=p_raw AND f.effective_date=p_day))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_COUNT_REPORT_UNBOUND_MOVEMENT'); END IF;
 RETURN jsonb_build_object('success',true,'recorded_count_available',true,'recorded_count_documents',n,'recorded_quantity_delta',qty,
  'recorded_approved_movement_value',value,'approved_price_basis',true,'opening_assessed',false,'full_balance',false);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_recorded_raw_count_movements(uuid,uuid,uuid,uuid,date) FROM PUBLIC,anon,authenticated,service_role;
DO $bind$
DECLARE d text;marker constant text:='RETURN jsonb_build_object(''success'',true,''branch_id'',p_branch_id,''period_side'',side,''mode'',p_mode,''period_start'',p_from,''period_end'',p_to,'||chr(10)||'  ''archive_available'',cov.id IS NOT NULL';
 endmark constant text:='''known_new_quantity'',new_qty,''known_new_value'',new_value,''full_quantity'',NULL,''full_value'',NULL);';
BEGIN
 d:=pg_get_functiondef('public.get_fiscal_recorded_financial_archive(uuid,date,date,text,uuid,text,uuid,uuid)'::regprocedure);
 IF cardinality(string_to_array(d,marker))<>2 OR cardinality(string_to_array(d,endmark))<>2 THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_REPORT_BINDING_DRIFT'; END IF;
 d:=replace(d,marker,'IF side=''new'' AND v_kind=''raw'' AND p_warehouse_id IS NOT NULL THEN proof:=private.fiscal_recorded_raw_count_movements(r.organization_id,p_branch_id,p_warehouse_id,p_item_id,p_to); END IF;'||chr(10)||' '||marker);
 d:=replace(d,endmark,'''known_new_quantity'',new_qty,''known_new_value'',new_value,''recorded_raw_count_movement'',CASE WHEN side=''new'' AND v_kind=''raw'' THEN proof ELSE NULL END,''full_quantity'',NULL,''full_value'',NULL);');
 EXECUTE d;
END $bind$;
COMMIT;
