-- A verified multi-product receipt may supply exact recorded purchase-lot
-- evidence in the next period's ordinary source materializer. This is only
-- for an unconsumed selected lot; never a full physical stock valuation.
BEGIN;
CREATE FUNCTION private.fiscal_selected_product_batch_source(p_branch uuid,p_purchase uuid,p_lot uuid,p_cutoff timestamptz,p_through date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_fresh_purchase_receipt%ROWTYPE;p public.purchases%ROWTYPE;j public.journal_entries%ROWTYPE;
 item public.purchase_items%ROWTYPE;l public.inventory_ledger%ROWTYPE;b public.inventory_batches%ROWTYPE;st public.stock_transactions%ROWTYPE;
 line jsonb;pid uuid;uid uuid;q numeric;c numeric;total numeric;doc_total numeric;unit_name text;n integer;funding uuid;inventory uuid;
 debit_sum numeric;credit_sum numeric;inventory_debit numeric;funding_credit numeric;method text;paid numeric;
BEGIN
 SELECT * INTO r FROM private.fiscal_fresh_purchase_receipt WHERE branch_id=p_branch AND purchase_id=p_purchase;
 IF NOT FOUND OR jsonb_typeof(r.request->'items') IS DISTINCT FROM 'array' OR jsonb_array_length(r.request->'items') NOT BETWEEN 2 AND 50
 OR jsonb_typeof(r.product_batch_ids) IS DISTINCT FROM 'array' OR jsonb_typeof(r.product_stock_transaction_ids) IS DISTINCT FROM 'array' OR jsonb_typeof(r.ledger_ids) IS DISTINCT FROM 'array'
 OR NOT r.product_batch_ids ? p_lot::text OR r.result->>'purchase_id' IS DISTINCT FROM p_purchase::text OR r.result->>'success' IS DISTINCT FROM 'true'
 OR r.request->>'date' IS DISTINCT FROM r.work_date::text OR r.request->>'treasury' IS DISTINCT FROM r.funding_treasury_id::text
 OR NOT EXISTS(SELECT 1 FROM public.branches br WHERE br.id=p_branch AND br.organization_id=r.organization_id AND br.is_active)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_BATCH_RECEIPT_UNKNOWN'); END IF;
 n:=jsonb_array_length(r.request->'items');
 IF jsonb_array_length(r.product_batch_ids)<>n OR jsonb_array_length(r.product_stock_transaction_ids)<>n OR jsonb_array_length(r.ledger_ids)<>n
 OR (SELECT count(DISTINCT x) FROM jsonb_array_elements_text(r.product_batch_ids)x)<>n
 OR (SELECT count(DISTINCT x) FROM jsonb_array_elements_text(r.product_stock_transaction_ids)x)<>n
 OR (SELECT count(DISTINCT x) FROM jsonb_array_elements_text(r.ledger_ids)x)<>n
 OR (SELECT count(DISTINCT x->>'product_id') FROM jsonb_array_elements(r.request->'items')x)<>n
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_BATCH_RECEIPT_UNKNOWN'); END IF;
 SELECT * INTO p FROM public.purchases WHERE id=p_purchase AND branch_id=p_branch AND status='completed';
 method:=r.request->>'method';
 IF NOT FOUND OR method NOT IN('cash','credit') OR p.payment_method IS DISTINCT FROM method OR p.supplier_id::text IS DISTINCT FROM r.request->>'supplier'
 OR p.buyer_id IS DISTINCT FROM r.actor_id OR p.warehouse_id::text IS DISTINCT FROM r.request->>'warehouse' OR p.invoice_number IS DISTINCT FROM r.request->>'invoice'
 OR p.created_at IS NULL OR p.created_at>=p_cutoff OR p.returned_amount IS DISTINCT FROM 0 OR p.discount_amount IS DISTINCT FROM 0 OR p.tax_amount IS DISTINCT FROM 0
 OR NOT EXISTS(SELECT 1 FROM public.suppliers s WHERE s.id=p.supplier_id AND s.branch_id=p_branch)
 OR (SELECT count(*) FROM public.purchase_items i WHERE i.purchase_id=p_purchase)<>n
 OR (SELECT count(*) FROM public.inventory_batches x WHERE x.source_type='purchase' AND x.source_id=p_purchase)<>n
 OR (SELECT count(*) FROM public.inventory_ledger x WHERE x.reference_type='purchase' AND x.reference_id=p_purchase)<>n
 OR (SELECT count(*) FROM public.stock_transactions x WHERE x.reference_type='purchase' AND x.reference_id=p_purchase)<>n
 OR EXISTS(SELECT 1 FROM public.supplier_payment_allocations x WHERE x.purchase_id=p_purchase)
 OR EXISTS(SELECT 1 FROM public.treasury_transactions x WHERE x.reference_type='purchase' AND x.reference_id=p_purchase)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_BATCH_DOCUMENT_UNKNOWN'); END IF;
 doc_total:=0;
 FOR line IN SELECT x FROM jsonb_array_elements(r.request->'items')x LOOP
  IF NOT COALESCE(pg_input_is_valid(line->>'product_id','uuid'),false) OR NOT COALESCE(pg_input_is_valid(line->>'unit_id','uuid'),false)
  OR jsonb_typeof(line->'quantity') IS DISTINCT FROM 'number' OR jsonb_typeof(line->'unit_cost') IS DISTINCT FROM 'number'
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_BATCH_DOCUMENT_UNKNOWN'); END IF;
  pid:=(line->>'product_id')::uuid;uid:=(line->>'unit_id')::uuid;q:=(line->>'quantity')::numeric;c:=(line->>'unit_cost')::numeric;total:=q*c;
  IF q<=0 OR c<=0 OR total<>round(total,2) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_BATCH_DOCUMENT_UNKNOWN'); END IF;
  SELECT u.unit_name INTO unit_name FROM public.product_units u JOIN public.products prod ON prod.id=u.product_id
  WHERE u.id=uid AND u.product_id=pid AND u.is_base AND u.conversion_factor=1 AND prod.branch_id=p_branch;
  IF NOT FOUND OR NULLIF(btrim(unit_name),'') IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_BATCH_UNIT_UNKNOWN'); END IF;
  SELECT * INTO item FROM public.purchase_items i WHERE i.purchase_id=p_purchase AND i.product_id=pid AND i.raw_material_id IS NULL;
  IF NOT FOUND OR (SELECT count(*) FROM public.purchase_items i WHERE i.purchase_id=p_purchase AND i.product_id=pid AND i.raw_material_id IS NULL)<>1
  OR item.unit_name IS DISTINCT FROM unit_name OR item.quantity IS DISTINCT FROM q OR item.unit_cost IS DISTINCT FROM c OR item.total IS DISTINCT FROM total
  OR item.created_at IS NULL OR item.created_at<p.created_at OR item.created_at>=p_cutoff THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_BATCH_DOCUMENT_UNKNOWN'); END IF;
  SELECT * INTO b FROM public.inventory_batches x WHERE r.product_batch_ids ? x.id::text AND x.product_id=pid;
  IF NOT FOUND OR (SELECT count(*) FROM public.inventory_batches x WHERE r.product_batch_ids ? x.id::text AND x.product_id=pid)<>1
  OR b.branch_id IS DISTINCT FROM p_branch OR b.warehouse_id IS DISTINCT FROM p.warehouse_id OR b.source_type IS DISTINCT FROM 'purchase' OR b.source_id IS DISTINCT FROM p_purchase
  OR b.unit_cost IS DISTINCT FROM c OR b.quantity IS NULL OR b.quantity<0 OR b.quantity>q OR b.created_at IS NULL OR b.created_at<p.created_at OR b.created_at>=p_cutoff
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_BATCH_LOT_UNKNOWN'); END IF;
  SELECT * INTO l FROM public.inventory_ledger x WHERE r.ledger_ids ? x.id::text AND x.product_id=pid;
  SELECT * INTO st FROM public.stock_transactions x WHERE r.product_stock_transaction_ids ? x.id::text AND x.product_id=pid;
  IF l.id IS NULL OR st.id IS NULL OR (SELECT count(*) FROM public.inventory_ledger x WHERE r.ledger_ids ? x.id::text AND x.product_id=pid)<>1
  OR (SELECT count(*) FROM public.stock_transactions x WHERE r.product_stock_transaction_ids ? x.id::text AND x.product_id=pid)<>1
  OR l.branch_id IS DISTINCT FROM p_branch OR l.warehouse_id IS DISTINCT FROM p.warehouse_id OR l.raw_material_id IS NOT NULL OR l.reference_type IS DISTINCT FROM 'purchase' OR l.reference_id IS DISTINCT FROM p_purchase
  OR l.entry_type IS DISTINCT FROM 'purchase' OR l.batch_number IS DISTINCT FROM b.batch_number OR l.quantity IS DISTINCT FROM q OR l.unit_cost IS DISTINCT FROM c OR l.total_cost IS DISTINCT FROM total
  OR l.created_at IS NULL OR l.created_at<p.created_at OR l.created_at>=p_cutoff OR l.before_qty IS NULL OR l.after_qty IS NULL OR l.before_qty+q IS DISTINCT FROM l.after_qty
  OR st.branch_id IS DISTINCT FROM p_branch OR st.warehouse_id IS DISTINCT FROM p.warehouse_id OR st.reference_type IS DISTINCT FROM 'purchase' OR st.reference_id IS DISTINCT FROM p_purchase
  OR st.transaction_type IS DISTINCT FROM 'purchase' OR st.component_flow IS DISTINCT FROM false OR st.quantity IS DISTINCT FROM q OR st.unit_cost IS DISTINCT FROM c
  OR st.before_quantity IS DISTINCT FROM l.before_qty OR st.after_quantity IS DISTINCT FROM l.after_qty OR st.created_at IS NULL OR st.created_at<p.created_at OR st.created_at>=p_cutoff
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_BATCH_STOCK_UNKNOWN'); END IF;
  doc_total:=doc_total+total;
 END LOOP;
 paid:=CASE WHEN method='cash' THEN doc_total ELSE 0 END;
 IF p.total IS DISTINCT FROM doc_total OR p.subtotal IS DISTINCT FROM doc_total OR p.paid_amount IS DISTINCT FROM paid
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_BATCH_DOCUMENT_UNKNOWN'); END IF;
 inventory:=public.resolve_account_key(p_branch,'inventory_fg');
 IF method='cash' THEN
  SELECT t.account_id INTO funding FROM public.treasury_accounts t JOIN public.chart_of_accounts a ON a.id=t.account_id
  WHERE t.id=r.funding_treasury_id AND t.organization_id=r.organization_id AND t.branch_id=p_branch AND t.scope='branch' AND t.kind='branch_cash' AND t.account_type='cash' AND t.is_primary AND t.is_active
  AND a.id=r.funding_account_id AND a.branch_id=p_branch AND a.code='1000' AND a.account_type='asset' AND a.is_active AND t.account_id=public.resolve_account_key(p_branch,'cash');
 ELSE
  IF r.funding_treasury_id IS NOT NULL OR r.funding_account_id IS NOT NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_BATCH_FUNDING_UNKNOWN'); END IF;
  funding:=public.resolve_account_key(p_branch,'ap');
 END IF;
 IF inventory IS NULL OR funding IS NULL OR inventory=funding
 OR NOT EXISTS(SELECT 1 FROM public.chart_of_accounts a WHERE a.id=inventory AND a.branch_id=p_branch AND a.code='1200' AND a.account_type='asset' AND a.is_active)
 OR (method='credit' AND NOT EXISTS(SELECT 1 FROM public.chart_of_accounts a WHERE a.id=funding AND a.branch_id=p_branch AND a.code='2000' AND a.account_type='liability' AND a.is_active)) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_BATCH_FUNDING_UNKNOWN'); END IF;
 SELECT * INTO j FROM public.journal_entries WHERE id=r.journal_id AND reference_type='purchase' AND reference_id=p_purchase AND branch_id=p_branch;
 IF NOT FOUND OR (SELECT count(*) FROM public.journal_entries WHERE reference_type='purchase' AND reference_id=p_purchase)<>1
 OR j.entry_date IS DISTINCT FROM r.work_date OR j.entry_date>p_through OR j.entry_date IS DISTINCT FROM (p.created_at AT TIME ZONE 'Africa/Cairo')::date
 OR j.entry_date IS DISTINCT FROM (j.created_at AT TIME ZONE 'Africa/Cairo')::date OR j.created_at IS NULL OR j.created_at<p.created_at OR j.created_at>=p_cutoff
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_BATCH_JOURNAL_UNKNOWN'); END IF;
 SELECT sum(debit),sum(credit),sum(CASE WHEN account_id=inventory THEN debit ELSE 0 END),sum(CASE WHEN account_id=funding THEN credit ELSE 0 END)
 INTO debit_sum,credit_sum,inventory_debit,funding_credit FROM public.journal_entry_lines WHERE journal_entry_id=j.id;
 IF debit_sum IS DISTINCT FROM doc_total OR credit_sum IS DISTINCT FROM doc_total OR inventory_debit IS DISTINCT FROM doc_total OR funding_credit IS DISTINCT FROM doc_total
 OR (SELECT count(*) FROM public.journal_entry_lines WHERE journal_entry_id=j.id)<>2
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_BATCH_JOURNAL_UNKNOWN'); END IF;
 RETURN jsonb_build_object('success',true,'operation_id',r.operation_id,'receipt_digest',md5(to_jsonb(r)::text),'committed_revision',r.committed_revision,'invoice_total',doc_total,'item_count',n,'payment_method',method,'expected_paid',paid,'funding_account',funding,
 'recorded_purchase_proof_only',true,'physical_count_verified',false);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_selected_product_batch_source(uuid,uuid,uuid,timestamptz,date) FROM PUBLIC,anon,authenticated,service_role;

-- Integrate into the existing canonical selected inventory source. All
-- legacy single-line/raw conditions are unchanged. Only a verified dormant
-- batch receipt permits the matching aggregate invoice and selected product row.
DO $batch_reader$
DECLARE d text;v record;
BEGIN
 d:=pg_get_functiondef('private.fiscal_selected_inventory_purchase_lot_source(uuid,text,uuid,timestamptz,date)'::regprocedure);
 FOR v IN SELECT * FROM (VALUES
 ($m$v_lines text; v_price_json jsonb:='null'::jsonb; v_activation jsonb:='[]'::jsonb;$m$,
  $m$v_lines text; v_price_json jsonb:='null'::jsonb; v_activation jsonb:='[]'::jsonb;
 v_batch_proof jsonb;v_invoice_total numeric;v_item_count integer:=1;v_method text:='credit';v_paid numeric:=0;$m$),
 ($m$SELECT * INTO p FROM public.purchases WHERE id=v_purchase AND branch_id=p_branch AND warehouse_id=v_wh AND status='completed' AND payment_method='credit';$m$,
  $m$v_invoice_total:=v_total;
 IF p_kind='product' AND EXISTS(SELECT 1 FROM private.fiscal_fresh_purchase_receipt r WHERE r.purchase_id=v_purchase AND r.branch_id=p_branch AND jsonb_typeof(r.request->'items')='array') THEN
  v_batch_proof:=private.fiscal_selected_product_batch_source(p_branch,v_purchase,p_lot,p_cutoff,p_through);
  IF v_batch_proof->>'success' IS DISTINCT FROM 'true' THEN RETURN v_batch_proof; END IF;
  v_invoice_total:=(v_batch_proof->>'invoice_total')::numeric;v_item_count:=(v_batch_proof->>'item_count')::integer;
  v_method:=v_batch_proof->>'payment_method';v_paid:=(v_batch_proof->>'expected_paid')::numeric;
 END IF;
 SELECT * INTO p FROM public.purchases WHERE id=v_purchase AND branch_id=p_branch AND warehouse_id=v_wh AND status='completed' AND payment_method=v_method;$m$),
 ($m$p.returned_amount IS DISTINCT FROM 0 OR p.paid_amount IS DISTINCT FROM 0$m$,
  $m$p.returned_amount IS DISTINCT FROM 0 OR p.paid_amount IS DISTINCT FROM v_paid$m$),
 ($m$p.total IS DISTINCT FROM v_total$m$,$m$p.total IS DISTINCT FROM v_invoice_total$m$),
 ($m$p.subtotal IS DISTINCT FROM v_total OR (SELECT count(*) FROM public.purchase_items WHERE purchase_id=v_purchase)<>1$m$,
  $m$p.subtotal IS DISTINCT FROM v_invoice_total OR (SELECT count(*) FROM public.purchase_items WHERE purchase_id=v_purchase)<>v_item_count$m$),
 ($m$SELECT * INTO item FROM public.purchase_items WHERE purchase_id=v_purchase;$m$,
  $m$SELECT * INTO item FROM public.purchase_items WHERE purchase_id=v_purchase AND (v_batch_proof IS NULL OR product_id=v_item);$m$),
 ($m$SELECT * INTO l FROM public.inventory_ledger WHERE reference_type='purchase' AND reference_id=v_purchase;$m$,
  $m$SELECT * INTO l FROM public.inventory_ledger WHERE reference_type='purchase' AND reference_id=v_purchase AND (v_batch_proof IS NULL OR product_id=v_item);$m$),
 ($m$(SELECT count(*) FROM public.inventory_ledger WHERE reference_type='purchase' AND reference_id=v_purchase)<>1$m$,
  $m$(SELECT count(*) FROM public.inventory_ledger WHERE reference_type='purchase' AND reference_id=v_purchase)<>v_item_count$m$),
 ($m$v_ap:=public.resolve_account_key(p_branch,'ap');$m$,
  $m$v_ap:=CASE WHEN v_batch_proof IS NULL THEN public.resolve_account_key(p_branch,'ap') ELSE (v_batch_proof->>'funding_account')::uuid END;$m$),
 ($m$IF v_debit IS DISTINCT FROM v_total OR v_credit IS DISTINCT FROM v_total
 OR v_inventory_debit IS DISTINCT FROM v_total OR v_ap_credit IS DISTINCT FROM v_total OR v_lines IS NULL$m$,
  $m$IF v_debit IS DISTINCT FROM v_invoice_total OR v_credit IS DISTINCT FROM v_invoice_total
 OR v_inventory_debit IS DISTINCT FROM v_invoice_total OR v_ap_credit IS DISTINCT FROM v_invoice_total OR v_lines IS NULL$m$),
 ($m$'physical_count_quantity',NULL,'physical_count_verified',false,'historical_engine_certified',false);$m$,
  $m$'physical_count_quantity',NULL,'physical_count_verified',false,'historical_engine_certified',false)||
 CASE WHEN v_batch_proof IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('batch_purchase_receipt',v_batch_proof) END;$m$)
 )q(anchor,replacement) LOOP
  IF cardinality(string_to_array(d,v.anchor))<>2 THEN RAISE EXCEPTION 'FISCAL_BATCH_SELECTED_READER_SOURCE_DRIFT'; END IF;
  d:=replace(d,v.anchor,v.replacement);
 END LOOP;
 EXECUTE d;
END $batch_reader$;
COMMIT;
