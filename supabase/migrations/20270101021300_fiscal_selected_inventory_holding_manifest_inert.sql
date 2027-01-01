-- Inert selected recorded inventory holdings from unconsumed native purchase lots.
BEGIN;
CREATE TABLE private.fiscal_selected_inventory_holding_manifest(
 capture_id uuid NOT NULL REFERENCES private.fiscal_prospective_capture(id),branch_id uuid NOT NULL REFERENCES public.branches(id),
 kind text NOT NULL CHECK(kind IN('product','raw')),lot_id uuid NOT NULL,source_manifest jsonb NOT NULL CHECK(jsonb_typeof(source_manifest)='object'),
 created_at timestamptz NOT NULL DEFAULT statement_timestamp(),PRIMARY KEY(capture_id,branch_id,kind,lot_id)
);
ALTER TABLE private.fiscal_selected_inventory_holding_manifest ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_selected_inventory_holding_manifest FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_selected_inventory_holding_manifest_immutable BEFORE UPDATE OR DELETE
 ON private.fiscal_selected_inventory_holding_manifest FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

CREATE FUNCTION private.fiscal_selected_inventory_purchase_lot_source(p_branch uuid,p_kind text,p_lot uuid,p_cutoff timestamptz,p_through date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE pl public.inventory_batches%ROWTYPE; rl public.raw_material_batches%ROWTYPE; item public.purchase_items%ROWTYPE;
 p public.purchases%ROWTYPE; l public.inventory_ledger%ROWTYPE; j public.journal_entries%ROWTYPE;
 wh public.warehouses%ROWTYPE; prod public.products%ROWTYPE; raw public.raw_materials%ROWTYPE;
 pu public.product_units%ROWTYPE; ru public.units%ROWTYPE; v_price private.raw_approved_price_read_model%ROWTYPE;
 latest record; v_wh uuid; v_item uuid; v_purchase uuid; v_unit uuid; v_qty numeric; v_cost numeric; v_total numeric;
 v_lot jsonb; v_unit_json jsonb; v_item_json jsonb; v_batch text; v_created timestamptz; v_mirror numeric;
 v_inventory_gl uuid; v_ap uuid; v_debit numeric; v_credit numeric; v_inventory_debit numeric; v_ap_credit numeric;
 v_lines text; v_price_json jsonb:='null'::jsonb; v_activation jsonb:='[]'::jsonb;
BEGIN
 IF p_kind='product' THEN
  SELECT * INTO pl FROM public.inventory_batches WHERE id=p_lot AND branch_id=p_branch;
  IF NOT FOUND OR pl.source_type IS DISTINCT FROM 'purchase' OR pl.source_id IS NULL
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_PRODUCT_LOT_SOURCE_UNKNOWN'); END IF;
  v_item:=pl.product_id;v_wh:=pl.warehouse_id;v_purchase:=pl.source_id;v_qty:=pl.quantity;v_cost:=pl.unit_cost;v_batch:=pl.batch_number;v_created:=pl.created_at;v_lot:=to_jsonb(pl);
  SELECT * INTO prod FROM public.products WHERE id=v_item AND branch_id=p_branch AND is_active;
  IF NOT FOUND OR (SELECT count(*) FROM public.product_units WHERE product_id=v_item AND is_base)<>1
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_INVENTORY_UNIT_UNKNOWN'); END IF;
  SELECT * INTO pu FROM public.product_units WHERE product_id=v_item AND is_base AND conversion_factor=1;
  IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_INVENTORY_UNIT_UNKNOWN'); END IF;
  v_unit:=pu.id;v_unit_json:=to_jsonb(pu);v_item_json:=to_jsonb(prod);
  SELECT quantity INTO v_mirror FROM public.inventory WHERE branch_id=p_branch AND warehouse_id=v_wh AND product_id=v_item;
  IF NOT FOUND OR (SELECT count(*) FROM public.inventory_batches WHERE branch_id=p_branch AND warehouse_id=v_wh AND product_id=v_item)<>1
   OR (SELECT count(*) FROM public.inventory_ledger WHERE branch_id=p_branch AND warehouse_id=v_wh AND product_id=v_item)<>1
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_INVENTORY_COORDINATE_UNSUPPORTED'); END IF;
  v_inventory_gl:=public.resolve_account_key(p_branch,'inventory_fg');
 ELSIF p_kind='raw' THEN
  SELECT * INTO rl FROM public.raw_material_batches WHERE id=p_lot AND branch_id=p_branch;
  IF NOT FOUND OR rl.source_type IS DISTINCT FROM 'purchase' OR rl.source_id IS NULL
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_LOT_SOURCE_UNKNOWN'); END IF;
  v_item:=rl.raw_material_id;v_wh:=rl.warehouse_id;v_purchase:=rl.source_id;v_qty:=rl.quantity;v_cost:=rl.unit_cost;v_batch:=rl.batch_number;v_created:=rl.created_at;v_lot:=to_jsonb(rl);
  SELECT * INTO raw FROM public.raw_materials WHERE id=v_item AND branch_id=p_branch AND is_active;
  IF NOT FOUND OR raw.unit_id IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_INVENTORY_UNIT_UNKNOWN'); END IF;
  SELECT * INTO ru FROM public.units WHERE id=raw.unit_id AND is_active;
  IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_INVENTORY_UNIT_UNKNOWN'); END IF;
  v_unit:=ru.id;v_unit_json:=to_jsonb(ru);v_item_json:=to_jsonb(raw);
  SELECT quantity INTO v_mirror FROM public.raw_material_warehouse_inventory WHERE branch_id=p_branch AND warehouse_id=v_wh AND raw_material_id=v_item;
  IF NOT FOUND OR (SELECT count(*) FROM public.raw_material_batches WHERE branch_id=p_branch AND raw_material_id=v_item)<>1
  OR (SELECT count(*) FROM public.inventory_ledger WHERE branch_id=p_branch AND raw_material_id=v_item)<>1
  OR EXISTS(SELECT 1 FROM public.raw_fifo_debts d WHERE d.branch_id=p_branch AND d.raw_material_id=v_item)
  OR NOT EXISTS(SELECT 1 FROM public.raw_material_inventory ri WHERE ri.branch_id=p_branch AND ri.raw_material_id=v_item AND ri.quantity=v_qty AND ri.avg_cost=v_cost)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_INVENTORY_COORDINATE_UNSUPPORTED'); END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('digest',md5(to_jsonb(x)::text),'activated_at',x.activated_at) ORDER BY x.activated_at),'[]'::jsonb)
   INTO v_activation FROM private.raw_cost_v2_activated_coordinates x WHERE x.branch_id=p_branch AND (x.warehouse_id IS NULL OR x.warehouse_id=v_wh)
   AND (x.raw_material_id IS NULL OR x.raw_material_id=v_item);
  v_inventory_gl:=public.resolve_account_key(p_branch,'inventory_rm');
 ELSE RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_INVENTORY_KIND_UNSUPPORTED'); END IF;
 IF v_qty IS NULL OR v_qty<=0 OR v_cost IS NULL OR v_cost<=0 OR v_created IS NULL OR v_created>=p_cutoff OR v_mirror IS DISTINCT FROM v_qty
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_INVENTORY_QUANTITY_OR_COST_UNKNOWN'); END IF;
 SELECT * INTO wh FROM public.warehouses WHERE id=v_wh AND branch_id=p_branch AND is_active;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_INVENTORY_WAREHOUSE_UNKNOWN'); END IF;
 v_total:=v_qty*v_cost;
 IF v_total<>round(v_total,2) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_INVENTORY_COST_ROUNDING_UNKNOWN'); END IF;
 SELECT * INTO p FROM public.purchases WHERE id=v_purchase AND branch_id=p_branch AND warehouse_id=v_wh AND status='completed' AND payment_method='credit';
 IF NOT FOUND OR p.supplier_id IS NULL OR NOT EXISTS(SELECT 1 FROM public.suppliers WHERE id=p.supplier_id AND branch_id=p_branch)
 OR p.created_at>=p_cutoff OR v_created<p.created_at OR p.returned_amount IS DISTINCT FROM 0 OR p.paid_amount IS DISTINCT FROM 0
 OR p.discount_amount IS DISTINCT FROM 0 OR p.tax_amount IS DISTINCT FROM 0 OR p.total IS DISTINCT FROM v_total
 OR p.subtotal IS DISTINCT FROM v_total OR (SELECT count(*) FROM public.purchase_items WHERE purchase_id=v_purchase)<>1
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_INVENTORY_PURCHASE_UNKNOWN'); END IF;
 SELECT * INTO item FROM public.purchase_items WHERE purchase_id=v_purchase;
 IF NOT FOUND OR item.created_at>=p_cutoff OR item.created_at<p.created_at OR item.quantity IS DISTINCT FROM v_qty OR item.unit_cost IS DISTINCT FROM v_cost
 OR item.total IS DISTINCT FROM v_total OR (p_kind='product' AND (item.product_id IS DISTINCT FROM v_item OR item.raw_material_id IS NOT NULL OR item.unit_name IS DISTINCT FROM pu.unit_name))
 OR (p_kind='raw' AND (item.raw_material_id IS DISTINCT FROM v_item OR item.product_id IS NOT NULL OR item.unit_name NOT IN(ru.name,ru.symbol)))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_INVENTORY_PURCHASE_LINE_UNKNOWN'); END IF;
 SELECT * INTO l FROM public.inventory_ledger WHERE reference_type='purchase' AND reference_id=v_purchase;
 IF NOT FOUND OR (SELECT count(*) FROM public.inventory_ledger WHERE reference_type='purchase' AND reference_id=v_purchase)<>1
 OR l.branch_id IS DISTINCT FROM p_branch OR l.warehouse_id IS DISTINCT FROM v_wh OR l.entry_type IS DISTINCT FROM 'purchase'
 OR l.batch_number IS DISTINCT FROM v_batch OR l.quantity IS DISTINCT FROM v_qty OR l.unit_cost IS DISTINCT FROM v_cost
 OR l.total_cost IS DISTINCT FROM v_total OR l.before_qty IS DISTINCT FROM 0 OR l.after_qty IS DISTINCT FROM v_qty
 OR l.created_at<p.created_at OR l.created_at>=p_cutoff
 OR (p_kind='product' AND (l.product_id IS DISTINCT FROM v_item OR l.raw_material_id IS NOT NULL))
 OR (p_kind='raw' AND (l.raw_material_id IS DISTINCT FROM v_item OR l.product_id IS NOT NULL))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_INVENTORY_LEDGER_UNKNOWN'); END IF;
 IF p_kind='product' AND (
  (SELECT count(*) FROM public.stock_transactions st WHERE st.branch_id=p_branch AND st.warehouse_id=v_wh AND st.product_id=v_item)<>1
  OR NOT EXISTS(SELECT 1 FROM public.stock_transactions st WHERE st.branch_id=p_branch AND st.warehouse_id=v_wh AND st.product_id=v_item
   AND st.reference_type='purchase' AND st.reference_id=v_purchase AND st.transaction_type='purchase' AND NOT st.component_flow
   AND st.quantity=v_qty AND st.before_quantity=0 AND st.after_quantity=v_qty AND st.unit_cost=v_cost AND st.created_at>=p.created_at AND st.created_at<p_cutoff))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_INVENTORY_TRANSACTION_UNKNOWN'); END IF;
 IF p_kind='raw' THEN
  IF EXISTS(SELECT 1 FROM public.raw_fifo_settlements st WHERE st.receipt_ledger_id=l.id)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_DEBT_SETTLEMENT_UNKNOWN'); END IF;
  -- Purchase itself is the recorded approved price, not a guessed latest catalog value.
  SELECT * INTO v_price FROM private.raw_approved_price_read_model WHERE source_kind='inventory_ledger' AND source_id=l.id::text
  AND raw_material_id=v_item AND branch_id=p_branch AND parent_id=v_purchase;
  IF NOT FOUND OR v_price.unit_cost IS DISTINCT FROM v_cost OR v_price.priced_at IS DISTINCT FROM l.created_at
  OR v_price.reference_number IS DISTINCT FROM p.invoice_number OR v_price.priced_at>=p_cutoff
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_APPROVED_PURCHASE_PRICE_UNKNOWN'); END IF;
  SELECT * INTO latest FROM private.latest_approved_raw_prices(p_branch,ARRAY[v_item],p_cutoff);
  IF NOT FOUND OR latest.unit_cost IS DISTINCT FROM v_cost OR latest.price_source IS DISTINCT FROM 'purchase'
  OR latest.priced_at IS DISTINCT FROM v_price.priced_at OR latest.reference_number IS DISTINCT FROM v_price.reference_number
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_APPROVED_PRICE_CONFLICT'); END IF;
  v_price_json:=jsonb_build_object('source_kind',v_price.source_kind,'source_id',v_price.source_id,'source_digest',md5(to_jsonb(v_price)::text),
   'parent_purchase_id',v_purchase,'priced_at',v_price.priced_at,'reference_number',v_price.reference_number,'approved_recorded_unit_cost',v_price.unit_cost);
 END IF;
 v_ap:=public.resolve_account_key(p_branch,'ap');
 SELECT * INTO j FROM public.journal_entries WHERE reference_type='purchase' AND reference_id=v_purchase AND branch_id=p_branch;
 IF NOT FOUND OR v_ap IS NULL OR v_inventory_gl IS NULL OR v_ap=v_inventory_gl
 OR (SELECT count(*) FROM public.journal_entries WHERE reference_type='purchase' AND reference_id=v_purchase)<>1
 OR j.created_at<p.created_at OR j.created_at>=p_cutoff OR j.entry_date>p_through
 OR j.entry_date IS DISTINCT FROM (p.created_at AT TIME ZONE 'Africa/Cairo')::date
 OR j.entry_date IS DISTINCT FROM (j.created_at AT TIME ZONE 'Africa/Cairo')::date
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_INVENTORY_JOURNAL_UNKNOWN'); END IF;
 SELECT sum(debit),sum(credit),sum(CASE WHEN account_id=v_inventory_gl THEN debit ELSE 0 END),
 sum(CASE WHEN account_id=v_ap THEN credit ELSE 0 END),md5(jsonb_agg(to_jsonb(z) ORDER BY z.id)::text)
 INTO v_debit,v_credit,v_inventory_debit,v_ap_credit,v_lines FROM public.journal_entry_lines z WHERE journal_entry_id=j.id;
 IF v_debit IS DISTINCT FROM v_total OR v_credit IS DISTINCT FROM v_total
 OR v_inventory_debit IS DISTINCT FROM v_total OR v_ap_credit IS DISTINCT FROM v_total OR v_lines IS NULL
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_INVENTORY_JOURNAL_UNKNOWN'); END IF;
 RETURN jsonb_build_object('success',true,'kind',p_kind,'lot_id',p_lot,'lot_snapshot',v_lot,'lot_digest',md5(v_lot::text),
 'item_id',v_item,'item_snapshot',v_item_json,'item_digest',md5(v_item_json::text),'warehouse_id',v_wh,'warehouse_digest',md5(to_jsonb(wh)::text),
 'unit_id',v_unit,'unit_snapshot',v_unit_json,'unit_digest',md5(v_unit_json::text),'purchase_id',v_purchase,'purchase_digest',md5(to_jsonb(p)::text),
 'purchase_item_id',item.id,'purchase_item_digest',md5(to_jsonb(item)::text),'ledger_id',l.id,'ledger_digest',md5(to_jsonb(l)::text),
 'journal_id',j.id,'journal_digest',md5(to_jsonb(j)::text),'journal_lines_digest',v_lines,'recorded_entry_date',j.entry_date,
 'recorded_unit_cost',v_cost,'recorded_selected_quantity',v_qty,'recorded_selected_value',v_total,'operational_quantity_observed',v_mirror,
 'approved_purchase_price_source',v_price_json,'raw_coordinate_activation_observed',v_activation,
 'physical_count_quantity',NULL,'physical_count_verified',false,'historical_engine_certified',false);
END; $$;
CREATE FUNCTION private.fiscal_materialize_selected_inventory_holding_manifest(p_org uuid,p_capture uuid,p_branch uuid,p_revisions jsonb,p_product_lots uuid[],p_raw_lots uuid[])
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE cap private.fiscal_prospective_capture%ROWTYPE; pin private.fiscal_prospective_old_daily_close_pin%ROWTYPE;
 c public.daily_closes%ROWTYPE; v_scope uuid[]; revisions jsonb; cfg jsonb; cutoff timestamptz; v_id uuid;
 x jsonb; sources jsonb:='[]'::jsonb; existing jsonb; n integer:=0;
BEGIN
 IF NOT private.fiscal_stage_owner(p_org) OR NOT public.user_may_access_branch(p_branch)
 OR NOT COALESCE(public.can_permission('inventory.view') AND public.can_permission('raw_materials.view')
 AND public.can_permission('warehouses.view') AND public.can_permission('inventory.ledger.view') AND public.can_permission('reports.costing')
 AND public.can_permission('purchases.view'),false)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_INVENTORY_OWNER_REQUIRED'); END IF;
 IF p_product_lots IS NULL OR p_raw_lots IS NULL OR cardinality(p_product_lots)+cardinality(p_raw_lots) NOT BETWEEN 1 AND 20
 OR array_position(p_product_lots,NULL::uuid) IS NOT NULL OR array_position(p_raw_lots,NULL::uuid) IS NOT NULL
 OR (SELECT count(DISTINCT v) FROM unnest(p_product_lots) v)<>cardinality(p_product_lots)
 OR (SELECT count(DISTINCT v) FROM unnest(p_raw_lots) v)<>cardinality(p_raw_lots)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_INVENTORY_SCOPE_INVALID'); END IF;
 PERFORM 1 FROM public.organizations WHERE id=p_org AND is_active FOR UPDATE;
 IF NOT FOUND OR NOT private.fiscal_stage_owner(p_org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_INVENTORY_OWNER_REQUIRED'); END IF;
 SELECT * INTO cap FROM private.fiscal_prospective_capture WHERE id=p_capture AND organization_id=p_org AND owner_id=auth.uid();
 SELECT array_agg(id ORDER BY id) INTO v_scope FROM public.branches WHERE organization_id=p_org;
 IF cap.id IS NULL OR v_scope IS NULL OR NOT p_branch=ANY(v_scope)
 OR EXISTS(SELECT 1 FROM public.branches WHERE organization_id=p_org AND is_active IS DISTINCT FROM true)
 OR EXISTS(SELECT 1 FROM unnest(v_scope) b(id) WHERE NOT public.user_may_access_branch(b.id))
 OR (SELECT array_agg(key::uuid ORDER BY key::uuid) FROM jsonb_object_keys(cap.boundaries) t(key)) IS DISTINCT FROM v_scope
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_INVENTORY_SCOPE_UNKNOWN'); END IF;
 revisions:=private.fiscal_scope_revisions(p_org,v_scope);
 IF revisions IS NULL OR revisions IS DISTINCT FROM p_revisions
 OR EXISTS(SELECT 1 FROM private.fiscal_period_registry WHERE organization_id=p_org AND sealed_through IS NOT NULL)
 OR EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=p_org)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_INVENTORY_STALE'); END IF;
 cutoff:=(cap.boundaries->p_branch::text->>'cutoff_at')::timestamptz;
 SELECT jsonb_build_object('mode',bs.business_day_mode,'start',bs.business_day_start,'end',bs.business_day_end) INTO cfg
 FROM public.branch_settings bs WHERE bs.branch_id=p_branch FOR SHARE;
 IF cfg IS DISTINCT FROM cap.boundaries->p_branch::text->'config' OR private.business_day_fixed_cutoff(p_branch,cap.through_date) IS DISTINCT FROM cutoff
 OR cutoff<=cap.captured_at OR statement_timestamp()<cutoff OR (revisions->>p_branch::text)::bigint<=(cap.branch_revisions->>p_branch::text)::bigint
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_INVENTORY_FINAL_CUTOFF_REQUIRED'); END IF;
 SELECT * INTO pin FROM private.fiscal_prospective_old_daily_close_pin WHERE capture_id=p_capture AND branch_id=p_branch AND business_date=cap.through_date;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_INVENTORY_FINAL_PIN_REQUIRED'); END IF;
 SELECT * INTO c FROM public.daily_closes WHERE id=pin.daily_close_id AND branch_id=p_branch AND business_date=cap.through_date AND status='closed' FOR SHARE;
 IF NOT FOUND OR pin.source_digest IS DISTINCT FROM md5(to_jsonb(c)::text) OR pin.report_snapshot IS DISTINCT FROM c.report_snapshot
 OR (c.report_snapshot->>'window_end')::timestamptz IS DISTINCT FROM cutoff
 OR NOT EXISTS(SELECT 1 FROM private.fiscal_manual_day_close_source src WHERE src.daily_close_id=c.id AND src.branch_id=p_branch
  AND src.effective_date=cap.through_date AND src.snapshot_digest=md5(c.report_snapshot::text) AND src.window_end=cutoff)
 OR NOT EXISTS(SELECT 1 FROM public.business_day_state WHERE branch_id=p_branch AND business_date=cap.through_date+1 AND started_at=cutoff)
 OR EXISTS(SELECT 1 FROM public.shifts WHERE branch_id=p_branch AND status='open')
 OR EXISTS(SELECT 1 FROM public.orders WHERE branch_id=p_branch AND status IN('open','held'))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_INVENTORY_FINAL_PIN_CONFLICT'); END IF;
 FOREACH v_id IN ARRAY p_product_lots LOOP
  x:=private.fiscal_selected_inventory_purchase_lot_source(p_branch,'product',v_id,cutoff,cap.through_date);
  IF x->>'success' IS DISTINCT FROM 'true' THEN RETURN x||jsonb_build_object('lot_id',v_id,'ready',false); END IF;
  sources:=sources||jsonb_build_array(x||jsonb_build_object('cutoff_pin_id',pin.daily_close_id,'cutoff_pin_digest',pin.source_digest,'cutoff_at',cutoff));
 END LOOP;
 FOREACH v_id IN ARRAY p_raw_lots LOOP
  x:=private.fiscal_selected_inventory_purchase_lot_source(p_branch,'raw',v_id,cutoff,cap.through_date);
  IF x->>'success' IS DISTINCT FROM 'true' THEN RETURN x||jsonb_build_object('lot_id',v_id,'ready',false); END IF;
  sources:=sources||jsonb_build_array(x||jsonb_build_object('cutoff_pin_id',pin.daily_close_id,'cutoff_pin_digest',pin.source_digest,'cutoff_at',cutoff));
 END LOOP;
 FOR x IN SELECT value FROM jsonb_array_elements(sources) LOOP
  SELECT source_manifest INTO existing FROM private.fiscal_selected_inventory_holding_manifest WHERE capture_id=p_capture AND branch_id=p_branch AND kind=x->>'kind' AND lot_id=(x->>'lot_id')::uuid;
  IF FOUND AND existing IS DISTINCT FROM x THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_INVENTORY_MANIFEST_CONFLICT'); END IF;
 END LOOP;
 IF NOT private.fiscal_stage_owner(p_org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_INVENTORY_OWNER_REQUIRED'); END IF;
 FOR x IN SELECT value FROM jsonb_array_elements(sources) LOOP
  INSERT INTO private.fiscal_selected_inventory_holding_manifest(capture_id,branch_id,kind,lot_id,source_manifest)
  VALUES(p_capture,p_branch,x->>'kind',(x->>'lot_id')::uuid,x) ON CONFLICT(capture_id,branch_id,kind,lot_id) DO NOTHING;
  IF FOUND THEN n:=n+1; END IF;
 END LOOP;
 RETURN jsonb_build_object('success',true,'ready',false,'historically_certified',false,'selected_only',true,
 'new_sources',n,'sources',sources,'physical_count_verified',false,'whole_holdings_assessed',false,
 'opening_assessments_created',false,'receipt_created',false,'operational_holdings_changed',false);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_selected_inventory_purchase_lot_source(uuid,text,uuid,timestamptz,date),
 private.fiscal_materialize_selected_inventory_holding_manifest(uuid,uuid,uuid,jsonb,uuid[],uuid[]) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
