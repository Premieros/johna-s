-- Prove exclusive original sale inventory-unit movements from signed recorded
-- rows and exact original COGS. The original canonical journal may credit RM or FG; never infer physical raw or current recipe. No opening lot
-- is inferred. Refund unit movements and unit holdings remain distinct.
BEGIN;
CREATE FUNCTION private.fiscal_late_sale_unit_group(b private.fiscal_owner_program_balance_bundle,e private.fiscal_late_existing_event,p_sale_source_digest text)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE o private.fiscal_late_existing_event_observation%ROWTYPE;s public.sales%ROWTYPE;l public.inventory_unit_entries%ROWTYPE;parent private.fiscal_late_existing_event%ROWTYPE;j jsonb;original_drawer private.fiscal_late_cash_reconciliation_pin%ROWTYPE;invoice_money jsonb;refund_total jsonb;expected_sale_source text;unit_digest text;cost_effect numeric;cogs uuid;fg uuid;rm uuid;credit_kind text;n int;bad boolean;
BEGIN
 IF b.owner_id IS DISTINCT FROM auth.uid() OR NOT private.fiscal_stage_owner(b.organization_id) OR e.observation_id IS DISTINCT FROM b.observation_id OR e.source_kind<>'inventory_unit_entry' OR e.source_role<>'movement' OR e.recognition_status<>'recognized_new' OR e.effective_date IS NULL OR p_sale_source_digest IS NULL OR p_sale_source_digest !~ '^[0-9a-f]{32}$' THEN RETURN NULL;END IF;
 SELECT * INTO l FROM public.inventory_unit_entries WHERE id::text=e.source_id AND branch_id=e.branch_id;
 IF NOT FOUND OR l.reference_type IS DISTINCT FROM 'sale' OR l.entry_type IS DISTINCT FROM 'sale' OR l.reference_id IS NULL OR l.created_at IS DISTINCT FROM e.event_at OR md5(to_jsonb(l)::text) IS DISTINCT FROM e.source_digest THEN RETURN NULL;END IF;
 SELECT * INTO s FROM public.sales WHERE id=l.reference_id AND branch_id=l.branch_id;
 IF NOT FOUND OR s.warehouse_id IS NULL OR s.cashier_id IS NULL OR s.created_at IS NULL OR s.invoice_number IS NULL OR s.status NOT IN('completed','returned') OR COALESCE(s.is_archived,false) THEN RETURN NULL;END IF;
 SELECT * INTO parent FROM private.fiscal_late_existing_event WHERE observation_id=b.observation_id AND source_kind='sale' AND source_role='document' AND source_id=s.id::text AND branch_id=s.branch_id;
 IF NOT FOUND OR parent.recognition_status<>'recognized_lifecycle' OR parent.effective_date IS DISTINCT FROM e.effective_date OR parent.event_at IS DISTINCT FROM s.created_at OR parent.source_digest IS DISTINCT FROM md5(jsonb_build_array(to_jsonb(s),(SELECT coalesce(jsonb_agg(to_jsonb(i) ORDER BY i.id),'[]'::jsonb) FROM public.sale_items i WHERE i.sale_id=s.id))::text) THEN RETURN NULL;END IF;
 IF (SELECT count(*) FROM private.fiscal_late_cash_reconciliation_pin p WHERE p.reconciliation_id=b.cash_id AND p.family='drawer' AND p.status='verified' AND p.payload->>'operation_type'='sale' AND p.payload->>'reference_id'=s.id::text AND p.payload->>'branch_id'=s.branch_id::text AND p.payload->>'work_date'=e.effective_date::text)<>1 THEN RETURN NULL;END IF;
 SELECT * INTO original_drawer FROM private.fiscal_late_cash_reconciliation_pin p WHERE p.reconciliation_id=b.cash_id AND p.family='drawer' AND p.status='verified' AND p.payload->>'operation_type'='sale' AND p.payload->>'reference_id'=s.id::text AND p.payload->>'branch_id'=s.branch_id::text AND p.payload->>'work_date'=e.effective_date::text;
 IF COALESCE(s.tax_amount,0)>0 OR COALESCE(s.discount_amount,0)>0 THEN invoice_money:=private.fiscal_late_sale_money_effect(b,parent);IF invoice_money IS NULL THEN RETURN NULL;END IF;END IF;
 IF COALESCE(s.refunded_amount,0)>0 OR EXISTS(SELECT 1 FROM public.shift_operations so WHERE so.reference_type='refund' AND so.reference_id=s.id AND so.operation_type='refund') THEN refund_total:=private.fiscal_late_cumulative_refund_effect(b,parent,original_drawer.pin_digest);IF refund_total IS NULL THEN RETURN NULL;END IF;END IF;
 expected_sale_source:=CASE WHEN invoice_money IS NOT NULL OR refund_total IS NOT NULL THEN md5(jsonb_build_array(original_drawer.pin_digest,invoice_money,refund_total)::text) ELSE original_drawer.pin_digest END;
 IF expected_sale_source IS DISTINCT FROM p_sale_source_digest THEN RETURN NULL;END IF;
 IF EXISTS(SELECT 1 FROM public.inventory_ledger x WHERE x.branch_id=s.branch_id AND x.reference_id=s.id AND x.reference_type='sale' AND x.entry_type='sale') THEN RETURN NULL;END IF;
 SELECT count(*)::int,round(-sum(x.quantity*x.unit_cost),2),md5(jsonb_agg(jsonb_build_array(x.id,ev.source_digest,x.unit_id,x.warehouse_id,x.quantity,x.unit_cost) ORDER BY x.id)::text),bool_or(x.quantity>=0 OR x.unit_cost<=0 OR x.branch_id IS DISTINCT FROM s.branch_id OR x.warehouse_id IS DISTINCT FROM s.warehouse_id OR x.created_at IS DISTINCT FROM s.created_at OR x.created_by IS DISTINCT FROM s.cashier_id OR x.reference_number IS DISTINCT FROM s.invoice_number OR NOT EXISTS(SELECT 1 FROM public.inventory_units u WHERE u.id=x.unit_id AND u.branch_id=s.branch_id) OR ev.source_id IS NULL OR ev.recognition_status IS DISTINCT FROM 'recognized_new' OR ev.effective_date IS DISTINCT FROM e.effective_date OR ev.event_at IS DISTINCT FROM x.created_at OR ev.source_digest IS DISTINCT FROM md5(to_jsonb(x)::text))
 INTO n,cost_effect,unit_digest,bad FROM public.inventory_unit_entries x LEFT JOIN private.fiscal_late_existing_event ev ON ev.observation_id=b.observation_id AND ev.source_kind='inventory_unit_entry' AND ev.source_role='movement' AND ev.source_id=x.id::text AND ev.branch_id=s.branch_id WHERE x.reference_id=s.id AND x.reference_type='sale' AND x.entry_type='sale';
 IF n<1 OR bad IS DISTINCT FROM false OR cost_effect IS NULL OR cost_effect<=0 OR unit_digest IS NULL THEN RETURN NULL;END IF;
 SELECT * INTO o FROM private.fiscal_late_existing_event_observation WHERE id=b.observation_id AND organization_id=b.organization_id AND owner_id=b.owner_id;
 IF o.id IS NULL THEN RETURN NULL;END IF;
 j:=private.fiscal_late_cash_linked_journal(o,s.branch_id,'sale',s.id,s.invoice_number,s.created_at);
 IF j IS NULL OR j->>'work_date' IS DISTINCT FROM e.effective_date::text THEN RETURN NULL;END IF;
 SELECT account_id INTO cogs FROM public.account_mappings WHERE branch_id=s.branch_id AND semantic_key='cogs';
 SELECT account_id INTO fg FROM public.account_mappings WHERE branch_id=s.branch_id AND semantic_key='inventory_fg';
 SELECT account_id INTO rm FROM public.account_mappings WHERE branch_id=s.branch_id AND semantic_key='inventory_rm';
 IF cogs IS NULL OR fg IS NULL OR rm IS NULL OR cogs IN(fg,rm) OR fg=rm OR private.fiscal_late_cash_gl_effect(j,cogs) IS DISTINCT FROM cost_effect OR (SELECT count(*) FROM jsonb_array_elements(j->'lines')x WHERE x->>'account_id'=cogs::text)<>1 OR (SELECT count(*) FROM jsonb_array_elements(j->'lines')x WHERE x->>'account_id' IN(fg::text,rm::text))<>1 THEN RETURN NULL;END IF;
 IF private.fiscal_late_cash_gl_effect(j,fg)=-cost_effect AND private.fiscal_late_cash_gl_effect(j,rm)=0 THEN credit_kind:='inventory_fg';
 ELSIF private.fiscal_late_cash_gl_effect(j,rm)=-cost_effect AND private.fiscal_late_cash_gl_effect(j,fg)=0 THEN credit_kind:='inventory_rm';
 ELSE RETURN NULL;END IF;
 RETURN jsonb_build_object('recorded_original_sale_unit_group_only',true,'sale_document_digest',parent.source_digest,'sale_source_digest',p_sale_source_digest,'unit_group_digest',unit_digest,'journal_source_digest',j->>'source_digest','recorded_unit_rows',n,'recorded_cogs',cost_effect,'recorded_inventory_credit_kind',credit_kind,'physical_raw_or_product_stock_certified',false,'unit_opening_holdings_certified',false,'current_recipe_used',false,'refund_unit_group_certified',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_sale_unit_group(private.fiscal_owner_program_balance_bundle,private.fiscal_late_existing_event,text) FROM PUBLIC,anon,authenticated,service_role;
DO $coverage$
DECLARE f regprocedure:='private.fiscal_owner_event_coverage(private.fiscal_owner_holdings_evidence_scope,private.fiscal_owner_program_balance_bundle,uuid)'::regprocedure;d text;x record;
BEGIN
 SELECT pg_get_functiondef(f) INTO d;
 IF md5(d)<>'5d16680b38a5cb77832f9e893d3c6009' THEN RAISE EXCEPTION 'FISCAL_RECORDED_UNIT_COVERAGE_DRIFT';END IF;
 FOR x IN SELECT * FROM (VALUES
 ($m$), party_sources AS MATERIALIZED ($m$,$m$), sale_unit_source AS MATERIALIZED (
 SELECT e.branch_id,e.source_id,e.source_digest,e.effective_date,md5(f.proof::text) digest FROM private.fiscal_late_existing_event e JOIN public.inventory_unit_entries l ON l.id::text=e.source_id AND l.branch_id=e.branch_id JOIN sale_source s ON s.sale_id=l.reference_id::text AND s.branch_id=e.branch_id AND s.work_date=e.effective_date
 CROSS JOIN LATERAL(SELECT private.fiscal_late_sale_unit_group(b,e,s.pin_digest) proof)f WHERE e.observation_id=o.id AND e.source_kind='inventory_unit_entry' AND e.source_role='movement' AND f.proof IS NOT NULL
 ), party_sources AS MATERIALIZED ($m$),
 ($m$sv.pin_digest,sp.pin_digest,pf.digest$m$,$m$sv.pin_digest,sp.pin_digest,us.digest,pf.digest$m$),
 ($m$WHEN sv.pin_digest IS NOT NULL OR sp.pin_digest IS NOT NULL THEN 'RECORDED_SALE_TENDER_EFFECT_BOUND'$m$,$m$WHEN sv.pin_digest IS NOT NULL OR sp.pin_digest IS NOT NULL THEN 'RECORDED_SALE_TENDER_EFFECT_BOUND'
 WHEN us.digest IS NOT NULL THEN 'RECORDED_ORIGINAL_UNIT_SALE_EFFECT_BOUND'$m$),
 ($m$LEFT JOIN purchase_sources pf$m$,$m$LEFT JOIN sale_unit_source us ON e.source_kind='inventory_unit_entry' AND e.branch_id=us.branch_id AND e.source_id=us.source_id AND e.source_digest=us.source_digest AND e.effective_date=us.effective_date
 LEFT JOIN purchase_sources pf$m$)
 )v(marker,replacement) LOOP
  IF (length(d)-length(replace(d,x.marker,'')))/length(x.marker)<>1 THEN RAISE EXCEPTION 'FISCAL_RECORDED_UNIT_COVERAGE_DRIFT';END IF;d:=replace(d,x.marker,x.replacement);
 END LOOP;
 IF (length(d)-length(replace(d,$m$'RECORDED_CROSS_BRANCH_TRANSFER_EFFECT_BOUND'))$m$, '')))/length($m$'RECORDED_CROSS_BRANCH_TRANSFER_EFFECT_BOUND'))$m$)<>3 THEN RAISE EXCEPTION 'FISCAL_RECORDED_UNIT_COVERAGE_AGGREGATION_DRIFT';END IF;
 d:=replace(d,$m$'RECORDED_CROSS_BRANCH_TRANSFER_EFFECT_BOUND'))$m$,$m$'RECORDED_CROSS_BRANCH_TRANSFER_EFFECT_BOUND','RECORDED_ORIGINAL_UNIT_SALE_EFFECT_BOUND'))$m$);EXECUTE d;
END $coverage$;
DO $whole$
DECLARE f regprocedure:='private.fiscal_owner_whole_recorded_source_readiness(private.fiscal_owner_holdings_evidence_scope,private.fiscal_owner_program_balance_bundle,jsonb)'::regprocedure;d text;x record;
BEGIN
 SELECT pg_get_functiondef(f) INTO d;
 IF md5(d)<>'725ee685c071a19e419b3e86c84dce81' THEN RAISE EXCEPTION 'FISCAL_RECORDED_UNIT_HOLDINGS_GATE_DRIFT';END IF;
 FOR x IN SELECT * FROM (VALUES
 ($m$expected_days:=cardinality(h.branch_scope)*(h.through_date-h.period_start+1);$m$,$m$IF EXISTS(SELECT 1 FROM public.inventory_unit_batches u WHERE u.branch_id=ANY(h.branch_scope)) OR EXISTS(SELECT 1 FROM public.inventory_unit_entries u WHERE u.branch_id=ANY(h.branch_scope)) THEN issues:=issues||jsonb_build_array('RECORDED_UNIT_HOLDINGS_UNRESOLVED');END IF;
 expected_days:=cardinality(h.branch_scope)*(h.through_date-h.period_start+1);$m$),
 ($m$'historical_physical_balances_verified',false,$m$,$m$'unit_opening_holdings_certified',false,'historical_physical_balances_verified',false,$m$)
 )v(marker,replacement) LOOP
  IF (length(d)-length(replace(d,x.marker,'')))/length(x.marker)<>1 THEN RAISE EXCEPTION 'FISCAL_RECORDED_UNIT_HOLDINGS_GATE_DRIFT';END IF;d:=replace(d,x.marker,x.replacement);
 END LOOP;EXECUTE d;
END $whole$;
COMMIT;
