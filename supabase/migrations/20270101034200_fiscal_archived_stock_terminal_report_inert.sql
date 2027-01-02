-- Exact archived selected warehouse/item opening and terminal quantities.
-- Late observation is not a new live valuation or a physical count.
BEGIN;
CREATE FUNCTION private.fiscal_late_stock_terminal_coordinate(p_branch uuid,p_projection uuid,p_kind text,p_item uuid,p_warehouse uuid,p_terminal date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE pr private.fiscal_late_stock_carry_projection%ROWTYPE;o private.fiscal_late_existing_event_observation%ROWTYPE;a private.fiscal_late_observed_archive%ROWTYPE;k private.fiscal_late_stock_carry_pin%ROWTYPE;w jsonb;v jsonb;qty numeric;value numeric;new_qty numeric;recorded_current numeric;movement_value numeric;recorded_currency text;
BEGIN
 IF p_kind NOT IN('raw','product') OR p_item IS NULL OR p_warehouse IS NULL OR NOT private.fiscal_late_coordinate_permissions() THEN RETURN jsonb_build_object('success',false,'error','FISCAL_STOCK_ACCESS_REQUIRED'); END IF;
 SELECT * INTO pr FROM private.fiscal_late_stock_carry_projection WHERE id=p_projection AND owner_id=auth.uid();
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_STOCK_ACCESS_REQUIRED'); END IF;
 SELECT * INTO o FROM private.fiscal_late_existing_event_observation WHERE id=pr.observation_id AND owner_id=auth.uid() AND organization_id=pr.organization_id AND manifest_digest=pr.observation_digest;
 a:=private.fiscal_late_archive_for_owner(p_branch,o.archive_id,o.archive_digest);
 IF o.id IS NULL OR a.id IS NULL OR a.through_date IS DISTINCT FROM p_terminal OR NOT private.fiscal_stage_owner(pr.organization_id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_STOCK_ACCESS_REQUIRED'); END IF;
 SELECT x INTO w FROM jsonb_array_elements(o.window_manifest)x WHERE x->>'branch'=p_branch::text;
 IF w IS NULL OR w->>'terminal_valid' IS DISTINCT FROM 'true' OR NOT COALESCE(pg_input_is_valid(w->>'cutoff','timestamp with time zone'),false) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_STOCK_TERMINAL_UNVERIFIED'); END IF;
 SELECT * INTO k FROM private.fiscal_late_stock_carry_pin WHERE projection_id=pr.id AND branch_id=p_branch AND kind=p_kind AND item_id=p_item AND warehouse_id=p_warehouse;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_STOCK_COORDINATE_UNKNOWN'); END IF;
 v:=k.payload;
 IF md5(v::text) IS DISTINCT FROM k.pin_digest OR v->>'coordinate_key' IS DISTINCT FROM k.coordinate_key OR v->>'branch_id' IS DISTINCT FROM p_branch::text OR v->>'kind' IS DISTINCT FROM p_kind OR v->>'item_id' IS DISTINCT FROM p_item::text OR v->>'warehouse_id' IS DISTINCT FROM p_warehouse::text OR v->>'quantity_status' IS DISTINCT FROM k.quantity_status OR v->>'value_status' IS DISTINCT FROM k.value_status OR NOT COALESCE(pg_input_is_valid(v->'source_manifest'->>'terminal_cutoff','timestamp with time zone'),false) OR (v->'source_manifest'->>'terminal_cutoff')::timestamptz IS DISTINCT FROM (w->>'cutoff')::timestamptz THEN RETURN jsonb_build_object('success',false,'error','FISCAL_STOCK_ARCHIVE_SOURCE_CHANGED'); END IF;
 IF k.quantity_status='recorded_quantity_reconciled' AND jsonb_typeof(v->'recorded_old_quantity_candidate')='number' AND jsonb_typeof(v->'verified_new_quantity_movement')='number' AND jsonb_typeof(v->'recorded_current_lot_quantity')='number' THEN
  qty:=(v->>'recorded_old_quantity_candidate')::numeric;new_qty:=(v->>'verified_new_quantity_movement')::numeric;recorded_current:=(v->>'recorded_current_lot_quantity')::numeric;
  IF qty+new_qty IS DISTINCT FROM recorded_current THEN RETURN jsonb_build_object('success',false,'error','FISCAL_STOCK_ARCHIVE_SOURCE_CHANGED'); END IF;
  IF k.value_status='recorded_approved_price_candidate' AND jsonb_typeof(v->'recorded_old_value_candidate')='number' AND jsonb_typeof(v->'source_manifest'->'approved_price_source'->'unit_cost')='number' AND round(qty*(v->'source_manifest'->'approved_price_source'->>'unit_cost')::numeric,2)=(v->>'recorded_old_value_candidate')::numeric THEN value:=(v->>'recorded_old_value_candidate')::numeric; END IF;
  IF jsonb_typeof(v->'verified_new_recorded_value_movement')='number' THEN movement_value:=(v->>'verified_new_recorded_value_movement')::numeric; END IF;
 END IF;
 SELECT x.original_row->'report_snapshot'->>'currency' INTO recorded_currency FROM private.fiscal_late_observed_close x WHERE x.archive_id=a.id AND x.branch_id=p_branch AND x.business_date=p_terminal AND x.source_status='recorded_consistent' AND md5(x.original_row::text)=x.source_digest;
 IF recorded_currency IS NULL OR recorded_currency !~ '^[A-Z]{3}$' THEN recorded_currency:=NULL; END IF;
 RETURN jsonb_build_object('success',true,'branch_id',p_branch,'item_kind',p_kind,'item_id',p_item,'warehouse_id',p_warehouse,'terminal_date',p_terminal,'opening_date',p_terminal+1,'observed_at',o.observed_at,'terminal_quantity',qty,'terminal_recorded_value',value,'recorded_currency',recorded_currency,'new_movement_quantity_as_observed',new_qty,'new_recorded_movement_value_as_observed',movement_value,'quantity_as_observed',recorded_current,'physical_count_verified',false,'current_balance',false,'complete',false,'receipt_bound',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_stock_terminal_coordinate(uuid,uuid,text,uuid,uuid,date) FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION private.fiscal_late_stock_terminal_receipt(p_branch uuid,p_receipt uuid,p_kind text,p_item uuid,p_warehouse uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE;pr private.fiscal_late_stock_carry_projection%ROWTYPE;o private.fiscal_late_existing_event_observation%ROWTYPE;result jsonb;w jsonb;
BEGIN
 SELECT * INTO r FROM private.fiscal_prospective_receipt WHERE id=p_receipt;
 IF r.id IS NULL OR r.owner_id IS DISTINCT FROM auth.uid() OR NOT private.fiscal_stage_owner(r.organization_id) OR NOT private.fiscal_receipt_history_scope_valid(p_branch,r.id) OR r.late_stock_carry_projection_id IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_STOCK_RECEIPT_REQUIRED');END IF;
 SELECT * INTO pr FROM private.fiscal_late_stock_carry_projection WHERE id=r.late_stock_carry_projection_id AND organization_id=r.organization_id AND owner_id=r.owner_id AND observation_id=r.late_existing_event_observation_id AND core_projection_id=r.late_existing_core_projection_id AND observed_at<=r.confirmed_at;
 SELECT * INTO o FROM private.fiscal_late_existing_event_observation WHERE id=pr.observation_id AND archive_id=r.late_archive_id AND archive_digest=r.late_archive_digest AND manifest_digest=pr.observation_digest AND observed_at<=pr.observed_at;
 IF pr.id IS NULL OR o.id IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_STOCK_RECEIPT_SOURCE_CHANGED'); END IF;
 SELECT x INTO w FROM jsonb_array_elements(o.window_manifest)x WHERE x->>'branch'=p_branch::text;
 IF w IS NULL OR NOT COALESCE(pg_input_is_valid(w->>'cutoff','timestamp with time zone'),false) OR NOT COALESCE(pg_input_is_valid(r.final_boundaries->p_branch::text->>'window_end','timestamp with time zone'),false) OR (w->>'cutoff')::timestamptz IS DISTINCT FROM (r.final_boundaries->p_branch::text->>'window_end')::timestamptz THEN RETURN jsonb_build_object('success',false,'error','FISCAL_STOCK_RECEIPT_SOURCE_CHANGED');END IF;
 result:=private.fiscal_late_stock_terminal_coordinate(p_branch,pr.id,p_kind,p_item,p_warehouse,r.through_date);
 IF result->>'success' IS DISTINCT FROM 'true' THEN RETURN result;END IF;
 RETURN result||jsonb_build_object('receipt_bound',true);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_stock_terminal_receipt(uuid,uuid,text,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
DO $patch$
DECLARE f regprocedure:='public.get_fiscal_recorded_financial_archive(uuid,date,date,text,uuid,text,uuid,uuid)'::regprocedure;d text;updated text;marker text:='''full_quantity'',NULL,''full_value'',NULL);';replacement text:=$m$'recorded_terminal_stock',CASE WHEN r.late_stock_carry_projection_id IS NOT NULL AND p_warehouse_id IS NOT NULL THEN private.fiscal_late_stock_terminal_receipt(p_branch_id,r.id,v_kind,p_item_id,p_warehouse_id) ELSE NULL END,'full_quantity',NULL,'full_value',NULL);$m$;
BEGIN
 SELECT pg_get_functiondef(f) INTO d;
 IF md5(d)<>'55b5f2b651d580d66141c138771b1cb7' OR (length(d)-length(replace(d,marker,'')))/length(marker)<>1 THEN RAISE EXCEPTION 'FISCAL_STOCK_ARCHIVE_REPORT_DRIFT';END IF;
 updated:=replace(d,marker,replacement);EXECUTE updated;
 IF replace(pg_get_functiondef(f),replacement,marker) IS DISTINCT FROM d THEN RAISE EXCEPTION 'FISCAL_STOCK_ARCHIVE_REPORT_DRIFT';END IF;
END $patch$;
COMMIT;
