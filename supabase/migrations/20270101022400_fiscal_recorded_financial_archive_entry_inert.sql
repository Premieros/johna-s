-- Bind remaining canonical financial report entry paths to a receipt.
-- Recorded archive rows and selected holdings are not full balances.
BEGIN;
CREATE FUNCTION public.fiscal_legacy_report_scope_guard(p_branch_id uuid,p_kind text)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
BEGIN
 IF auth.uid() IS NULL THEN RETURN true; END IF;
 -- NULL branch is the existing all-authorized-branches filter: never mix a
 -- receipt-bearing branch with legacy branches. No foreign receipt disclosed.
 IF EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt r JOIN public.branches b ON b.organization_id=r.organization_id
 WHERE (p_branch_id IS NULL OR b.id=p_branch_id) AND public.user_may_access_branch(b.id)) THEN
  IF p_kind='operational' THEN RAISE EXCEPTION 'FISCAL_PERIOD_OPERATIONAL_REPORT_REQUIRED'; END IF;
  RAISE EXCEPTION 'FISCAL_PERIOD_FINANCIAL_ARCHIVE_REQUIRED';
 END IF;
 RETURN true;
END; $$;
REVOKE ALL ON FUNCTION public.fiscal_legacy_report_scope_guard(uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.fiscal_legacy_report_scope_guard(uuid,text) TO authenticated,service_role;
DO $guard$
DECLARE sig text; d text; body text; clean text; lang text; mark text:='RAISE EXCEPTION ''BRANCH_ACCESS_DENIED'';'; at_pos integer; tail text;
BEGIN
 FOREACH sig IN ARRAY ARRAY['public.get_trial_balance(uuid,date)','public.get_trial_balance_summary(uuid,date)',
 'public.get_income_statement(uuid,date,date)','public.get_balance_sheet(uuid,date)','public.get_party_statement(uuid,text,uuid,date,date)'] LOOP
  SELECT pg_get_functiondef(p.oid),p.prosrc,l.lanname INTO d,body,lang FROM pg_proc p JOIN pg_language l ON l.oid=p.prolang WHERE p.oid=sig::regprocedure;
  IF lang<>'sql' OR d IS NULL OR cardinality(string_to_array(d,body))<>2 OR position('p_branch_id' IN body)=0
  THEN RAISE EXCEPTION 'FISCAL_FINANCIAL_SQL_SOURCE_DRIFT: %',sig; END IF;
  clean:=regexp_replace(btrim(body,E' \n\r\t'),';$','');
  EXECUTE replace(d,body,chr(10)||'SELECT CASE WHEN public.fiscal_legacy_report_scope_guard(p_branch_id,''financial'') THEN ('||chr(10)||clean||chr(10)||') ELSE NULL::jsonb END;'||chr(10));
 END LOOP;
 FOREACH sig IN ARRAY ARRAY['public.get_general_ledger(uuid,uuid,date,date)','public.get_inventory_item_statement(uuid,text,uuid,uuid,date,date)',
 'public.get_treasury_account_statement(uuid,uuid,date,date)','public.get_cash_flow(uuid,date,date)'] LOOP
  d:=pg_get_functiondef(sig::regprocedure);
  IF cardinality(string_to_array(d,mark))<>2 OR position('user_may_access_branch' IN d)=0
  OR position('user_may_access_branch' IN d)>position(mark IN d)
  THEN RAISE EXCEPTION 'FISCAL_FINANCIAL_PLPGSQL_SOURCE_DRIFT: %',sig; END IF;
  at_pos:=position(mark IN d)+length(mark)-1;tail:=substr(d,at_pos+1);
  IF position('END IF;' IN tail)=0 OR btrim(substr(tail,1,position('END IF;' IN tail)-1),E' \n\r\t')<>'' THEN RAISE EXCEPTION 'FISCAL_REPORT_AUTH_SOURCE_DRIFT'; END IF;
  at_pos:=at_pos+position('END IF;' IN tail)+length('END IF;')-1;
  EXECUTE substr(d,1,at_pos)||chr(10)||'  PERFORM public.fiscal_legacy_report_scope_guard(p_branch_id,''financial'');'||substr(d,at_pos+1);
 END LOOP;
 -- Explicit settlement and sales-reconciliation RPC paths, in addition to
 -- the shared operational page/dataset/metrics source.
 FOREACH sig IN ARRAY ARRAY['public.get_sales_by_payment_report(uuid,timestamptz,timestamptz,text,text,uuid,uuid,text)',
 'public.get_financial_reconciliation_report(uuid,timestamptz,timestamptz)'] LOOP
  d:=pg_get_functiondef(sig::regprocedure);
  mark:='RETURN jsonb_build_object(''success'',false,''error'',''PERMISSION_DENIED''';
  IF cardinality(string_to_array(d,mark))<>2 OR position('user_may_access_branch' IN d)=0 OR position('user_may_access_branch' IN d)>position(mark IN d)
  THEN RAISE EXCEPTION 'FISCAL_SETTLEMENT_REPORT_SOURCE_DRIFT: %',sig; END IF;
  at_pos:=position(mark IN d)+length(mark)-1;tail:=substr(d,at_pos+1);
  IF position('END IF;' IN tail)=0 THEN RAISE EXCEPTION 'FISCAL_SETTLEMENT_REPORT_AUTH_SOURCE_DRIFT'; END IF;
  at_pos:=at_pos+position('END IF;' IN tail)+length('END IF;')-1;
  EXECUTE substr(d,1,at_pos)||chr(10)||'  PERFORM public.fiscal_legacy_report_scope_guard(p_branch_id,''operational'');'||substr(d,at_pos+1);
 END LOOP;
 sig:='public.get_sales_component_reconciliation_report(uuid,date,date)';
 d:=pg_get_functiondef(sig::regprocedure);mark:='RAISE EXCEPTION ''BRANCH_ACCESS_DENIED'';';
 IF cardinality(string_to_array(d,mark))<>2 OR position('user_may_access_branch' IN d)=0 THEN RAISE EXCEPTION 'FISCAL_COMPONENT_REPORT_SOURCE_DRIFT'; END IF;
 at_pos:=position(mark IN d)+length(mark)-1;tail:=substr(d,at_pos+1);
 IF position('END IF;' IN tail)=0 OR btrim(substr(tail,1,position('END IF;' IN tail)-1),E' \n\r\t')<>'' THEN RAISE EXCEPTION 'FISCAL_COMPONENT_REPORT_AUTH_SOURCE_DRIFT'; END IF;
 at_pos:=at_pos+position('END IF;' IN tail)+length('END IF;')-1;
 EXECUTE substr(d,1,at_pos)||chr(10)||'  PERFORM public.fiscal_legacy_report_scope_guard(p_branch_id,''operational'');'||substr(d,at_pos+1);
 sig:='public._operational_report_source_result(text,uuid,date,date,jsonb,integer,integer,timestamptz,timestamptz)';
 d:=pg_get_functiondef(sig::regprocedure);mark:='IF p_report_type = ''sales'' THEN';
 IF cardinality(string_to_array(d,mark))<>2 OR position('REPORT_FILTERS_INVALID' IN d)=0 OR position('REPORT_FILTERS_INVALID' IN d)>position(mark IN d)
 THEN RAISE EXCEPTION 'FISCAL_OPERATIONAL_REPORT_SOURCE_DRIFT'; END IF;
 EXECUTE replace(d,mark,'PERFORM public.fiscal_legacy_report_scope_guard(p_branch_id,''operational'');'||chr(10)||'  '||mark);
END $guard$;

CREATE FUNCTION public.get_fiscal_recorded_financial_archive(p_branch_id uuid,p_from date,p_to date,p_mode text,p_account_id uuid,p_item_type text,p_item_id uuid,p_warehouse_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE; cov private.fiscal_whole_scope_coverage%ROWTYPE; gl jsonb; pin jsonb; rows jsonb;
 n bigint; cand bigint; unmatched bigint; selected integer:=0; verified integer:=0; old_qty numeric; old_value numeric;
 new_qty numeric; new_value numeric; v jsonb; proof jsonb; m record; v_kind text; unit_id text; mixed_units boolean:=false; side text;
BEGIN
 IF auth.uid() IS NULL OR NOT public.user_may_access_branch(p_branch_id) OR NOT public.can_permission('reports.financial')
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REPORT_ACCESS_REQUIRED'); END IF;
 SELECT * INTO r FROM private.fiscal_report_receipt_for_branch(p_branch_id);
 IF r.id IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_RECEIPT_REQUIRED'); END IF;
 IF NOT public.can_review_fiscal_period(p_branch_id) OR NOT private.fiscal_report_receipt_scope_valid(p_branch_id,r.id)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REPORT_OWNER_REQUIRED'); END IF;
 IF p_from IS NULL OR p_to IS NULL OR p_from>p_to OR p_to-p_from>30 OR p_mode IS NULL OR p_mode NOT IN('ledger','inventory')
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REPORT_RANGE_UNSUPPORTED'); END IF;
 IF p_from<=r.through_date AND p_to>r.through_date THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PERIOD_CROSS_CUTOFF'); END IF;
 side:=CASE WHEN p_to<=r.through_date THEN 'old' ELSE 'new' END;
 pin:=private.fiscal_old_daily_report_guard(p_branch_id,r.through_date,NULL);
 IF pin->>'success' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ORIGINAL_BOUNDARY_CHANGED'); END IF;
 IF r.coverage_id IS NOT NULL THEN
  SELECT * INTO cov FROM private.fiscal_whole_scope_coverage WHERE id=r.coverage_id AND coverage_digest=r.coverage_digest
   AND capture_id=r.capture_id AND organization_id=r.organization_id AND owner_id=r.owner_id AND through_date=r.through_date
   AND revisions=r.final_revisions AND created_at<=r.confirmed_at;
  IF cov.id IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ARCHIVE_COVERAGE_CHANGED'); END IF;
 END IF;
 IF p_mode='ledger' THEN
  gl:=cov.recorded_gl_archive->p_branch_id::text;
  IF side='new' OR cov.id IS NULL OR gl->>'available' IS DISTINCT FROM 'true' THEN
   RETURN jsonb_build_object('success',true,'branch_id',p_branch_id,'period_side',side,'mode',p_mode,'period_start',p_from,'period_end',p_to,
   'archive_available',false,'complete',false,'source_status',CASE WHEN side='new' THEN 'FISCAL_GL_NEW_SOURCE_NOT_BOUND' WHEN cov.id IS NULL THEN 'FISCAL_GL_COVERAGE_REQUIRED' ELSE COALESCE(gl->>'blocker','FISCAL_GL_ARCHIVE_UNKNOWN') END,'opening',NULL,'ending',NULL,'rows',NULL);
  END IF;
  IF gl->>'cutoff_pin_id' IS DISTINCT FROM r.final_boundaries->p_branch_id::text->>'daily_close_id'
   OR gl->>'cutoff_pin_digest' IS DISTINCT FROM r.final_boundaries->p_branch_id::text->>'digest'
   OR gl->>'posting_dates_only' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_GL_ARCHIVE_CHANGED'); END IF;
  IF p_account_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(cov.coordinate_manifest) x
    WHERE x->>'kind'='gl_account' AND x->>'branch_id'=p_branch_id::text AND x->>'id'=p_account_id::text)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ARCHIVE_ACCOUNT_UNBOUND'); END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('entry_date',x->>'entry_date','entry_number',x->>'entry_number','account_code',x->>'account_code',
   'account_name',x->>'account_name','debit',x->'debit','credit',x->'credit') ORDER BY ord),'[]'),count(*)
  INTO rows,n FROM jsonb_array_elements(gl->'rows') WITH ORDINALITY t(x,ord)
  WHERE (x->>'entry_date')::date BETWEEN p_from AND p_to AND (p_account_id IS NULL OR x->>'account_id'=p_account_id::text);
  IF n>5000 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ARCHIVE_REPORT_LIMIT'); END IF;
  RETURN jsonb_build_object('success',true,'branch_id',p_branch_id,'period_side',side,'mode',p_mode,'period_start',p_from,'period_end',p_to,
   'archive_available',true,'posting_dates_only',true,'complete',false,'date_conflicts',gl->'date_conflicts','recorded_count',n,
   'opening',NULL,'ending',NULL,'rows',rows);
 END IF;
 IF NOT public.can_permission('inventory.ledger.view') OR NOT public.can_permission('inventory.view') OR NOT public.can_permission('warehouses.view')
 OR p_item_type IS NULL OR p_item_type NOT IN('product','raw_material') OR (p_item_type='raw_material' AND NOT public.can_permission('raw_materials.view')) OR p_item_id IS NULL OR p_from<>p_to
 OR p_to NOT IN(r.through_date,r.through_date+1) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_INVENTORY_SCOPE_UNSUPPORTED'); END IF;
 v_kind:=CASE p_item_type WHEN 'product' THEN 'product' ELSE 'raw' END;
 IF cov.id IS NOT NULL THEN
  IF NOT EXISTS(SELECT 1 FROM jsonb_array_elements(cov.coordinate_manifest) x WHERE x->>'branch_id'=p_branch_id::text AND x->>'id'=p_item_id::text AND x->>'kind'=p_item_type)
   OR (p_warehouse_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(cov.coordinate_manifest) x
       WHERE x->>'kind'='warehouse' AND x->>'branch_id'=p_branch_id::text AND x->>'id'=p_warehouse_id::text))
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_INVENTORY_COORDINATE_UNBOUND'); END IF;
  SELECT count(*),count(*) FILTER(WHERE NOT EXISTS(SELECT 1 FROM private.fiscal_selected_inventory_holding_manifest z
   WHERE z.capture_id=r.capture_id AND z.branch_id=p_branch_id AND z.kind=v_kind AND z.lot_id::text=x->>'id'))
  INTO cand,unmatched FROM jsonb_array_elements(cov.inventory_source_manifest) x
  WHERE x->>'branch_id'=p_branch_id::text AND x->>'kind'=v_kind||'_lot' AND x->>'item_id'=p_item_id::text
   AND (p_warehouse_id IS NULL OR x->>'warehouse_id'=p_warehouse_id::text);
 END IF;
 FOR m IN SELECT z.* FROM private.fiscal_selected_inventory_holding_manifest z WHERE z.capture_id=r.capture_id AND z.branch_id=p_branch_id
  AND z.kind=v_kind AND z.source_manifest->>'item_id'=p_item_id::text
  AND (p_warehouse_id IS NULL OR z.source_manifest->>'warehouse_id'=p_warehouse_id::text) ORDER BY z.lot_id LOOP
  selected:=selected+1;v:=m.source_manifest;
  IF m.created_at>r.confirmed_at OR v->>'success' IS DISTINCT FROM 'true' OR v->>'lot_id' IS DISTINCT FROM m.lot_id::text
   OR v->>'cutoff_pin_id' IS DISTINCT FROM r.final_boundaries->p_branch_id::text->>'daily_close_id'
   OR v->>'cutoff_pin_digest' IS DISTINCT FROM r.final_boundaries->p_branch_id::text->>'digest'
   OR jsonb_typeof(v->'recorded_selected_quantity') IS DISTINCT FROM 'number' OR jsonb_typeof(v->'recorded_selected_value') IS DISTINCT FROM 'number'
   OR NULLIF(v->>'unit_id','') IS NULL THEN CONTINUE; END IF;
  IF cov.id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(cov.inventory_source_manifest) x
   WHERE x->>'branch_id'=p_branch_id::text AND x->>'kind'=v_kind||'_lot' AND x->>'id'=m.lot_id::text AND x->>'digest'=v->>'lot_digest') THEN CONTINUE; END IF;
  IF unit_id IS NULL THEN unit_id:=v->>'unit_id';ELSIF unit_id IS DISTINCT FROM v->>'unit_id' THEN mixed_units:=true; END IF;
  verified:=verified+1;old_qty:=COALESCE(old_qty,0)+(v->>'recorded_selected_quantity')::numeric;
  old_value:=COALESCE(old_value,0)+(v->>'recorded_selected_value')::numeric;
 END LOOP;
 IF mixed_units THEN old_qty:=NULL; END IF;
 IF side='new' AND v_kind='product' AND p_warehouse_id IS NOT NULL AND selected=1 AND verified=1 THEN
  proof:=private.fiscal_prospective_product_count_projection(r.organization_id,p_branch_id,p_warehouse_id,p_item_id);
  IF proof->>'success'='true' AND proof->>'period_end'=p_to::text AND (proof->>'new_opening_quantity')::numeric=old_qty
   AND (proof->>'new_opening_value')::numeric=old_value THEN
   new_qty:=(proof->>'new_ending_quantity')::numeric;new_value:=(proof->>'new_ending_value')::numeric;
  END IF;
 END IF;
 RETURN jsonb_build_object('success',true,'branch_id',p_branch_id,'period_side',side,'mode',p_mode,'period_start',p_from,'period_end',p_to,
  'archive_available',cov.id IS NOT NULL,'complete',false,'physical_count_verified',false,'candidate_lots',cand,'candidate_lots_without_selected_proof',unmatched,
  'selected_lots',selected,'known_selected_lots',verified,'known_old_quantity',old_qty,'known_old_value',old_value,
  'known_new_quantity',new_qty,'known_new_value',new_value,'full_quantity',NULL,'full_value',NULL);
END; $$;
REVOKE ALL ON FUNCTION public.get_fiscal_recorded_financial_archive(uuid,date,date,text,uuid,text,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_fiscal_recorded_financial_archive(uuid,date,date,text,uuid,text,uuid,uuid) TO authenticated;
COMMIT;
