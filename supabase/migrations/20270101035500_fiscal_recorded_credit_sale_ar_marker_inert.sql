-- The real employee-credit sale has a zero noncash drawer marker, an original
-- AR/revenue posting and separately recorded cost. Never classify it as cash.
BEGIN;
CREATE FUNCTION private.fiscal_late_credit_sale_marker(o private.fiscal_late_existing_event_observation,p_marker uuid,p_branch uuid,p_day date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE op public.shift_operations%ROWTYPE;sh public.shifts%ROWTYPE;s public.sales%ROWTYPE;e private.fiscal_late_existing_event%ROWTYPE;parent private.fiscal_late_existing_event%ROWTYPE;win jsonb;j jsonb;ar uuid;revenue uuid;cash uuid;bank uuid;cogs uuid;fg uuid;rm uuid;cost numeric;ar_line bigint;
BEGIN
 IF o.owner_id IS DISTINCT FROM auth.uid() OR NOT private.fiscal_stage_owner(o.organization_id) OR p_day IS NULL OR NOT EXISTS(SELECT 1 FROM public.branches b WHERE b.id=p_branch AND b.organization_id=o.organization_id) THEN RETURN NULL;END IF;
 SELECT * INTO op FROM public.shift_operations WHERE id=p_marker;
 IF NOT FOUND OR op.operation_type IS DISTINCT FROM 'sale' OR op.reference_type IS DISTINCT FROM 'sale' OR op.payment_method IS DISTINCT FROM 'credit' OR op.amount IS DISTINCT FROM 0::numeric OR op.reference_id IS NULL THEN RETURN NULL;END IF;
 SELECT * INTO sh FROM public.shifts WHERE id=op.shift_id AND branch_id=p_branch;
 SELECT * INTO s FROM public.sales WHERE id=op.reference_id AND branch_id=p_branch;
 IF sh.id IS NULL OR sh.opened_at IS NULL OR op.created_at<sh.opened_at OR (sh.closed_at IS NOT NULL AND op.created_at>sh.closed_at) OR s.id IS NULL OR s.status<>'completed' OR COALESCE(s.is_archived,false) OR s.payment_method<>'credit' OR s.created_at IS DISTINCT FROM op.created_at OR s.cashier_id IS NULL OR s.cashier_id IS DISTINCT FROM op.created_by OR s.customer_id IS NULL OR s.invoice_number IS NULL OR s.total<=0 OR s.total IS DISTINCT FROM s.subtotal OR COALESCE(s.discount_amount,0)<>0 OR COALESCE(s.tax_amount,0)<>0 OR COALESCE(s.bonus_amount,0)<>0 OR COALESCE(s.refunded_amount,0)<>0 OR s.paid_amount IS NULL OR s.paid_amount<0 OR s.paid_amount>s.total OR NOT EXISTS(SELECT 1 FROM public.customers c WHERE c.id=s.customer_id AND c.branch_id=p_branch AND c.customer_type='employee') OR EXISTS(SELECT 1 FROM public.sale_payments p WHERE p.sale_id=s.id) OR EXISTS(SELECT 1 FROM public.shift_operations p WHERE p.reference_id=s.id AND ((p.reference_type='sale' AND p.operation_type='sale' AND p.id<>op.id) OR (p.reference_type='refund' AND p.operation_type='refund'))) OR EXISTS(SELECT 1 FROM public.audit_log a WHERE a.branch_id=p_branch AND a.entity='sale' AND a.entity_id=s.id AND a.action='change_payment_method') THEN RETURN NULL;END IF;
 IF (SELECT count(*) FROM public.sale_items i WHERE i.sale_id=s.id)=0 OR EXISTS(SELECT 1 FROM public.sale_items i WHERE i.sale_id=s.id AND (i.quantity<=0 OR i.unit_price<0 OR COALESCE(i.discount_amount,0)<>0 OR COALESCE(i.bonus_quantity,0)<>0 OR i.total IS DISTINCT FROM round(i.quantity*i.unit_price,2))) OR (SELECT sum(i.total) FROM public.sale_items i WHERE i.sale_id=s.id) IS DISTINCT FROM s.total THEN RETURN NULL;END IF;
 win:=private.fiscal_late_cash_window(o,p_branch,op.created_at);IF win IS NULL OR win->>'date' IS DISTINCT FROM p_day::text THEN RETURN NULL;END IF;
 SELECT * INTO e FROM private.fiscal_late_existing_event WHERE observation_id=o.id AND branch_id=p_branch AND source_kind='drawer' AND source_role='operation' AND source_id=op.id::text;
 SELECT * INTO parent FROM private.fiscal_late_existing_event WHERE observation_id=o.id AND branch_id=p_branch AND source_kind='sale' AND source_role='document' AND source_id=s.id::text;
 IF e.recognition_status IS DISTINCT FROM 'recognized_new' OR e.effective_date IS DISTINCT FROM p_day OR e.window_digest IS DISTINCT FROM win->>'digest' OR e.source_digest IS DISTINCT FROM md5(to_jsonb(op)::text) OR parent.recognition_status IS DISTINCT FROM 'recognized_lifecycle' OR parent.effective_date IS DISTINCT FROM p_day OR parent.source_digest IS DISTINCT FROM md5(jsonb_build_array(to_jsonb(s),(SELECT coalesce(jsonb_agg(to_jsonb(i) ORDER BY i.id),'[]'::jsonb) FROM public.sale_items i WHERE i.sale_id=s.id))::text) THEN RETURN NULL;END IF;
 j:=private.fiscal_late_cash_linked_journal(o,p_branch,'sale',s.id,s.invoice_number,s.created_at);IF j IS NULL OR j->>'work_date' IS DISTINCT FROM p_day::text THEN RETURN NULL;END IF;
 SELECT account_id INTO ar FROM public.account_mappings WHERE branch_id=p_branch AND semantic_key='ar';SELECT account_id INTO revenue FROM public.account_mappings WHERE branch_id=p_branch AND semantic_key='revenue';
 SELECT account_id INTO cash FROM public.account_mappings WHERE branch_id=p_branch AND semantic_key='cash';SELECT account_id INTO bank FROM public.account_mappings WHERE branch_id=p_branch AND semantic_key='bank';
 SELECT account_id INTO cogs FROM public.account_mappings WHERE branch_id=p_branch AND semantic_key='cogs';SELECT account_id INTO fg FROM public.account_mappings WHERE branch_id=p_branch AND semantic_key='inventory_fg';SELECT account_id INTO rm FROM public.account_mappings WHERE branch_id=p_branch AND semantic_key='inventory_rm';
 IF (SELECT count(DISTINCT x) FROM unnest(ARRAY[ar,revenue,cash,bank,cogs,fg,rm])x)<>7 OR private.fiscal_late_cash_gl_effect(j,ar) IS DISTINCT FROM s.total OR private.fiscal_late_cash_gl_effect(j,revenue) IS DISTINCT FROM -s.total OR private.fiscal_late_cash_gl_effect(j,cash)<>0 OR private.fiscal_late_cash_gl_effect(j,bank)<>0 THEN RETURN NULL;END IF;
 IF (SELECT count(*) FROM public.journal_entry_lines l WHERE l.journal_entry_id=(j->>'journal_id')::uuid AND l.account_id=ar)<>1 OR (SELECT count(*) FROM public.journal_entry_lines l WHERE l.journal_entry_id=(j->>'journal_id')::uuid AND l.account_id=revenue)<>1 THEN RETURN NULL;END IF;
 SELECT id INTO ar_line FROM public.journal_entry_lines l WHERE l.journal_entry_id=(j->>'journal_id')::uuid AND l.account_id=ar AND l.customer_id=s.customer_id AND l.supplier_id IS NULL AND l.debit=s.total AND l.credit=0;
 IF ar_line IS NULL THEN RETURN NULL;END IF;
 cost:=private.fiscal_late_cash_gl_effect(j,cogs);
 IF cost=0 THEN IF jsonb_array_length(j->'lines')<>2 THEN RETURN NULL;END IF;
 ELSE IF cost<0 OR jsonb_array_length(j->'lines')<>4 OR (SELECT count(*) FROM jsonb_array_elements(j->'lines')x WHERE x->>'account_id'=cogs::text)<>1 OR (SELECT count(*) FROM jsonb_array_elements(j->'lines')x WHERE x->>'account_id' IN(fg::text,rm::text))<>1 OR NOT ((private.fiscal_late_cash_gl_effect(j,fg)=-cost AND private.fiscal_late_cash_gl_effect(j,rm)=0) OR (private.fiscal_late_cash_gl_effect(j,rm)=-cost AND private.fiscal_late_cash_gl_effect(j,fg)=0)) THEN RETURN NULL;END IF;END IF;
 RETURN jsonb_build_object('branch_id',p_branch,'work_date',p_day,'shift_id',op.shift_id,'operation_type','sale','reference_id',s.id,'source_ids',jsonb_build_array(op.id),'classification','credit_sale_noncash_marker_only','effects','[]'::jsonb,'journals',jsonb_build_array(j),'recorded_credit_amount',s.total,'original_ar_line_id',ar_line,'sale_document_digest',parent.source_digest,'cash_effect',0,'card_effect',0,'card_settlement_certified',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_credit_sale_marker(private.fiscal_late_existing_event_observation,uuid,uuid,date) FROM PUBLIC,anon,authenticated,service_role;
DO $drawer$
DECLARE f regprocedure:='private.fiscal_late_drawer_fact(private.fiscal_late_existing_event_observation,uuid[])'::regprocedure;d text;needle text:=$m$IF EXISTS(SELECT 1 FROM public.shift_operations WHERE id=ANY(p_ids) AND (amount<=0 OR private.fiscal_late_drawer_method(payment_method) IS NULL)) THEN RETURN NULL; END IF;$m$;
BEGIN
 SELECT pg_get_functiondef(f) INTO d;
 IF md5(d)<>'2182c85aa3539d186fcda87799fefc3b' OR (length(d)-length(replace(d,needle,'')))/length(needle)<>1 THEN RAISE EXCEPTION 'FISCAL_CREDIT_DRAWER_SOURCE_DRIFT';END IF;
 EXECUTE replace(d,needle,$m$IF op.operation_type='sale' AND op.payment_method='credit' AND cardinality(p_ids)=1 THEN RETURN private.fiscal_late_credit_sale_marker(o,op.id,sh.branch_id,work);END IF;
 IF EXISTS(SELECT 1 FROM public.shift_operations WHERE id=ANY(p_ids) AND (amount<=0 OR private.fiscal_late_drawer_method(payment_method) IS NULL)) THEN RETURN NULL; END IF;$m$);
END $drawer$;
CREATE FUNCTION private.fiscal_late_credit_sale_ar_effect(b private.fiscal_owner_program_balance_bundle,e private.fiscal_late_existing_event)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE o private.fiscal_late_existing_event_observation%ROWTYPE;s public.sales%ROWTYPE;p private.fiscal_late_cash_reconciliation_pin%ROWTYPE;k private.fiscal_late_party_obligation_pin%ROWTYPE;marker jsonb;payments numeric;
BEGIN
 IF b.owner_id IS DISTINCT FROM auth.uid() OR NOT private.fiscal_stage_owner(b.organization_id) OR e.observation_id IS DISTINCT FROM b.observation_id OR e.source_kind<>'sale' OR e.source_role<>'document' OR e.recognition_status<>'recognized_lifecycle' OR e.effective_date IS NULL THEN RETURN NULL;END IF;
 SELECT * INTO s FROM public.sales WHERE id::text=e.source_id AND branch_id=e.branch_id;
 IF NOT FOUND OR s.payment_method<>'credit' OR s.customer_id IS NULL THEN RETURN NULL;END IF;
 SELECT * INTO o FROM private.fiscal_late_existing_event_observation WHERE id=b.observation_id AND organization_id=b.organization_id AND owner_id=b.owner_id;
 IF o.id IS NULL THEN RETURN NULL;END IF;
 IF (SELECT count(*) FROM private.fiscal_late_cash_reconciliation_pin x WHERE x.reconciliation_id=b.cash_id AND x.family='drawer' AND x.status='verified' AND x.payload->>'classification'='credit_sale_noncash_marker_only' AND x.payload->>'reference_id'=s.id::text AND x.payload->>'branch_id'=s.branch_id::text AND x.payload->>'work_date'=e.effective_date::text)<>1 THEN RETURN NULL;END IF;
 SELECT * INTO p FROM private.fiscal_late_cash_reconciliation_pin x WHERE x.reconciliation_id=b.cash_id AND x.family='drawer' AND x.status='verified' AND x.payload->>'classification'='credit_sale_noncash_marker_only' AND x.payload->>'reference_id'=s.id::text AND x.payload->>'branch_id'=s.branch_id::text AND x.payload->>'work_date'=e.effective_date::text;
 IF jsonb_array_length(p.payload->'source_ids')<>1 THEN RETURN NULL;END IF;
 marker:=private.fiscal_late_credit_sale_marker(o,(p.payload->'source_ids'->>0)::uuid,s.branch_id,e.effective_date);
 IF marker IS NULL OR marker IS DISTINCT FROM p.payload OR marker->>'sale_document_digest' IS DISTINCT FROM e.source_digest THEN RETURN NULL;END IF;
 SELECT * INTO k FROM private.fiscal_late_party_obligation_pin WHERE projection_id=b.party_id AND branch_id=s.branch_id AND party_kind='customer' AND party_id=s.customer_id AND status='recorded_book_reconciled';
 IF NOT FOUND OR k.recorded_current_document_debt IS DISTINCT FROM k.recorded_current_gl OR (SELECT count(*) FROM jsonb_array_elements(k.source_manifest->'document_sources')x WHERE x->>0='sale' AND x->>1=s.id::text AND x->>2=md5(to_jsonb(s)::text))<>1 OR (SELECT count(*) FROM jsonb_array_elements(k.source_manifest->'journal_sources')x WHERE x->>0=(marker->'journals'->0->>'journal_id') AND x->>1=marker->>'original_ar_line_id' AND x->>2=(marker->'journals'->0->>'source_digest') AND x->>3='new_verified_movement')<>1 THEN RETURN NULL;END IF;
 IF EXISTS(SELECT 1 FROM public.customer_payments x WHERE x.sale_id=s.id AND (x.branch_id IS DISTINCT FROM s.branch_id OR x.customer_id IS DISTINCT FROM s.customer_id OR x.amount<=0 OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(k.source_manifest->'payment_sources')y WHERE y->>0=x.id::text AND y->>1=md5(to_jsonb(x)::text)))) THEN RETURN NULL;END IF;
 SELECT coalesce(sum(x.amount),0) INTO payments FROM public.customer_payments x WHERE x.sale_id=s.id;
 IF payments IS DISTINCT FROM s.paid_amount THEN RETURN NULL;END IF;
 RETURN jsonb_build_object('recorded_credit_sale_ar_effect_only',true,'original_marker_pin',p.pin_digest,'original_journal_digest',marker->'journals'->0->>'source_digest','party_pin',k.pin_digest,'sale_document_digest',e.source_digest,'recorded_credit_amount',s.total,'recorded_targeted_collections',payments,'recorded_document_outstanding',s.total-payments,'cash_effect_from_original_sale',0,'card_effect_from_original_sale',0,'historical_physical_stock_certified',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_credit_sale_ar_effect(private.fiscal_owner_program_balance_bundle,private.fiscal_late_existing_event) FROM PUBLIC,anon,authenticated,service_role;
DO $unit$
DECLARE f regprocedure:='private.fiscal_late_sale_unit_group(private.fiscal_owner_program_balance_bundle,private.fiscal_late_existing_event,text)'::regprocedure;d text;x record;
BEGIN
 SELECT pg_get_functiondef(f) INTO d;
 IF md5(d)<>'14e9a11e9e8e4efea30b710995758d3a' THEN RAISE EXCEPTION 'FISCAL_CREDIT_UNIT_SOURCE_DRIFT';END IF;
 FOR x IN SELECT * FROM (VALUES
 ($m$expected_sale_source text;$m$,$m$expected_sale_source text;credit_proof jsonb;$m$),
 ($m$IF (SELECT count(*) FROM private.fiscal_late_cash_reconciliation_pin p WHERE p.reconciliation_id=b.cash_id$m$,$m$IF s.payment_method='credit' THEN credit_proof:=private.fiscal_late_credit_sale_ar_effect(b,parent);IF credit_proof IS NULL THEN RETURN NULL;END IF;expected_sale_source:=md5(credit_proof::text);
 ELSE IF (SELECT count(*) FROM private.fiscal_late_cash_reconciliation_pin p WHERE p.reconciliation_id=b.cash_id$m$),
 ($m$IF expected_sale_source IS DISTINCT FROM p_sale_source_digest THEN RETURN NULL;END IF;$m$,$m$END IF;
 IF expected_sale_source IS DISTINCT FROM p_sale_source_digest THEN RETURN NULL;END IF;$m$)
 )v(marker,replacement) LOOP
  IF (length(d)-length(replace(d,x.marker,'')))/length(x.marker)<>1 THEN RAISE EXCEPTION 'FISCAL_CREDIT_UNIT_SOURCE_DRIFT';END IF;d:=replace(d,x.marker,x.replacement);
 END LOOP;EXECUTE d;
END $unit$;
DO $coverage$
DECLARE f regprocedure:='private.fiscal_owner_event_coverage(private.fiscal_owner_holdings_evidence_scope,private.fiscal_owner_program_balance_bundle,uuid)'::regprocedure;d text;x record;
BEGIN
 SELECT pg_get_functiondef(f) INTO d;
 IF md5(d)<>'a739e6fcc7710ec0e384595f84e82629' THEN RAISE EXCEPTION 'FISCAL_CREDIT_AR_COVERAGE_DRIFT';END IF;
 FOR x IN SELECT * FROM (VALUES
 ($m$), sale_unit_source AS MATERIALIZED ($m$,$m$), credit_sale_source AS MATERIALIZED (
 SELECT ev.branch_id,ev.source_id sale_id,ev.effective_date work_date,md5(f.proof::text) pin_digest,ev.source_digest FROM private.fiscal_late_existing_event ev JOIN public.sales s ON s.id::text=ev.source_id AND s.branch_id=ev.branch_id AND s.payment_method='credit' CROSS JOIN LATERAL(SELECT private.fiscal_late_credit_sale_ar_effect(b,ev) proof)f WHERE ev.observation_id=o.id AND ev.branch_id=p_branch AND ev.source_kind='sale' AND ev.source_role='document' AND f.proof IS NOT NULL
 ), all_sale_source AS MATERIALIZED(SELECT * FROM sale_source UNION ALL SELECT * FROM credit_sale_source), sale_unit_source AS MATERIALIZED ($m$),
 ($m$JOIN sale_source s ON s.sale_id=l.reference_id::text$m$,$m$JOIN all_sale_source s ON s.sale_id=l.reference_id::text$m$),
 ($m$sv.pin_digest,sp.pin_digest,us.digest$m$,$m$sv.pin_digest,sp.pin_digest,cs.pin_digest,us.digest$m$),
 ($m$WHEN e.source_kind='drawer' AND d.pin_digest IS NOT NULL$m$,$m$WHEN e.source_kind='drawer' AND d.pin_digest IS NOT NULL AND d.payload->>'classification'='credit_sale_noncash_marker_only' THEN 'RECORDED_CREDIT_DRAWER_METADATA_BOUND'
 WHEN e.source_kind='drawer' AND d.pin_digest IS NOT NULL$m$),
 ($m$WHEN us.digest IS NOT NULL THEN 'RECORDED_ORIGINAL_UNIT_SALE_EFFECT_BOUND'$m$,$m$WHEN cs.pin_digest IS NOT NULL THEN 'RECORDED_CREDIT_SALE_AR_EFFECT_BOUND'
 WHEN us.digest IS NOT NULL THEN 'RECORDED_ORIGINAL_UNIT_SALE_EFFECT_BOUND'$m$),
 ($m$LEFT JOIN sale_unit_source us$m$,$m$LEFT JOIN credit_sale_source cs ON e.source_kind='sale' AND e.branch_id=cs.branch_id AND e.source_id=cs.sale_id AND e.source_digest=cs.source_digest AND e.effective_date=cs.work_date
 LEFT JOIN sale_unit_source us$m$)
 )v(marker,replacement) LOOP
  IF (length(d)-length(replace(d,x.marker,'')))/length(x.marker)<>1 THEN RAISE EXCEPTION 'FISCAL_CREDIT_AR_COVERAGE_DRIFT';END IF;d:=replace(d,x.marker,x.replacement);
 END LOOP;
 IF (length(d)-length(replace(d,$m$'RECORDED_ORIGINAL_UNIT_SALE_EFFECT_BOUND'))$m$, '')))/length($m$'RECORDED_ORIGINAL_UNIT_SALE_EFFECT_BOUND'))$m$)<>3 OR (length(d)-length(replace(d,$m$x->>7 IN('RECORDED_PRICING_METADATA_BOUND','RECORDED_STOCK_MIRROR_METADATA_BOUND')$m$, '')))/length($m$x->>7 IN('RECORDED_PRICING_METADATA_BOUND','RECORDED_STOCK_MIRROR_METADATA_BOUND')$m$)<>2 THEN RAISE EXCEPTION 'FISCAL_CREDIT_AR_COVERAGE_AGGREGATION_DRIFT';END IF;
 d:=replace(d,$m$'RECORDED_ORIGINAL_UNIT_SALE_EFFECT_BOUND'))$m$,$m$'RECORDED_ORIGINAL_UNIT_SALE_EFFECT_BOUND','RECORDED_CREDIT_SALE_AR_EFFECT_BOUND'))$m$);
 d:=replace(d,$m$x->>7 IN('RECORDED_PRICING_METADATA_BOUND','RECORDED_STOCK_MIRROR_METADATA_BOUND')$m$,$m$x->>7 IN('RECORDED_PRICING_METADATA_BOUND','RECORDED_STOCK_MIRROR_METADATA_BOUND','RECORDED_CREDIT_DRAWER_METADATA_BOUND')$m$);EXECUTE d;
END $coverage$;
COMMIT;
