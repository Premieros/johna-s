-- Preserve exact original workday and journal source on every new inert purchase receipt.
BEGIN;
ALTER TABLE private.fiscal_fresh_purchase_receipt ADD COLUMN window_start timestamptz,ADD COLUMN window_end timestamptz,ADD COLUMN original_journal_digest text;
ALTER TABLE private.fiscal_fresh_purchase_receipt ADD CHECK((window_start IS NULL AND window_end IS NULL AND original_journal_digest IS NULL) OR (window_start IS NOT NULL AND window_end IS NOT NULL AND window_start<window_end AND original_journal_digest~'^[0-9a-f]{32}$'));
CREATE FUNCTION private.fiscal_purchase_original_journal_digest(p_journal uuid)
RETURNS text LANGUAGE sql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
 SELECT md5(jsonb_build_array(to_jsonb(j),COALESCE((SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id) FROM public.journal_entry_lines l WHERE l.journal_entry_id=j.id),'[]'::jsonb))::text) FROM public.journal_entries j WHERE j.id=p_journal
$$;
REVOKE ALL ON FUNCTION private.fiscal_purchase_original_journal_digest(uuid) FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION private.fiscal_fresh_purchase_bind_original_window()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE p public.purchases%ROWTYPE;j public.journal_entries%ROWTYPE;ws timestamptz;we timestamptz;
BEGIN
 IF NEW.window_start IS NOT NULL OR NEW.window_end IS NOT NULL OR NEW.original_journal_digest IS NOT NULL THEN RAISE EXCEPTION 'FISCAL_PURCHASE_WINDOW_SERVER_REQUIRED'; END IF;
 IF private.fiscal_stage_current_fixed_date(NEW.organization_id,NEW.branch_id) IS DISTINCT FROM NEW.work_date OR NEW.request->>'date' IS DISTINCT FROM NEW.work_date::text THEN RAISE EXCEPTION 'FISCAL_PURCHASE_DATE_CHANGED'; END IF;
 SELECT s.started_at INTO ws FROM public.business_day_state s WHERE s.branch_id=NEW.branch_id AND s.business_date=NEW.work_date;
 we:=private.business_day_fixed_cutoff(NEW.branch_id,NEW.work_date);
 SELECT * INTO p FROM public.purchases WHERE id=NEW.purchase_id AND branch_id=NEW.branch_id;
 SELECT * INTO j FROM public.journal_entries WHERE id=NEW.journal_id AND branch_id=NEW.branch_id AND reference_type='purchase' AND reference_id=NEW.purchase_id;
 IF ws IS NULL OR we IS NULL OR ws>=we OR p.id IS NULL OR j.id IS NULL OR j.entry_date IS DISTINCT FROM NEW.work_date OR p.created_at IS NULL OR j.created_at IS NULL OR p.created_at<ws OR j.created_at<p.created_at OR j.created_at>=we OR NEW.created_at<j.created_at OR NEW.created_at>=we THEN RAISE EXCEPTION 'FISCAL_PURCHASE_WINDOW_UNVERIFIED'; END IF;
 NEW.original_journal_digest:=private.fiscal_purchase_original_journal_digest(NEW.journal_id);
 IF NEW.original_journal_digest IS NULL THEN RAISE EXCEPTION 'FISCAL_PURCHASE_JOURNAL_UNVERIFIED'; END IF;
 NEW.window_start:=ws;NEW.window_end:=we;RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION private.fiscal_fresh_purchase_bind_original_window() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_fresh_purchase_original_window BEFORE INSERT ON private.fiscal_fresh_purchase_receipt FOR EACH ROW EXECUTE FUNCTION private.fiscal_fresh_purchase_bind_original_window();
DO $single$
DECLARE d text;
BEGIN
 d:=pg_get_functiondef('private.fiscal_execute_fresh_purchase(uuid,uuid,date,uuid,uuid,text,uuid,numeric,numeric)'::regprocedure);
 -- Existing immutable branch-date verification and original source contract stay intact.
 IF cardinality(string_to_array(d,$m$(created_at AT TIME ZONE 'Africa/Cairo')::date=work_date$m$))<>2 THEN RAISE EXCEPTION 'FISCAL_SINGLE_PURCHASE_DATE_SOURCE_DRIFT'; END IF;
 EXECUTE replace(d,$m$(created_at AT TIME ZONE 'Africa/Cairo')::date=work_date$m$,$m$created_at>=(SELECT s.started_at FROM public.business_day_state s WHERE s.branch_id=p_branch AND s.business_date=work_date) AND created_at<private.business_day_fixed_cutoff(p_branch,work_date)$m$);
END $single$;
CREATE OR REPLACE FUNCTION private.fiscal_selected_product_batch_source(p_branch uuid,p_purchase uuid,p_lot uuid,p_cutoff timestamptz,p_through date)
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
 OR j.entry_date IS DISTINCT FROM r.work_date OR r.work_date>p_through
 OR r.window_start IS NULL OR r.window_end IS NULL OR r.original_journal_digest IS DISTINCT FROM private.fiscal_purchase_original_journal_digest(j.id)
 OR p.created_at<r.window_start OR p.created_at>=r.window_end OR j.created_at IS NULL OR j.created_at<p.created_at OR j.created_at>=r.window_end OR j.created_at>=p_cutoff
 OR r.created_at<j.created_at OR r.created_at>=r.window_end OR r.created_at>=p_cutoff
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_BATCH_JOURNAL_UNKNOWN'); END IF;
 SELECT sum(debit),sum(credit),sum(CASE WHEN account_id=inventory THEN debit ELSE 0 END),sum(CASE WHEN account_id=funding THEN credit ELSE 0 END)
 INTO debit_sum,credit_sum,inventory_debit,funding_credit FROM public.journal_entry_lines WHERE journal_entry_id=j.id;
 IF debit_sum IS DISTINCT FROM doc_total OR credit_sum IS DISTINCT FROM doc_total OR inventory_debit IS DISTINCT FROM doc_total OR funding_credit IS DISTINCT FROM doc_total
 OR (SELECT count(*) FROM public.journal_entry_lines WHERE journal_entry_id=j.id)<>2
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_BATCH_JOURNAL_UNKNOWN'); END IF;
 RETURN jsonb_build_object('success',true,'operation_id',r.operation_id,'receipt_digest',md5(to_jsonb(r)::text),'committed_revision',r.committed_revision,'invoice_total',doc_total,'item_count',n,'payment_method',method,'expected_paid',paid,'funding_account',funding,
 'recorded_purchase_proof_only',true,'physical_count_verified',false);
END; $$;
CREATE OR REPLACE FUNCTION private.fiscal_selected_raw_batch_source(p_branch uuid,p_purchase uuid,p_lot uuid,p_cutoff timestamptz,p_through date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_fresh_purchase_receipt%ROWTYPE;p public.purchases%ROWTYPE;j public.journal_entries%ROWTYPE;
 item public.purchase_items%ROWTYPE;l public.inventory_ledger%ROWTYPE;lot public.raw_material_batches%ROWTYPE;price private.raw_approved_price_read_model%ROWTYPE;
 line jsonb;proof jsonb;rid uuid;uid uuid;q numeric;c numeric;total numeric;doc_total numeric;unit_name text;n integer;funding uuid;inventory uuid;
 debit_sum numeric;credit_sum numeric;inventory_debit numeric;funding_credit numeric;method text;paid numeric;
BEGIN
 SELECT * INTO r FROM private.fiscal_fresh_purchase_receipt WHERE branch_id=p_branch AND purchase_id=p_purchase;
 IF NOT FOUND OR jsonb_typeof(r.request->'items') IS DISTINCT FROM 'array' OR jsonb_array_length(r.request->'items') NOT BETWEEN 2 AND 50
 OR jsonb_typeof(r.raw_batch_ids) IS DISTINCT FROM 'array' OR jsonb_typeof(r.raw_price_manifest) IS DISTINCT FROM 'array' OR jsonb_typeof(r.ledger_ids) IS DISTINCT FROM 'array'
 OR NOT r.raw_batch_ids ? p_lot::text OR r.result->>'purchase_id' IS DISTINCT FROM p_purchase::text OR r.result->>'success' IS DISTINCT FROM 'true'
 OR r.request->>'date' IS DISTINCT FROM r.work_date::text OR r.request->>'treasury' IS DISTINCT FROM r.funding_treasury_id::text
 OR NOT EXISTS(SELECT 1 FROM public.branches br WHERE br.id=p_branch AND br.organization_id=r.organization_id AND br.is_active)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_BATCH_RECEIPT_UNKNOWN'); END IF;
 n:=jsonb_array_length(r.request->'items');
 IF jsonb_array_length(r.raw_batch_ids)<>n OR jsonb_array_length(r.raw_price_manifest)<>n OR jsonb_array_length(r.ledger_ids)<>n
 OR (SELECT count(DISTINCT x) FROM jsonb_array_elements_text(r.raw_batch_ids)x)<>n
 OR (SELECT count(DISTINCT x) FROM jsonb_array_elements_text(r.ledger_ids)x)<>n
 OR (SELECT count(DISTINCT x->>'raw_material_id') FROM jsonb_array_elements(r.request->'items')x)<>n
 OR (SELECT count(DISTINCT x->>'raw_material_id') FROM jsonb_array_elements(r.raw_price_manifest)x)<>n
 OR (SELECT count(DISTINCT x->>'ledger_id') FROM jsonb_array_elements(r.raw_price_manifest)x)<>n
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_BATCH_RECEIPT_UNKNOWN'); END IF;
 SELECT * INTO p FROM public.purchases WHERE id=p_purchase AND branch_id=p_branch AND status='completed';
 method:=r.request->>'method';
 IF NOT FOUND OR method NOT IN('cash','credit') OR p.payment_method IS DISTINCT FROM method OR p.supplier_id::text IS DISTINCT FROM r.request->>'supplier'
 OR p.buyer_id IS DISTINCT FROM r.actor_id OR p.warehouse_id::text IS DISTINCT FROM r.request->>'warehouse' OR p.invoice_number IS DISTINCT FROM r.request->>'invoice'
 OR p.created_at IS NULL OR p.created_at>=p_cutoff OR p.returned_amount IS DISTINCT FROM 0 OR p.discount_amount IS DISTINCT FROM 0 OR p.tax_amount IS DISTINCT FROM 0
 OR NOT EXISTS(SELECT 1 FROM public.suppliers s WHERE s.id=p.supplier_id AND s.branch_id=p_branch)
 OR (SELECT count(*) FROM public.purchase_items i WHERE i.purchase_id=p_purchase)<>n
 OR (SELECT count(*) FROM public.raw_material_batches x WHERE x.source_type='purchase' AND x.source_id=p_purchase)<>n
 OR (SELECT count(*) FROM public.inventory_ledger x WHERE x.reference_type='purchase' AND x.reference_id=p_purchase)<>n
 OR EXISTS(SELECT 1 FROM public.raw_fifo_settlements x WHERE r.ledger_ids ? x.receipt_ledger_id::text)
 OR EXISTS(SELECT 1 FROM public.supplier_payment_allocations x WHERE x.purchase_id=p_purchase)
 OR EXISTS(SELECT 1 FROM public.treasury_transactions x WHERE x.reference_type='purchase' AND x.reference_id=p_purchase)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_BATCH_DOCUMENT_UNKNOWN'); END IF;
 doc_total:=0;
 FOR line IN SELECT x FROM jsonb_array_elements(r.request->'items')x LOOP
  IF NOT COALESCE(pg_input_is_valid(line->>'raw_material_id','uuid'),false) OR NOT COALESCE(pg_input_is_valid(line->>'unit_id','uuid'),false)
  OR jsonb_typeof(line->'quantity') IS DISTINCT FROM 'number' OR jsonb_typeof(line->'unit_cost') IS DISTINCT FROM 'number'
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_BATCH_DOCUMENT_UNKNOWN'); END IF;
  rid:=(line->>'raw_material_id')::uuid;uid:=(line->>'unit_id')::uuid;q:=(line->>'quantity')::numeric;c:=(line->>'unit_cost')::numeric;total:=q*c;
  IF q<=0 OR c<=0 OR total<>round(total,2) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_BATCH_DOCUMENT_UNKNOWN'); END IF;
  SELECT COALESCE(u.symbol,u.name) INTO unit_name FROM public.raw_materials m JOIN public.units u ON u.id=m.unit_id
  WHERE m.id=rid AND m.branch_id=p_branch AND u.id=uid;
  IF NOT FOUND OR NULLIF(btrim(unit_name),'') IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_BATCH_UNIT_UNKNOWN'); END IF;
  SELECT * INTO item FROM public.purchase_items i WHERE i.purchase_id=p_purchase AND i.raw_material_id=rid AND i.product_id IS NULL;
  IF NOT FOUND OR (SELECT count(*) FROM public.purchase_items i WHERE i.purchase_id=p_purchase AND i.raw_material_id=rid AND i.product_id IS NULL)<>1
  OR item.unit_name IS DISTINCT FROM unit_name OR item.quantity IS DISTINCT FROM q OR item.unit_cost IS DISTINCT FROM c OR item.total IS DISTINCT FROM total
  OR item.created_at IS NULL OR item.created_at<p.created_at OR item.created_at>=p_cutoff THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_BATCH_DOCUMENT_UNKNOWN'); END IF;
  SELECT * INTO lot FROM public.raw_material_batches x WHERE r.raw_batch_ids ? x.id::text AND x.raw_material_id=rid;
  IF NOT FOUND OR (SELECT count(*) FROM public.raw_material_batches x WHERE r.raw_batch_ids ? x.id::text AND x.raw_material_id=rid)<>1
  OR lot.branch_id IS DISTINCT FROM p_branch OR lot.warehouse_id IS DISTINCT FROM p.warehouse_id OR lot.source_type IS DISTINCT FROM 'purchase' OR lot.source_id IS DISTINCT FROM p_purchase
  OR lot.unit_cost IS DISTINCT FROM c OR lot.quantity IS NULL OR lot.quantity<0 OR lot.quantity>q OR lot.created_at IS NULL OR lot.created_at<p.created_at OR lot.created_at>=p_cutoff
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_BATCH_LOT_UNKNOWN'); END IF;
  SELECT * INTO l FROM public.inventory_ledger x WHERE r.ledger_ids ? x.id::text AND x.raw_material_id=rid;
  IF NOT FOUND OR (SELECT count(*) FROM public.inventory_ledger x WHERE r.ledger_ids ? x.id::text AND x.raw_material_id=rid)<>1
  OR l.branch_id IS DISTINCT FROM p_branch OR l.warehouse_id IS DISTINCT FROM p.warehouse_id OR l.product_id IS NOT NULL OR l.reference_type IS DISTINCT FROM 'purchase' OR l.reference_id IS DISTINCT FROM p_purchase
  OR l.entry_type IS DISTINCT FROM 'purchase' OR l.batch_number IS DISTINCT FROM lot.batch_number OR l.quantity IS DISTINCT FROM q OR l.unit_cost IS DISTINCT FROM c OR l.total_cost IS DISTINCT FROM total
  OR l.created_at IS NULL OR l.created_at<p.created_at OR l.created_at>=p_cutoff
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_BATCH_STOCK_UNKNOWN'); END IF;
  SELECT x INTO proof FROM jsonb_array_elements(r.raw_price_manifest)x WHERE x->>'raw_material_id'=rid::text AND x->>'ledger_id'=l.id::text;
  SELECT * INTO price FROM private.raw_approved_price_read_model WHERE source_kind='inventory_ledger' AND source_id=l.id::text AND raw_material_id=rid AND branch_id=p_branch AND parent_id=p_purchase;
  IF proof IS NULL OR NOT FOUND OR price.unit_cost IS DISTINCT FROM c OR proof->'unit_cost' IS DISTINCT FROM to_jsonb(c)
  OR price.priced_at IS DISTINCT FROM l.created_at OR price.reference_number IS DISTINCT FROM p.invoice_number
  OR proof->>'source_digest' IS DISTINCT FROM md5(to_jsonb(price)::text)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_BATCH_PRICE_UNKNOWN'); END IF;
  doc_total:=doc_total+total;
 END LOOP;
 paid:=CASE WHEN method='cash' THEN doc_total ELSE 0 END;
 IF p.total IS DISTINCT FROM doc_total OR p.subtotal IS DISTINCT FROM doc_total OR p.paid_amount IS DISTINCT FROM paid
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_BATCH_DOCUMENT_UNKNOWN'); END IF;
 inventory:=public.resolve_account_key(p_branch,'inventory_rm');
 IF method='cash' THEN
  SELECT t.account_id INTO funding FROM public.treasury_accounts t JOIN public.chart_of_accounts a ON a.id=t.account_id
  WHERE t.id=r.funding_treasury_id AND t.organization_id=r.organization_id AND t.branch_id=p_branch AND t.scope='branch' AND t.kind='branch_cash' AND t.account_type='cash' AND t.is_primary AND t.is_active
  AND a.id=r.funding_account_id AND a.branch_id=p_branch AND a.code='1000' AND a.account_type='asset' AND a.is_active AND t.account_id=public.resolve_account_key(p_branch,'cash');
 ELSE
  IF r.funding_treasury_id IS NOT NULL OR r.funding_account_id IS NOT NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_BATCH_FUNDING_UNKNOWN'); END IF;
  funding:=public.resolve_account_key(p_branch,'ap');
 END IF;
 IF inventory IS NULL OR funding IS NULL OR inventory=funding
 OR NOT EXISTS(SELECT 1 FROM public.chart_of_accounts a WHERE a.id=inventory AND a.branch_id=p_branch AND a.code='1210' AND a.account_type='asset' AND a.is_active)
 OR (method='credit' AND NOT EXISTS(SELECT 1 FROM public.chart_of_accounts a WHERE a.id=funding AND a.branch_id=p_branch AND a.code='2000' AND a.account_type='liability' AND a.is_active))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_BATCH_FUNDING_UNKNOWN'); END IF;
 SELECT * INTO j FROM public.journal_entries WHERE id=r.journal_id AND reference_type='purchase' AND reference_id=p_purchase AND branch_id=p_branch;
 IF NOT FOUND OR (SELECT count(*) FROM public.journal_entries WHERE reference_type='purchase' AND reference_id=p_purchase)<>1
 OR j.entry_date IS DISTINCT FROM r.work_date OR r.work_date>p_through
 OR r.window_start IS NULL OR r.window_end IS NULL OR r.original_journal_digest IS DISTINCT FROM private.fiscal_purchase_original_journal_digest(j.id)
 OR p.created_at<r.window_start OR p.created_at>=r.window_end OR j.created_at IS NULL OR j.created_at<p.created_at OR j.created_at>=r.window_end OR j.created_at>=p_cutoff
 OR r.created_at<j.created_at OR r.created_at>=r.window_end OR r.created_at>=p_cutoff
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_BATCH_JOURNAL_UNKNOWN'); END IF;
 SELECT sum(debit),sum(credit),sum(CASE WHEN account_id=inventory THEN debit ELSE 0 END),sum(CASE WHEN account_id=funding THEN credit ELSE 0 END)
 INTO debit_sum,credit_sum,inventory_debit,funding_credit FROM public.journal_entry_lines WHERE journal_entry_id=j.id;
 IF debit_sum IS DISTINCT FROM doc_total OR credit_sum IS DISTINCT FROM doc_total OR inventory_debit IS DISTINCT FROM doc_total OR funding_credit IS DISTINCT FROM doc_total
 OR (SELECT count(*) FROM public.journal_entry_lines WHERE journal_entry_id=j.id)<>2
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_BATCH_JOURNAL_UNKNOWN'); END IF;
 RETURN jsonb_build_object('success',true,'operation_id',r.operation_id,'receipt_digest',md5(to_jsonb(r)::text),'committed_revision',r.committed_revision,'invoice_total',doc_total,'item_count',n,'payment_method',method,'expected_paid',paid,'funding_account',funding,
 'recorded_purchase_proof_only',true,'physical_count_verified',false);
END; $$;
CREATE OR REPLACE FUNCTION private.fiscal_selected_mixed_batch_source(p_branch uuid,p_purchase uuid,p_lot uuid,p_kind text,p_cutoff timestamptz,p_through date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_fresh_purchase_receipt%ROWTYPE;p public.purchases%ROWTYPE;j public.journal_entries%ROWTYPE;
 item public.purchase_items%ROWTYPE;l public.inventory_ledger%ROWTYPE;lot public.raw_material_batches%ROWTYPE;price private.raw_approved_price_read_model%ROWTYPE;b public.inventory_batches%ROWTYPE;st public.stock_transactions%ROWTYPE;
 line jsonb;proof jsonb;rid uuid;pid uuid;uid uuid;q numeric;c numeric;total numeric;doc_total numeric;raw_total numeric:=0;product_total numeric:=0;unit_name text;n integer;rn integer;pn integer;funding uuid;inventory uuid;product_inventory uuid;
 debit_sum numeric;credit_sum numeric;inventory_debit numeric;product_debit numeric;funding_credit numeric;method text;paid numeric;
BEGIN
 SELECT * INTO r FROM private.fiscal_fresh_purchase_receipt WHERE branch_id=p_branch AND purchase_id=p_purchase;
 IF NOT FOUND OR jsonb_typeof(r.request->'items') IS DISTINCT FROM 'array' OR jsonb_array_length(r.request->'items') NOT BETWEEN 2 AND 50
 OR jsonb_typeof(r.mixed_raw_batch_ids) IS DISTINCT FROM 'array' OR jsonb_typeof(r.mixed_raw_price_manifest) IS DISTINCT FROM 'array' OR jsonb_typeof(r.ledger_ids) IS DISTINCT FROM 'array'
 OR jsonb_typeof(r.mixed_product_batch_ids) IS DISTINCT FROM 'array' OR jsonb_typeof(r.mixed_product_stock_ids) IS DISTINCT FROM 'array'
 OR p_kind IS NULL OR p_lot IS NULL OR p_kind NOT IN('product','raw') OR (p_kind='product' AND NOT r.mixed_product_batch_ids ? p_lot::text) OR (p_kind='raw' AND NOT r.mixed_raw_batch_ids ? p_lot::text) OR r.result->>'purchase_id' IS DISTINCT FROM p_purchase::text OR r.result->>'success' IS DISTINCT FROM 'true'
 OR r.request->>'date' IS DISTINCT FROM r.work_date::text OR r.request->>'treasury' IS DISTINCT FROM r.funding_treasury_id::text
 OR NOT EXISTS(SELECT 1 FROM public.branches br WHERE br.id=p_branch AND br.organization_id=r.organization_id AND br.is_active)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_BATCH_RECEIPT_UNKNOWN'); END IF;
 n:=jsonb_array_length(r.request->'items');
 SELECT count(*) FILTER(WHERE x ? 'raw_material_id'),count(*) FILTER(WHERE x ? 'product_id') INTO rn,pn FROM jsonb_array_elements(r.request->'items')x;
 IF rn<1 OR pn<1 OR rn+pn<>n OR EXISTS(SELECT 1 FROM jsonb_array_elements(r.request->'items')x WHERE (x ? 'raw_material_id')=(x ? 'product_id'))
 OR jsonb_array_length(r.mixed_raw_batch_ids)<>rn OR jsonb_array_length(r.mixed_raw_price_manifest)<>rn
 OR jsonb_array_length(r.mixed_product_batch_ids)<>pn OR jsonb_array_length(r.mixed_product_stock_ids)<>pn OR jsonb_array_length(r.ledger_ids)<>n
 OR (SELECT count(DISTINCT x) FROM jsonb_array_elements_text(r.mixed_raw_batch_ids)x)<>rn
 OR (SELECT count(DISTINCT x) FROM jsonb_array_elements_text(r.mixed_product_batch_ids)x)<>pn
 OR (SELECT count(DISTINCT x) FROM jsonb_array_elements_text(r.mixed_product_stock_ids)x)<>pn
 OR (SELECT count(DISTINCT x) FROM jsonb_array_elements_text(r.ledger_ids)x)<>n
 OR (SELECT count(DISTINCT x->>'raw_material_id') FROM jsonb_array_elements(r.request->'items')x)<>rn
 OR (SELECT count(DISTINCT x->>'product_id') FROM jsonb_array_elements(r.request->'items')x)<>pn
 OR (SELECT count(DISTINCT x->>'raw_material_id') FROM jsonb_array_elements(r.mixed_raw_price_manifest)x)<>rn
 OR (SELECT count(DISTINCT x->>'ledger_id') FROM jsonb_array_elements(r.mixed_raw_price_manifest)x)<>rn
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_MIXED_BATCH_RECEIPT_UNKNOWN'); END IF;
 SELECT * INTO p FROM public.purchases WHERE id=p_purchase AND branch_id=p_branch AND status='completed';
 method:=r.request->>'method';
 IF NOT FOUND OR method NOT IN('cash','credit') OR p.payment_method IS DISTINCT FROM method OR p.supplier_id::text IS DISTINCT FROM r.request->>'supplier'
 OR p.buyer_id IS DISTINCT FROM r.actor_id OR p.warehouse_id::text IS DISTINCT FROM r.request->>'warehouse' OR p.invoice_number IS DISTINCT FROM r.request->>'invoice'
 OR p.created_at IS NULL OR p.created_at>=p_cutoff OR p.returned_amount IS DISTINCT FROM 0 OR p.discount_amount IS DISTINCT FROM 0 OR p.tax_amount IS DISTINCT FROM 0
 OR NOT EXISTS(SELECT 1 FROM public.suppliers s WHERE s.id=p.supplier_id AND s.branch_id=p_branch)
 OR (SELECT count(*) FROM public.purchase_items i WHERE i.purchase_id=p_purchase)<>n
 OR (SELECT count(*) FROM public.raw_material_batches x WHERE x.source_type='purchase' AND x.source_id=p_purchase)<>rn
 OR (SELECT count(*) FROM public.inventory_batches x WHERE x.source_type='purchase' AND x.source_id=p_purchase)<>pn
 OR (SELECT count(*) FROM public.stock_transactions x WHERE x.reference_type='purchase' AND x.reference_id=p_purchase)<>pn
 OR (SELECT count(*) FROM public.inventory_ledger x WHERE x.reference_type='purchase' AND x.reference_id=p_purchase)<>n
 OR EXISTS(SELECT 1 FROM public.raw_fifo_settlements x WHERE r.ledger_ids ? x.receipt_ledger_id::text)
 OR EXISTS(SELECT 1 FROM public.supplier_payment_allocations x WHERE x.purchase_id=p_purchase)
 OR EXISTS(SELECT 1 FROM public.treasury_transactions x WHERE x.reference_type='purchase' AND x.reference_id=p_purchase)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_BATCH_DOCUMENT_UNKNOWN'); END IF;
 doc_total:=0;
 FOR line IN SELECT x FROM jsonb_array_elements(r.request->'items')x LOOP
  IF line ? 'product_id' THEN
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
  SELECT * INTO b FROM public.inventory_batches x WHERE r.mixed_product_batch_ids ? x.id::text AND x.product_id=pid;
  IF NOT FOUND OR (SELECT count(*) FROM public.inventory_batches x WHERE r.mixed_product_batch_ids ? x.id::text AND x.product_id=pid)<>1
  OR b.branch_id IS DISTINCT FROM p_branch OR b.warehouse_id IS DISTINCT FROM p.warehouse_id OR b.source_type IS DISTINCT FROM 'purchase' OR b.source_id IS DISTINCT FROM p_purchase
  OR b.unit_cost IS DISTINCT FROM c OR b.quantity IS NULL OR b.quantity<0 OR b.quantity>q OR b.created_at IS NULL OR b.created_at<p.created_at OR b.created_at>=p_cutoff
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_BATCH_LOT_UNKNOWN'); END IF;
  SELECT * INTO l FROM public.inventory_ledger x WHERE r.ledger_ids ? x.id::text AND x.product_id=pid;
  SELECT * INTO st FROM public.stock_transactions x WHERE r.mixed_product_stock_ids ? x.id::text AND x.product_id=pid;
  IF l.id IS NULL OR st.id IS NULL OR (SELECT count(*) FROM public.inventory_ledger x WHERE r.ledger_ids ? x.id::text AND x.product_id=pid)<>1
  OR (SELECT count(*) FROM public.stock_transactions x WHERE r.mixed_product_stock_ids ? x.id::text AND x.product_id=pid)<>1
  OR l.branch_id IS DISTINCT FROM p_branch OR l.warehouse_id IS DISTINCT FROM p.warehouse_id OR l.raw_material_id IS NOT NULL OR l.reference_type IS DISTINCT FROM 'purchase' OR l.reference_id IS DISTINCT FROM p_purchase
  OR l.entry_type IS DISTINCT FROM 'purchase' OR l.batch_number IS DISTINCT FROM b.batch_number OR l.quantity IS DISTINCT FROM q OR l.unit_cost IS DISTINCT FROM c OR l.total_cost IS DISTINCT FROM total
  OR l.created_at IS NULL OR l.created_at<p.created_at OR l.created_at>=p_cutoff OR l.before_qty IS NULL OR l.after_qty IS NULL OR l.before_qty+q IS DISTINCT FROM l.after_qty
  OR st.branch_id IS DISTINCT FROM p_branch OR st.warehouse_id IS DISTINCT FROM p.warehouse_id OR st.reference_type IS DISTINCT FROM 'purchase' OR st.reference_id IS DISTINCT FROM p_purchase
  OR st.transaction_type IS DISTINCT FROM 'purchase' OR st.component_flow IS DISTINCT FROM false OR st.quantity IS DISTINCT FROM q OR st.unit_cost IS DISTINCT FROM c
  OR st.before_quantity IS DISTINCT FROM l.before_qty OR st.after_quantity IS DISTINCT FROM l.after_qty OR st.created_at IS NULL OR st.created_at<p.created_at OR st.created_at>=p_cutoff
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_BATCH_STOCK_UNKNOWN'); END IF;
  product_total:=product_total+total;
  ELSE
  IF NOT COALESCE(pg_input_is_valid(line->>'raw_material_id','uuid'),false) OR NOT COALESCE(pg_input_is_valid(line->>'unit_id','uuid'),false)
  OR jsonb_typeof(line->'quantity') IS DISTINCT FROM 'number' OR jsonb_typeof(line->'unit_cost') IS DISTINCT FROM 'number'
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_BATCH_DOCUMENT_UNKNOWN'); END IF;
  rid:=(line->>'raw_material_id')::uuid;uid:=(line->>'unit_id')::uuid;q:=(line->>'quantity')::numeric;c:=(line->>'unit_cost')::numeric;total:=q*c;
  IF q<=0 OR c<=0 OR total<>round(total,2) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_BATCH_DOCUMENT_UNKNOWN'); END IF;
  SELECT COALESCE(u.symbol,u.name) INTO unit_name FROM public.raw_materials m JOIN public.units u ON u.id=m.unit_id
  WHERE m.id=rid AND m.branch_id=p_branch AND u.id=uid;
  IF NOT FOUND OR NULLIF(btrim(unit_name),'') IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_BATCH_UNIT_UNKNOWN'); END IF;
  SELECT * INTO item FROM public.purchase_items i WHERE i.purchase_id=p_purchase AND i.raw_material_id=rid AND i.product_id IS NULL;
  IF NOT FOUND OR (SELECT count(*) FROM public.purchase_items i WHERE i.purchase_id=p_purchase AND i.raw_material_id=rid AND i.product_id IS NULL)<>1
  OR item.unit_name IS DISTINCT FROM unit_name OR item.quantity IS DISTINCT FROM q OR item.unit_cost IS DISTINCT FROM c OR item.total IS DISTINCT FROM total
  OR item.created_at IS NULL OR item.created_at<p.created_at OR item.created_at>=p_cutoff THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_BATCH_DOCUMENT_UNKNOWN'); END IF;
  SELECT * INTO lot FROM public.raw_material_batches x WHERE r.mixed_raw_batch_ids ? x.id::text AND x.raw_material_id=rid;
  IF NOT FOUND OR (SELECT count(*) FROM public.raw_material_batches x WHERE r.mixed_raw_batch_ids ? x.id::text AND x.raw_material_id=rid)<>1
  OR lot.branch_id IS DISTINCT FROM p_branch OR lot.warehouse_id IS DISTINCT FROM p.warehouse_id OR lot.source_type IS DISTINCT FROM 'purchase' OR lot.source_id IS DISTINCT FROM p_purchase
  OR lot.unit_cost IS DISTINCT FROM c OR lot.quantity IS NULL OR lot.quantity<0 OR lot.quantity>q OR lot.created_at IS NULL OR lot.created_at<p.created_at OR lot.created_at>=p_cutoff
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_BATCH_LOT_UNKNOWN'); END IF;
  SELECT * INTO l FROM public.inventory_ledger x WHERE r.ledger_ids ? x.id::text AND x.raw_material_id=rid;
  IF NOT FOUND OR (SELECT count(*) FROM public.inventory_ledger x WHERE r.ledger_ids ? x.id::text AND x.raw_material_id=rid)<>1
  OR l.branch_id IS DISTINCT FROM p_branch OR l.warehouse_id IS DISTINCT FROM p.warehouse_id OR l.product_id IS NOT NULL OR l.reference_type IS DISTINCT FROM 'purchase' OR l.reference_id IS DISTINCT FROM p_purchase
  OR l.entry_type IS DISTINCT FROM 'purchase' OR l.batch_number IS DISTINCT FROM lot.batch_number OR l.quantity IS DISTINCT FROM q OR l.unit_cost IS DISTINCT FROM c OR l.total_cost IS DISTINCT FROM total
  OR l.created_at IS NULL OR l.created_at<p.created_at OR l.created_at>=p_cutoff
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_BATCH_STOCK_UNKNOWN'); END IF;
  SELECT x INTO proof FROM jsonb_array_elements(r.mixed_raw_price_manifest)x WHERE x->>'raw_material_id'=rid::text AND x->>'ledger_id'=l.id::text;
  SELECT * INTO price FROM private.raw_approved_price_read_model WHERE source_kind='inventory_ledger' AND source_id=l.id::text AND raw_material_id=rid AND branch_id=p_branch AND parent_id=p_purchase;
  IF proof IS NULL OR NOT FOUND OR price.unit_cost IS DISTINCT FROM c OR proof->'unit_cost' IS DISTINCT FROM to_jsonb(c)
  OR price.priced_at IS DISTINCT FROM l.created_at OR price.reference_number IS DISTINCT FROM p.invoice_number
  OR proof->>'source_digest' IS DISTINCT FROM md5(to_jsonb(price)::text)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_BATCH_PRICE_UNKNOWN'); END IF;
  raw_total:=raw_total+total;
  END IF;
  doc_total:=doc_total+total;
 END LOOP;
 paid:=CASE WHEN method='cash' THEN doc_total ELSE 0 END;
 IF p.total IS DISTINCT FROM doc_total OR p.subtotal IS DISTINCT FROM doc_total OR p.paid_amount IS DISTINCT FROM paid
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_BATCH_DOCUMENT_UNKNOWN'); END IF;
 inventory:=public.resolve_account_key(p_branch,'inventory_rm');product_inventory:=public.resolve_account_key(p_branch,'inventory_fg');
 IF method='cash' THEN
  SELECT t.account_id INTO funding FROM public.treasury_accounts t JOIN public.chart_of_accounts a ON a.id=t.account_id
  WHERE t.id=r.funding_treasury_id AND t.organization_id=r.organization_id AND t.branch_id=p_branch AND t.scope='branch' AND t.kind='branch_cash' AND t.account_type='cash' AND t.is_primary AND t.is_active
  AND a.id=r.funding_account_id AND a.branch_id=p_branch AND a.code='1000' AND a.account_type='asset' AND a.is_active AND t.account_id=public.resolve_account_key(p_branch,'cash');
 ELSE
  IF r.funding_treasury_id IS NOT NULL OR r.funding_account_id IS NOT NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_BATCH_FUNDING_UNKNOWN'); END IF;
  funding:=public.resolve_account_key(p_branch,'ap');
 END IF;
 IF inventory IS NULL OR product_inventory IS NULL OR funding IS NULL OR inventory=funding OR product_inventory=funding OR inventory=product_inventory
 OR NOT EXISTS(SELECT 1 FROM public.chart_of_accounts a WHERE a.id=product_inventory AND a.branch_id=p_branch AND a.code='1200' AND a.account_type='asset' AND a.is_active)
 OR NOT EXISTS(SELECT 1 FROM public.chart_of_accounts a WHERE a.id=inventory AND a.branch_id=p_branch AND a.code='1210' AND a.account_type='asset' AND a.is_active)
 OR (method='credit' AND NOT EXISTS(SELECT 1 FROM public.chart_of_accounts a WHERE a.id=funding AND a.branch_id=p_branch AND a.code='2000' AND a.account_type='liability' AND a.is_active))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_BATCH_FUNDING_UNKNOWN'); END IF;
 SELECT * INTO j FROM public.journal_entries WHERE id=r.journal_id AND reference_type='purchase' AND reference_id=p_purchase AND branch_id=p_branch;
 IF NOT FOUND OR (SELECT count(*) FROM public.journal_entries WHERE reference_type='purchase' AND reference_id=p_purchase)<>1
 OR j.entry_date IS DISTINCT FROM r.work_date OR r.work_date>p_through
 OR r.window_start IS NULL OR r.window_end IS NULL OR r.original_journal_digest IS DISTINCT FROM private.fiscal_purchase_original_journal_digest(j.id)
 OR p.created_at<r.window_start OR p.created_at>=r.window_end OR j.created_at IS NULL OR j.created_at<p.created_at OR j.created_at>=r.window_end OR j.created_at>=p_cutoff
 OR r.created_at<j.created_at OR r.created_at>=r.window_end OR r.created_at>=p_cutoff
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_BATCH_JOURNAL_UNKNOWN'); END IF;
 SELECT sum(debit),sum(credit),sum(CASE WHEN account_id=inventory THEN debit ELSE 0 END),sum(CASE WHEN account_id=product_inventory THEN debit ELSE 0 END),sum(CASE WHEN account_id=funding THEN credit ELSE 0 END)
 INTO debit_sum,credit_sum,inventory_debit,product_debit,funding_credit FROM public.journal_entry_lines WHERE journal_entry_id=j.id;
 IF debit_sum IS DISTINCT FROM doc_total OR credit_sum IS DISTINCT FROM doc_total OR inventory_debit IS DISTINCT FROM raw_total OR product_debit IS DISTINCT FROM product_total OR funding_credit IS DISTINCT FROM doc_total
 OR (SELECT count(*) FROM public.journal_entry_lines WHERE journal_entry_id=j.id)<>3
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_RAW_BATCH_JOURNAL_UNKNOWN'); END IF;
 RETURN jsonb_build_object('success',true,'operation_id',r.operation_id,'receipt_digest',md5(to_jsonb(r)::text),'committed_revision',r.committed_revision,'invoice_total',doc_total,'selected_category_total',CASE WHEN p_kind='product' THEN product_total ELSE raw_total END,'mixed_purchase',true,'item_count',n,'payment_method',method,'expected_paid',paid,'funding_account',funding,
 'recorded_purchase_proof_only',true,'physical_count_verified',false);
END; $$;
COMMIT;
