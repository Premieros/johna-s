-- Exact mixed raw + ready-product invoice, one immutable source and one funding posting.
-- Existing pure receipts and no-receipt operation remain unchanged. Dormant stage only.
BEGIN;
CREATE FUNCTION private.fiscal_fresh_mixed_batch_ready(p_org uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$;
ALTER TABLE private.fiscal_fresh_purchase_receipt ADD COLUMN mixed_raw_batch_ids jsonb, ADD COLUMN mixed_raw_price_manifest jsonb,
 ADD COLUMN mixed_product_batch_ids jsonb, ADD COLUMN mixed_product_stock_ids jsonb,
 ADD CONSTRAINT fiscal_mixed_batch_receipt_shape CHECK(
  (mixed_raw_batch_ids IS NULL AND mixed_raw_price_manifest IS NULL AND mixed_product_batch_ids IS NULL AND mixed_product_stock_ids IS NULL)
  OR (raw_batch_ids IS NULL AND raw_price_manifest IS NULL AND product_batch_ids IS NULL AND product_stock_transaction_ids IS NULL
   AND mixed_raw_batch_ids IS NOT NULL AND mixed_raw_price_manifest IS NOT NULL AND mixed_product_batch_ids IS NOT NULL AND mixed_product_stock_ids IS NOT NULL
   AND jsonb_typeof(mixed_raw_batch_ids)='array' AND jsonb_typeof(mixed_raw_price_manifest)='array'
   AND jsonb_typeof(mixed_product_batch_ids)='array' AND jsonb_typeof(mixed_product_stock_ids)='array'
   AND jsonb_array_length(mixed_raw_batch_ids)=jsonb_array_length(mixed_raw_price_manifest)
   AND jsonb_array_length(mixed_product_batch_ids)=jsonb_array_length(mixed_product_stock_ids)
   AND jsonb_array_length(mixed_raw_batch_ids)>0 AND jsonb_array_length(mixed_product_batch_ids)>0
   AND jsonb_array_length(mixed_raw_batch_ids)+jsonb_array_length(mixed_product_batch_ids) BETWEEN 2 AND 50));
CREATE FUNCTION private.fiscal_execute_fresh_mixed_batch(p_operation uuid,p_branch uuid,p_date date,p_supplier uuid,p_warehouse uuid,p_treasury uuid,p_invoice text,p_items jsonb,p_payment text)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE actor uuid:=auth.uid(); org uuid; locked jsonb; work_date date; req jsonb; normalized jsonb; prepared jsonb:='[]'::jsonb; leaf_items jsonb:='[]'::jsonb;
 old private.fiscal_fresh_purchase_receipt%ROWTYPE; amount numeric; resolved_unit_name text; line jsonb; p_raw uuid;p_product uuid;p_unit uuid;p_quantity numeric;p_unit_cost numeric;line_total numeric;
 outcome jsonb; pid uuid; jid uuid; journal_ids uuid[]; ledger_ids jsonb; revision bigint; affected integer; item_count integer;raw_count integer;product_count integer;raw_total numeric;product_total numeric;
 net numeric; funding_credit numeric; inventory numeric; cash_account uuid; counterpart uuid; inventory_account uuid;product_inventory_account uuid;product_inventory numeric; started timestamptz; cutoff timestamptz;
 prior_qty numeric; branch_prior numeric; prior_batch_digest text; raw_batch_ids jsonb;product_batch_ids jsonb;stock_ids jsonb; projected_paid numeric;expected_cost numeric;
 actual_ledger public.inventory_ledger%ROWTYPE; price private.raw_approved_price_read_model%ROWTYPE;price_sources jsonb:='[]'::jsonb;
BEGIN
 IF actor IS NULL OR NOT EXISTS(SELECT 1 FROM public.users u WHERE u.id=actor AND u.is_active)
 OR NOT public.can_permission('purchases.manage') THEN RETURN jsonb_build_object('success',false,'error','NOT_ALLOWED'); END IF;
 IF p_branch IS NULL OR NOT public.user_may_access_branch(p_branch) THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
 SELECT b.organization_id INTO org FROM public.branches b JOIN public.organizations o ON o.id=b.organization_id
  WHERE b.id=p_branch AND b.is_active AND o.is_active;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN'); END IF;
 IF NOT private.fiscal_stage_ready(org) OR NOT private.fiscal_fresh_mixed_batch_ready(org)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FRESH_MIXED_BATCH_NOT_READY'); END IF;

 IF p_operation IS NULL OR p_date IS NULL OR p_invoice IS NULL OR btrim(p_invoice)='' OR length(p_invoice)>100
 OR p_payment IS NULL OR p_payment NOT IN('cash','credit') OR (p_payment='cash') IS DISTINCT FROM (p_treasury IS NOT NULL)
 OR jsonb_typeof(p_items) IS DISTINCT FROM 'array' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PURCHASE_INPUT_UNSUPPORTED'); END IF;
 item_count:=jsonb_array_length(p_items);
 IF item_count NOT BETWEEN 2 AND 50 OR EXISTS(SELECT 1 FROM jsonb_array_elements(p_items)x WHERE jsonb_typeof(x) IS DISTINCT FROM 'object')
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PURCHASE_INPUT_UNSUPPORTED'); END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_items)x WHERE
 ((SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(x)k) IS DISTINCT FROM ARRAY['quantity','raw_material_id','unit_cost','unit_id']::text[]
  AND (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(x)k) IS DISTINCT FROM ARRAY['product_id','quantity','unit_cost','unit_id']::text[])
 OR NOT COALESCE(pg_input_is_valid(COALESCE(x->>'raw_material_id',x->>'product_id'),'uuid'),false) OR NOT COALESCE(pg_input_is_valid(x->>'unit_id','uuid'),false)
 OR jsonb_typeof(x->'unit_id') IS DISTINCT FROM 'string' OR jsonb_typeof(COALESCE(x->'raw_material_id',x->'product_id')) IS DISTINCT FROM 'string'
 OR jsonb_typeof(x->'quantity') IS DISTINCT FROM 'number' OR jsonb_typeof(x->'unit_cost') IS DISTINCT FROM 'number')
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PURCHASE_INPUT_UNSUPPORTED'); END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_items)x WHERE (x->>'quantity')::numeric<=0 OR (x->>'quantity')::numeric>1000000
 OR (x->>'quantity')::numeric<>round((x->>'quantity')::numeric,4) OR (x->>'unit_cost')::numeric<=0 OR (x->>'unit_cost')::numeric>1000000
 OR (x->>'unit_cost')::numeric<>round((x->>'unit_cost')::numeric,2)
 OR (x->>'quantity')::numeric*(x->>'unit_cost')::numeric<>round((x->>'quantity')::numeric*(x->>'unit_cost')::numeric,2))
 OR (SELECT count(DISTINCT (CASE WHEN x ? 'raw_material_id' THEN 'raw:'||(x->>'raw_material_id')::uuid::text ELSE 'product:'||(x->>'product_id')::uuid::text END)) FROM jsonb_array_elements(p_items)x)<>item_count
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PURCHASE_INPUT_UNSUPPORTED'); END IF;
 SELECT jsonb_agg(jsonb_build_object(CASE WHEN x ? 'raw_material_id' THEN 'raw_material_id' ELSE 'product_id' END,COALESCE(x->>'raw_material_id',x->>'product_id')::uuid,'unit_id',(x->>'unit_id')::uuid,'quantity',(x->>'quantity')::numeric,'unit_cost',(x->>'unit_cost')::numeric) ORDER BY x ? 'raw_material_id',COALESCE(x->>'raw_material_id',x->>'product_id')::uuid),
 sum((x->>'quantity')::numeric*(x->>'unit_cost')::numeric),count(*) FILTER(WHERE x ? 'raw_material_id'),count(*) FILTER(WHERE x ? 'product_id'),
 sum((x->>'quantity')::numeric*(x->>'unit_cost')::numeric) FILTER(WHERE x ? 'raw_material_id'),sum((x->>'quantity')::numeric*(x->>'unit_cost')::numeric) FILTER(WHERE x ? 'product_id')
 INTO normalized,amount,raw_count,product_count,raw_total,product_total FROM jsonb_array_elements(p_items)x;
 IF raw_count<1 OR product_count<1 OR amount<=0 OR amount>=10000000000 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PURCHASE_INPUT_UNSUPPORTED'); END IF;
 projected_paid:=CASE WHEN p_payment='cash' THEN amount ELSE 0 END;
 req:=jsonb_build_object('date',p_date,'supplier',p_supplier,'warehouse',p_warehouse,'invoice',p_invoice,'items',normalized,'method',p_payment,'treasury',p_treasury);
 locked:=private.fiscal_scope_revisions(org,ARRAY[p_branch]);
 IF locked IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN'); END IF;
 PERFORM 1 FROM public.branch_settings WHERE branch_id=p_branch FOR SHARE;
 PERFORM 1 FROM public.business_day_state WHERE branch_id=p_branch FOR SHARE;
 work_date:=private.fiscal_stage_current_fixed_date(org,p_branch);
 IF work_date IS NULL OR work_date IS DISTINCT FROM CURRENT_DATE OR work_date IS DISTINCT FROM p_date
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PURCHASE_DATE_UNVERIFIED'); END IF;
 PERFORM private.fiscal_assert_open_date(org,p_branch,work_date);
 SELECT s.started_at INTO started FROM public.business_day_state s WHERE s.branch_id=p_branch AND s.business_date=work_date;
 cutoff:=private.business_day_fixed_cutoff(p_branch,work_date);
 IF started IS NULL OR cutoff IS NULL OR now()<started OR now()>=cutoff THEN
 RETURN jsonb_build_object('success',false,'error','FISCAL_PURCHASE_DATE_UNVERIFIED'); END IF;
 IF NOT public.user_may_access_branch(p_branch) OR NOT public.can_permission('purchases.manage')
 OR NOT EXISTS(SELECT 1 FROM public.users u WHERE u.id=actor AND u.is_active)
 OR NOT EXISTS(SELECT 1 FROM public.branches b JOIN public.organizations o ON o.id=b.organization_id
 WHERE b.id=p_branch AND b.organization_id=org AND b.is_active AND o.is_active)
 OR NOT private.fiscal_stage_ready(org) OR NOT private.fiscal_fresh_mixed_batch_ready(org)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_CHANGED'); END IF;
 SELECT * INTO old FROM private.fiscal_fresh_purchase_receipt WHERE operation_id=p_operation;
 IF FOUND THEN
 IF old.actor_id=actor AND old.organization_id=org AND old.branch_id=p_branch AND old.request=req AND old.funding_treasury_id IS NOT DISTINCT FROM p_treasury THEN
 RETURN jsonb_build_object('success',true,'replay',true,'operation_id',p_operation,'purchase_id',old.purchase_id,'journal_id',old.journal_id,
 'ledger_ids',old.ledger_ids,'committed_revision',old.committed_revision,'result',old.result,'funding_treasury_id',old.funding_treasury_id,'funding_account_id',old.funding_account_id,'raw_batch_ids',old.mixed_raw_batch_ids,'product_batch_ids',old.mixed_product_batch_ids,'stock_transaction_ids',old.mixed_product_stock_ids); END IF;
 RETURN jsonb_build_object('success',false,'error','FISCAL_PURCHASE_OPERATION_CONFLICT'); END IF;

 -- Exact selected active same-branch primary cash source; never infer bank, main, or fallback.
 IF p_payment='cash' THEN
 SELECT t.account_id INTO cash_account FROM public.treasury_accounts t JOIN public.chart_of_accounts a ON a.id=t.account_id
 JOIN public.account_mappings m ON m.account_id=a.id AND m.branch_id=p_branch AND m.semantic_key='cash'
 WHERE t.id=p_treasury AND t.branch_id=p_branch AND t.organization_id=org AND t.scope='branch'
 AND t.kind='branch_cash' AND t.account_type='cash' AND t.is_primary AND t.is_active
 AND a.branch_id=p_branch AND a.code='1000' AND a.is_active AND a.account_type='asset'
 FOR UPDATE OF t FOR SHARE OF a,m;
 IF NOT FOUND OR cash_account IS DISTINCT FROM public.resolve_account_key(p_branch,'cash')
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_CASH_FUNDING_SOURCE_UNVERIFIED'); END IF;
 counterpart:=cash_account;
 ELSE counterpart:=public.resolve_account_key(p_branch,'ap'); END IF;
 inventory_account:=public.resolve_account_key(p_branch,'inventory_rm');
 PERFORM 1 FROM public.chart_of_accounts a JOIN public.account_mappings m ON m.account_id=a.id
 WHERE a.id=inventory_account AND a.branch_id=p_branch AND a.is_active AND a.code='1210' AND a.account_type='asset'
 AND m.branch_id=p_branch AND m.semantic_key='inventory_rm' FOR SHARE OF a,m;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_PURCHASE_ACCOUNT_UNVERIFIED'); END IF;
 product_inventory_account:=public.resolve_account_key(p_branch,'inventory_fg');
 PERFORM 1 FROM public.chart_of_accounts a JOIN public.account_mappings m ON m.account_id=a.id
 WHERE a.id=product_inventory_account AND a.branch_id=p_branch AND a.is_active AND a.code='1200' AND a.account_type='asset'
 AND m.branch_id=p_branch AND m.semantic_key='inventory_fg' FOR SHARE OF a,m;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_PURCHASE_ACCOUNT_UNVERIFIED'); END IF;
 IF p_payment='credit' THEN
 PERFORM 1 FROM public.chart_of_accounts a JOIN public.account_mappings m ON m.account_id=a.id
 WHERE a.id=counterpart AND a.branch_id=p_branch AND a.is_active AND a.code='2000' AND a.account_type='liability'
 AND m.branch_id=p_branch AND m.semantic_key='ap' FOR SHARE OF a,m;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_PURCHASE_ACCOUNT_UNVERIFIED'); END IF;
 END IF;
 IF counterpart IS NULL OR inventory_account IS NULL OR product_inventory_account IS NULL OR counterpart=inventory_account OR counterpart=product_inventory_account OR inventory_account=product_inventory_account THEN
 RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_PURCHASE_ACCOUNT_UNVERIFIED'); END IF;
 IF EXISTS(SELECT 1 FROM public.purchases WHERE branch_id=p_branch AND invoice_number=p_invoice)
 OR EXISTS(SELECT 1 FROM public.supplier_payments sp WHERE sp.supplier_id=p_supplier AND sp.branch_id=p_branch
 AND sp.allocation_mode='managed' AND round(sp.amount-public._supplier_payment_net_allocated(sp.id),2)>0)
 OR NOT EXISTS(SELECT 1 FROM public.suppliers WHERE id=p_supplier AND branch_id=p_branch)
 OR NOT EXISTS(SELECT 1 FROM public.warehouses WHERE id=p_warehouse AND branch_id=p_branch AND is_active)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PURCHASE_SOURCE_UNSUPPORTED'); END IF;


 FOR line IN SELECT x FROM jsonb_array_elements(normalized)x LOOP
  IF line ? 'product_id' THEN
  p_product:=(line->>'product_id')::uuid;p_unit:=(line->>'unit_id')::uuid;p_quantity:=(line->>'quantity')::numeric;p_unit_cost:=(line->>'unit_cost')::numeric;
  SELECT u.unit_name INTO resolved_unit_name FROM public.products p JOIN public.product_units u ON u.product_id=p.id
  WHERE p.id=p_product AND p.branch_id=p_branch AND p.is_active AND p.product_type='ready'
  AND u.id=p_unit AND u.is_base AND u.conversion_factor=1 FOR UPDATE OF p FOR SHARE OF u;
  IF NOT FOUND OR NULLIF(btrim(resolved_unit_name),'') IS NULL OR (SELECT count(*) FROM public.product_units WHERE product_id=p_product AND is_base)<>1
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_BASE_UNIT_UNVERIFIED'); END IF;
  IF EXISTS(SELECT 1 FROM public.inventory WHERE product_id=p_product AND branch_id IS DISTINCT FROM p_branch)
  OR EXISTS(SELECT 1 FROM public.inventory_batches WHERE product_id=p_product AND branch_id IS DISTINCT FROM p_branch)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_STOCK_SCOPE_UNVERIFIED'); END IF;
  PERFORM 1 FROM public.inventory WHERE product_id=p_product AND warehouse_id=p_warehouse FOR UPDATE;
  PERFORM 1 FROM public.inventory_batches WHERE product_id=p_product ORDER BY id FOR UPDATE;
  SELECT COALESCE(sum(quantity),0) INTO prior_qty FROM public.inventory WHERE product_id=p_product AND warehouse_id=p_warehouse AND branch_id=p_branch;
  IF prior_qty<0 OR prior_qty IS DISTINCT FROM (SELECT COALESCE(sum(quantity),0) FROM public.inventory_batches WHERE product_id=p_product AND warehouse_id=p_warehouse AND branch_id=p_branch)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_STOCK_SCOPE_UNVERIFIED'); END IF;
  SELECT md5(COALESCE(jsonb_agg(to_jsonb(b) ORDER BY b.id)::text,'[]')) INTO prior_batch_digest FROM public.inventory_batches b WHERE b.product_id=p_product;
  prepared:=prepared||jsonb_build_array(line||jsonb_build_object('unit_name',resolved_unit_name,'prior_qty',prior_qty,'prior_batch_digest',prior_batch_digest));
  leaf_items:=leaf_items||jsonb_build_array(jsonb_build_object('product_id',p_product,'unit_name',resolved_unit_name,'quantity',p_quantity,'unit_cost',p_unit_cost));
  ELSE
  p_raw:=(line->>'raw_material_id')::uuid;p_unit:=(line->>'unit_id')::uuid;p_quantity:=(line->>'quantity')::numeric;p_unit_cost:=(line->>'unit_cost')::numeric;
  SELECT COALESCE(u.symbol,u.name) INTO resolved_unit_name FROM public.raw_materials m JOIN public.units u ON u.id=m.unit_id
   WHERE m.id=p_raw AND m.branch_id=p_branch AND m.is_active AND m.unit_id=p_unit AND u.is_active FOR UPDATE OF m FOR SHARE OF u;
  IF NOT FOUND OR NULLIF(btrim(resolved_unit_name),'') IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_PURCHASE_UNIT_UNVERIFIED'); END IF;
  IF EXISTS(SELECT 1 FROM public.raw_fifo_debts d WHERE d.raw_material_id=p_raw AND d.branch_id=p_branch AND d.settled_quantity<d.debt_quantity)
  OR EXISTS(SELECT 1 FROM public.raw_material_inventory i WHERE i.raw_material_id=p_raw AND i.branch_id IS DISTINCT FROM p_branch)
  OR EXISTS(SELECT 1 FROM public.raw_material_warehouse_inventory i LEFT JOIN public.warehouses w ON w.id=i.warehouse_id AND w.branch_id=p_branch
   WHERE i.raw_material_id=p_raw AND (i.branch_id IS DISTINCT FROM p_branch OR w.id IS NULL OR i.quantity<0))
  OR EXISTS(SELECT 1 FROM public.raw_material_batches b LEFT JOIN public.warehouses w ON w.id=b.warehouse_id AND w.branch_id=p_branch
   WHERE b.raw_material_id=p_raw AND (b.branch_id IS DISTINCT FROM p_branch OR w.id IS NULL OR b.quantity<0))
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_PURCHASE_SCOPE_OR_DEBT_UNVERIFIED'); END IF;
  PERFORM 1 FROM public.raw_material_inventory WHERE raw_material_id=p_raw AND branch_id=p_branch FOR UPDATE;
  -- Warehouse quantities are a grouped view of raw_material_batches; lock the canonical base rows below, never the aggregate view.
  PERFORM 1 FROM public.raw_material_batches WHERE raw_material_id=p_raw AND branch_id=p_branch ORDER BY id FOR UPDATE;
  SELECT COALESCE(sum(quantity),0) INTO prior_qty FROM public.raw_material_warehouse_inventory WHERE raw_material_id=p_raw AND warehouse_id=p_warehouse AND branch_id=p_branch;
  SELECT COALESCE(sum(quantity),0) INTO branch_prior FROM public.raw_material_inventory WHERE raw_material_id=p_raw AND branch_id=p_branch;
  IF prior_qty<0 OR branch_prior<0 OR prior_qty IS DISTINCT FROM(SELECT COALESCE(sum(quantity),0) FROM public.raw_material_batches WHERE raw_material_id=p_raw AND branch_id=p_branch AND warehouse_id=p_warehouse)
  OR branch_prior IS DISTINCT FROM(SELECT COALESCE(sum(quantity),0) FROM public.raw_material_warehouse_inventory WHERE raw_material_id=p_raw AND branch_id=p_branch)
  OR branch_prior IS DISTINCT FROM(SELECT COALESCE(sum(quantity),0) FROM public.raw_material_batches WHERE raw_material_id=p_raw AND branch_id=p_branch)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_PURCHASE_SCOPE_OR_DEBT_UNVERIFIED'); END IF;
  SELECT md5(COALESCE(jsonb_agg(to_jsonb(b) ORDER BY b.id)::text,'[]')) INTO prior_batch_digest FROM public.raw_material_batches b WHERE b.raw_material_id=p_raw AND b.branch_id=p_branch;
  prepared:=prepared||jsonb_build_array(line||jsonb_build_object('unit_name',resolved_unit_name,'prior_qty',prior_qty,'branch_prior',branch_prior,'prior_batch_digest',prior_batch_digest));
  leaf_items:=leaf_items||jsonb_build_array(jsonb_build_object('raw_material_id',p_raw,'unit_name',resolved_unit_name,'quantity',p_quantity,'unit_cost',p_unit_cost));
  END IF;
 END LOOP;
 IF NOT private.fiscal_fresh_purchase_source_current() OR position('CURRENT_DATE' IN pg_get_functiondef('public._post_journal_entry(uuid,text,uuid,text,text,jsonb)'::regprocedure))=0
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PURCHASE_CANONICAL_SOURCE_DRIFT'); END IF;
 outcome:=private.fiscal_fresh_purchase_leaf(p_invoice,p_supplier,p_branch,p_warehouse,amount,0,0,amount,projected_paid,p_payment,'completed',NULL,leaf_items);
 IF outcome->>'success' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'FISCAL_PURCHASE_CANONICAL_FAILURE:%',outcome->>'error'; END IF;
 pid:=(outcome->>'purchase_id')::uuid;
 IF NOT EXISTS(SELECT 1 FROM public.purchases p WHERE id=pid AND branch_id=p_branch AND warehouse_id=p_warehouse
 AND supplier_id=p_supplier AND invoice_number=p_invoice AND buyer_id=actor AND total=amount AND paid_amount=projected_paid AND COALESCE(returned_amount,0)=0
 AND payment_method=p_payment AND status='completed' AND created_at>=started AND created_at<cutoff)
 OR (SELECT count(*) FROM public.purchase_items WHERE purchase_id=pid)<>item_count
 OR EXISTS(SELECT 1 FROM public.purchase_items WHERE purchase_id=pid AND ((product_id IS NULL)=(raw_material_id IS NULL)))
 THEN RAISE EXCEPTION 'FISCAL_PURCHASE_DOCUMENT_UNVERIFIED'; END IF;
 SELECT array_agg(j.id ORDER BY j.id) INTO journal_ids FROM public.journal_entries j
 WHERE j.branch_id=p_branch AND j.reference_type='purchase' AND j.reference_id=pid;
 IF cardinality(journal_ids) IS DISTINCT FROM 1 THEN RAISE EXCEPTION 'FISCAL_PURCHASE_JOURNAL_UNVERIFIED'; END IF;
 jid:=journal_ids[1];
 IF NOT EXISTS(SELECT 1 FROM public.journal_entries j WHERE id=jid AND entry_date=work_date)
 OR private.fiscal_stage_current_fixed_date(org,p_branch) IS DISTINCT FROM work_date THEN RAISE EXCEPTION 'FISCAL_PURCHASE_DATE_CHANGED'; END IF;
 SELECT round(COALESCE(sum(debit-credit),0),2),
 round(COALESCE(sum(credit-debit) FILTER(WHERE account_id=counterpart),0),2),
 round(COALESCE(sum(debit-credit) FILTER(WHERE account_id=inventory_account),0),2),
 round(COALESCE(sum(debit-credit) FILTER(WHERE account_id=product_inventory_account),0),2)
 INTO net,funding_credit,inventory,product_inventory FROM public.journal_entry_lines WHERE journal_entry_id=jid;
 IF net<>0 OR funding_credit<>amount OR inventory<>raw_total OR product_inventory<>product_total OR EXISTS(SELECT 1 FROM public.journal_entry_lines WHERE journal_entry_id=jid
 AND account_id NOT IN(counterpart,inventory_account,product_inventory_account))
 THEN RAISE EXCEPTION 'FISCAL_PURCHASE_JOURNAL_UNVERIFIED'; END IF;
 -- Canonical fresh product purchase posts either exact cash or exact payable, never an extra withdrawal or allocated historic credit.
 IF EXISTS(SELECT 1 FROM public.treasury_transactions t WHERE t.reference_type='purchase' AND t.reference_id=pid)
 OR EXISTS(SELECT 1 FROM public.supplier_payment_allocations x WHERE x.purchase_id=pid)
 THEN RAISE EXCEPTION 'FISCAL_PURCHASE_DUPLICATE_FUNDING_EFFECT'; END IF;

 IF (SELECT count(*) FROM public.journal_entry_lines WHERE journal_entry_id=jid)<>3 THEN RAISE EXCEPTION 'FISCAL_PURCHASE_JOURNAL_UNVERIFIED'; END IF;

 SELECT COALESCE(jsonb_agg(l.id::text ORDER BY l.id),'[]'::jsonb) INTO ledger_ids FROM public.inventory_ledger l WHERE l.reference_type='purchase' AND l.reference_id=pid;
 SELECT COALESCE(jsonb_agg(b.id::text ORDER BY b.id),'[]'::jsonb) INTO raw_batch_ids FROM public.raw_material_batches b WHERE b.source_type='purchase' AND b.source_id=pid;
 SELECT COALESCE(jsonb_agg(b.id::text ORDER BY b.id),'[]'::jsonb) INTO product_batch_ids FROM public.inventory_batches b WHERE b.source_type='purchase' AND b.source_id=pid;
 SELECT COALESCE(jsonb_agg(s.id::text ORDER BY s.id),'[]'::jsonb) INTO stock_ids FROM public.stock_transactions s WHERE s.reference_type='purchase' AND s.reference_id=pid;
 IF jsonb_array_length(raw_batch_ids)<>raw_count OR jsonb_array_length(product_batch_ids)<>product_count OR jsonb_array_length(stock_ids)<>product_count OR jsonb_array_length(ledger_ids)<>item_count
 OR (SELECT count(*) FROM public.journal_entry_lines WHERE journal_entry_id=jid)<>3
 OR EXISTS(SELECT 1 FROM public.raw_fifo_settlements s WHERE ledger_ids ? s.receipt_ledger_id::text)
 THEN RAISE EXCEPTION 'FISCAL_RAW_PURCHASE_BATCH_UNVERIFIED'; END IF;
 FOR line IN SELECT x FROM jsonb_array_elements(prepared)x LOOP
  IF line ? 'product_id' THEN
  p_product:=(line->>'product_id')::uuid;p_quantity:=(line->>'quantity')::numeric;p_unit_cost:=(line->>'unit_cost')::numeric;
  resolved_unit_name:=line->>'unit_name';prior_qty:=(line->>'prior_qty')::numeric;prior_batch_digest:=line->>'prior_batch_digest';line_total:=p_quantity*p_unit_cost;
  IF (SELECT count(*) FROM public.purchase_items p WHERE p.purchase_id=pid AND p.product_id=p_product AND p.raw_material_id IS NULL
   AND p.unit_name=resolved_unit_name AND p.quantity=p_quantity AND p.unit_cost=p_unit_cost AND p.total=line_total)<>1
  OR (SELECT count(*) FROM public.inventory_batches b WHERE product_batch_ids ? b.id::text AND b.product_id=p_product AND b.branch_id=p_branch AND b.warehouse_id=p_warehouse AND b.quantity=p_quantity AND b.unit_cost=p_unit_cost)<>1
  OR (SELECT count(*) FROM public.stock_transactions s WHERE stock_ids ? s.id::text AND s.product_id=p_product AND s.branch_id=p_branch AND s.warehouse_id=p_warehouse
   AND s.quantity=p_quantity AND s.unit_cost=p_unit_cost AND s.transaction_type='purchase' AND s.before_quantity=prior_qty AND s.after_quantity=prior_qty+p_quantity)<>1
  OR (SELECT count(*) FROM public.inventory_ledger l WHERE ledger_ids ? l.id::text AND l.product_id=p_product AND l.raw_material_id IS NULL AND l.branch_id=p_branch AND l.warehouse_id=p_warehouse
   AND l.entry_type='purchase' AND l.quantity=p_quantity AND l.unit_cost=p_unit_cost AND l.total_cost=line_total AND l.before_qty=prior_qty AND l.after_qty=prior_qty+p_quantity)<>1
  OR (SELECT COALESCE(sum(i.quantity),0) FROM public.inventory i WHERE i.product_id=p_product AND i.branch_id=p_branch AND i.warehouse_id=p_warehouse) IS DISTINCT FROM prior_qty+p_quantity
  OR (SELECT md5(COALESCE(jsonb_agg(to_jsonb(b) ORDER BY b.id)::text,'[]')) FROM public.inventory_batches b WHERE b.product_id=p_product AND NOT product_batch_ids ? b.id::text) IS DISTINCT FROM prior_batch_digest
  THEN RAISE EXCEPTION 'FISCAL_PRODUCT_PURCHASE_BATCH_UNVERIFIED'; END IF;
  SELECT round(sum(quantity*unit_cost)/NULLIF(sum(quantity),0),2) INTO expected_cost FROM public.inventory_batches WHERE product_id=p_product;
  IF NOT EXISTS(SELECT 1 FROM public.products p WHERE id=p_product AND cost_price=expected_cost)
  THEN RAISE EXCEPTION 'FISCAL_PRODUCT_PURCHASE_COST_UNVERIFIED'; END IF;
  ELSE
  p_raw:=(line->>'raw_material_id')::uuid;p_quantity:=(line->>'quantity')::numeric;p_unit_cost:=(line->>'unit_cost')::numeric;
  resolved_unit_name:=line->>'unit_name';prior_qty:=(line->>'prior_qty')::numeric;branch_prior:=(line->>'branch_prior')::numeric;
  prior_batch_digest:=line->>'prior_batch_digest';line_total:=p_quantity*p_unit_cost;
  IF (SELECT count(*) FROM public.purchase_items p WHERE p.purchase_id=pid AND p.raw_material_id=p_raw AND p.product_id IS NULL
   AND p.unit_name=resolved_unit_name AND p.quantity=p_quantity AND p.unit_cost=p_unit_cost AND p.total=line_total)<>1
  OR (SELECT count(*) FROM public.raw_material_batches b WHERE raw_batch_ids ? b.id::text AND b.raw_material_id=p_raw AND b.branch_id=p_branch AND b.warehouse_id=p_warehouse AND b.quantity=p_quantity AND b.unit_cost=p_unit_cost)<>1
  OR (SELECT COALESCE(sum(i.quantity),0) FROM public.raw_material_warehouse_inventory i WHERE i.raw_material_id=p_raw AND i.branch_id=p_branch AND i.warehouse_id=p_warehouse) IS DISTINCT FROM prior_qty+p_quantity
  OR (SELECT COALESCE(sum(i.quantity),0) FROM public.raw_material_inventory i WHERE i.raw_material_id=p_raw AND i.branch_id=p_branch) IS DISTINCT FROM branch_prior+p_quantity
  OR (SELECT md5(COALESCE(jsonb_agg(to_jsonb(b) ORDER BY b.id)::text,'[]')) FROM public.raw_material_batches b WHERE b.raw_material_id=p_raw AND b.branch_id=p_branch AND NOT raw_batch_ids ? b.id::text) IS DISTINCT FROM prior_batch_digest
  THEN RAISE EXCEPTION 'FISCAL_RAW_PURCHASE_BATCH_UNVERIFIED'; END IF;
  SELECT * INTO actual_ledger FROM public.inventory_ledger l WHERE ledger_ids ? l.id::text AND l.raw_material_id=p_raw AND l.product_id IS NULL
   AND l.branch_id=p_branch AND l.warehouse_id=p_warehouse AND l.entry_type='purchase' AND l.quantity=p_quantity AND l.unit_cost=p_unit_cost AND l.total_cost=line_total;
  IF NOT FOUND OR (SELECT count(*) FROM public.inventory_ledger l WHERE ledger_ids ? l.id::text AND l.raw_material_id=p_raw)<>1
  OR NOT EXISTS(SELECT 1 FROM public.raw_material_batches b WHERE raw_batch_ids ? b.id::text AND b.raw_material_id=p_raw AND b.batch_number IS NOT DISTINCT FROM actual_ledger.batch_number)
  THEN RAISE EXCEPTION 'FISCAL_RAW_PURCHASE_STOCK_UNVERIFIED'; END IF;
  SELECT * INTO price FROM private.raw_approved_price_read_model WHERE source_kind='inventory_ledger' AND source_id=actual_ledger.id::text
   AND raw_material_id=p_raw AND branch_id=p_branch AND parent_id=pid;
  IF NOT FOUND OR price.unit_cost IS DISTINCT FROM p_unit_cost OR price.priced_at IS DISTINCT FROM actual_ledger.created_at OR price.reference_number IS DISTINCT FROM p_invoice
  THEN RAISE EXCEPTION 'FISCAL_RAW_PURCHASE_PRICE_UNVERIFIED'; END IF;
  price_sources:=price_sources||jsonb_build_array(jsonb_build_object('raw_material_id',p_raw,'ledger_id',actual_ledger.id,'source_digest',md5(to_jsonb(price)::text),'unit_cost',p_unit_cost));
  END IF;
 END LOOP;
 revision:=(locked->>p_branch::text)::bigint;
 UPDATE private.fiscal_period_registry r SET evidence_revision=evidence_revision+1
 WHERE r.organization_id=org AND r.branch_id=p_branch AND r.evidence_revision=revision;
 GET DIAGNOSTICS affected=ROW_COUNT;
 IF affected<>1 THEN RAISE EXCEPTION 'FISCAL_PURCHASE_REVISION_CHANGED'; END IF;
 INSERT INTO private.fiscal_fresh_purchase_receipt(operation_id,organization_id,branch_id,actor_id,purchase_id,work_date,request,journal_id,ledger_ids,result,committed_revision,funding_treasury_id,funding_account_id,mixed_raw_batch_ids,mixed_raw_price_manifest,mixed_product_batch_ids,mixed_product_stock_ids)
 VALUES(p_operation,org,p_branch,actor,pid,work_date,req,jid,ledger_ids,outcome,revision+1,p_treasury,cash_account,raw_batch_ids,price_sources,product_batch_ids,stock_ids);
 RETURN jsonb_build_object('success',true,'replay',false,'operation_id',p_operation,'purchase_id',pid,'journal_id',jid,'ledger_ids',ledger_ids,
 'committed_revision',revision+1,'result',outcome,'funding_treasury_id',p_treasury,'funding_account_id',cash_account,'raw_batch_ids',raw_batch_ids,'product_batch_ids',product_batch_ids,'stock_transaction_ids',stock_ids);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_fresh_mixed_batch_ready(uuid),private.fiscal_execute_fresh_mixed_batch(uuid,uuid,date,uuid,uuid,uuid,text,jsonb,text) FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION public.get_fiscal_mixed_purchase_batch_admission(p_branch_id uuid,p_product_ids uuid[],p_raw_material_ids uuid[],p_payment_method text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE;v_day date;items jsonb;n integer;cash uuid;cash_name text;
BEGIN
 IF auth.uid() IS NULL OR NOT public.can_permission('purchases.manage') THEN RETURN jsonb_build_object('success',false,'error','NOT_ALLOWED'); END IF;
 IF p_branch_id IS NULL OR NOT public.user_may_access_branch(p_branch_id) THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
 SELECT * INTO r FROM private.fiscal_report_receipt_for_branch(p_branch_id);
 IF r.id IS NULL THEN RETURN jsonb_build_object('success',true,'mode','legacy'); END IF;
 IF NOT private.fiscal_report_receipt_scope_valid(p_branch_id,r.id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_RECEIPT_REQUIRED'); END IF;
 IF p_raw_material_ids IS NULL OR p_product_ids IS NULL OR cardinality(p_raw_material_ids)<1 OR cardinality(p_product_ids)<1 OR cardinality(p_raw_material_ids)+cardinality(p_product_ids) NOT BETWEEN 2 AND 50 OR array_position(p_raw_material_ids,NULL) IS NOT NULL OR array_position(p_product_ids,NULL) IS NOT NULL OR (SELECT count(DISTINCT x) FROM unnest(p_product_ids)x)<>cardinality(p_product_ids)
 OR (SELECT count(DISTINCT x) FROM unnest(p_raw_material_ids)x)<>cardinality(p_raw_material_ids) OR p_payment_method IS NULL OR p_payment_method NOT IN('cash','credit')
 THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_PURCHASE_INPUT_UNSUPPORTED'); END IF;
 v_day:=private.fiscal_stage_current_fixed_date(r.organization_id,p_branch_id);
 IF v_day IS NULL OR v_day<=r.through_date OR v_day IS DISTINCT FROM CURRENT_DATE THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_PURCHASE_DATE_UNVERIFIED'); END IF;
 IF private.fiscal_stage_ready(r.organization_id) IS NOT TRUE OR private.fiscal_fresh_mixed_batch_ready(r.organization_id) IS NOT TRUE
 THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_FRESH_MIXED_BATCH_NOT_READY','business_date',v_day); END IF;
 WITH eligible AS(
  SELECT jsonb_build_object('raw_material_id',m.id,'unit_id',u.id,'unit_name',COALESCE(u.symbol,u.name)) row_info,'raw' kind,m.id id
  FROM public.raw_materials m JOIN public.units u ON u.id=m.unit_id
  WHERE m.id=ANY(p_raw_material_ids) AND m.branch_id=p_branch_id AND m.is_active AND u.is_active AND NULLIF(btrim(COALESCE(u.symbol,u.name)),'') IS NOT NULL
  UNION ALL
  SELECT jsonb_build_object('product_id',m.id,'unit_id',u.id,'unit_name',u.unit_name),'product',m.id
  FROM public.products m JOIN public.product_units u ON u.product_id=m.id
  WHERE m.id=ANY(p_product_ids) AND m.branch_id=p_branch_id AND m.is_active AND m.product_type='ready'
  AND u.is_base AND u.conversion_factor=1 AND NULLIF(btrim(u.unit_name),'') IS NOT NULL
  AND (SELECT count(*) FROM public.product_units q WHERE q.product_id=m.id AND q.is_base)=1
 )
 SELECT count(*),COALESCE(jsonb_agg(row_info ORDER BY kind,id),'[]'::jsonb) INTO n,items FROM eligible;
 IF n<>cardinality(p_raw_material_ids)+cardinality(p_product_ids) THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_PURCHASE_SOURCE_UNSUPPORTED'); END IF;
 IF p_payment_method='cash' THEN
  SELECT t.id,t.account_name INTO cash,cash_name FROM public.treasury_accounts t JOIN public.chart_of_accounts a ON a.id=t.account_id
   WHERE t.branch_id=p_branch_id AND t.organization_id=r.organization_id AND t.scope='branch' AND t.kind='branch_cash'
   AND t.account_type='cash' AND t.is_primary AND t.is_active AND a.branch_id=p_branch_id AND a.code='1000' AND a.is_active AND a.account_type='asset'
   AND t.account_id=public.resolve_account_key(p_branch_id,'cash');
  IF cash IS NULL OR (SELECT count(*) FROM public.treasury_accounts t WHERE t.branch_id=p_branch_id AND t.organization_id=r.organization_id AND t.scope='branch' AND t.kind='branch_cash' AND t.account_type='cash' AND t.is_primary AND t.is_active)<>1
  THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_PURCHASE_TREASURY_REQUIRED'); END IF;
 END IF;
 RETURN jsonb_build_object('success',true,'mode','fiscal','ready',true,'business_date',v_day,'items',items,'eligible_cash_account_id',cash,'eligible_cash_account_name',cash_name);
END; $$;
CREATE FUNCTION public.process_fiscal_mixed_purchase_batch(p_operation_id uuid,p_branch_id uuid,p_business_date date,p_supplier_id uuid,p_warehouse_id uuid,p_treasury_id uuid,p_invoice_number text,p_items jsonb,p_payment_method text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE;
BEGIN
 IF auth.uid() IS NULL OR NOT public.can_permission('purchases.manage') THEN RETURN jsonb_build_object('success',false,'error','NOT_ALLOWED'); END IF;
 IF p_branch_id IS NULL OR NOT public.user_may_access_branch(p_branch_id) THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
 SELECT * INTO r FROM private.fiscal_report_receipt_for_branch(p_branch_id);
 IF r.id IS NULL OR NOT private.fiscal_report_receipt_scope_valid(p_branch_id,r.id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_RECEIPT_REQUIRED'); END IF;
 IF p_operation_id IS NULL OR p_business_date IS NULL OR p_business_date<=r.through_date THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PURCHASE_DATE_UNVERIFIED'); END IF;
 RETURN private.fiscal_execute_fresh_mixed_batch(p_operation_id,p_branch_id,p_business_date,p_supplier_id,p_warehouse_id,p_treasury_id,p_invoice_number,p_items,p_payment_method);
END; $$;
REVOKE ALL ON FUNCTION public.get_fiscal_mixed_purchase_batch_admission(uuid,uuid[],uuid[],text),public.process_fiscal_mixed_purchase_batch(uuid,uuid,date,uuid,uuid,uuid,text,jsonb,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_fiscal_mixed_purchase_batch_admission(uuid,uuid[],uuid[],text),public.process_fiscal_mixed_purchase_batch(uuid,uuid,date,uuid,uuid,uuid,text,jsonb,text) TO authenticated;
COMMIT;