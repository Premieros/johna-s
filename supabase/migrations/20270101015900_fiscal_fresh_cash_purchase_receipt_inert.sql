-- Private false-by-default cash raw purchase stage, using shared stable intent
-- receipt namespace and existing exact private canonical leaf. No live route.
BEGIN;
CREATE FUNCTION private.fiscal_fresh_cash_purchase_ready(p_org uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$;
ALTER TABLE private.fiscal_fresh_purchase_receipt
 ADD COLUMN funding_treasury_id uuid REFERENCES public.treasury_accounts(id),
 ADD COLUMN funding_account_id uuid REFERENCES public.chart_of_accounts(id),
 ADD CONSTRAINT fiscal_fresh_purchase_funding_pair CHECK((funding_treasury_id IS NULL)=(funding_account_id IS NULL));
CREATE FUNCTION private.fiscal_execute_fresh_cash_purchase(p_operation uuid,p_branch uuid,p_date date,
 p_supplier uuid,p_warehouse uuid,p_treasury uuid,p_invoice text,p_raw uuid,p_quantity numeric,p_unit_cost numeric)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE actor uuid:=auth.uid(); org uuid; locked jsonb; work_date date; req jsonb;
 old private.fiscal_fresh_purchase_receipt%ROWTYPE; amount numeric; unit_name text;
 outcome jsonb; pid uuid; jid uuid; journal_ids uuid[]; ledger_ids jsonb; revision bigint; affected integer;
 net numeric; cash_credit numeric; inventory numeric; cash_account uuid; started timestamptz; cutoff timestamptz;
BEGIN
 IF actor IS NULL OR NOT EXISTS(SELECT 1 FROM public.users u WHERE u.id=actor AND u.is_active)
 OR NOT public.can_permission('purchases.manage') THEN RETURN jsonb_build_object('success',false,'error','NOT_ALLOWED'); END IF;
 IF p_branch IS NULL OR NOT public.user_may_access_branch(p_branch) THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
 SELECT b.organization_id INTO org FROM public.branches b JOIN public.organizations o ON o.id=b.organization_id
  WHERE b.id=p_branch AND b.is_active AND o.is_active;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN'); END IF;
 IF NOT private.fiscal_stage_ready(org) OR NOT private.fiscal_fresh_cash_purchase_ready(org)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FRESH_CASH_PURCHASE_NOT_READY'); END IF;
 IF p_operation IS NULL OR p_date IS NULL OR p_treasury IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PURCHASE_INTENT_REQUIRED'); END IF;
 IF p_invoice IS NULL OR btrim(p_invoice)='' OR length(p_invoice)>100 OR p_quantity IS NULL OR p_quantity<=0 OR p_quantity>1000000
  OR p_quantity<>round(p_quantity,4) OR p_unit_cost IS NULL OR p_unit_cost<=0 OR p_unit_cost>1000000
  OR p_unit_cost<>round(p_unit_cost,2) OR p_quantity*p_unit_cost<>round(p_quantity*p_unit_cost,2)
  OR p_quantity*p_unit_cost>=10000000000
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PURCHASE_INPUT_UNSUPPORTED'); END IF;
 amount:=p_quantity*p_unit_cost;
 req:=jsonb_build_object('date',p_date,'supplier',p_supplier,'warehouse',p_warehouse,'invoice',p_invoice,
  'raw',p_raw,'quantity',p_quantity,'unit_cost',p_unit_cost,'method','cash','treasury',p_treasury);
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
 OR NOT private.fiscal_stage_ready(org) OR NOT private.fiscal_fresh_cash_purchase_ready(org)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_CHANGED'); END IF;
 SELECT * INTO old FROM private.fiscal_fresh_purchase_receipt WHERE operation_id=p_operation;
 IF FOUND THEN
 IF old.actor_id=actor AND old.organization_id=org AND old.branch_id=p_branch AND old.request=req AND old.funding_treasury_id=p_treasury THEN
 RETURN jsonb_build_object('success',true,'replay',true,'operation_id',p_operation,'purchase_id',old.purchase_id,'journal_id',old.journal_id,
 'ledger_ids',old.ledger_ids,'committed_revision',old.committed_revision,'result',old.result,'funding_treasury_id',old.funding_treasury_id,'funding_account_id',old.funding_account_id); END IF;
 RETURN jsonb_build_object('success',false,'error','FISCAL_PURCHASE_OPERATION_CONFLICT'); END IF;
 -- Exact selected active same-branch primary cash source; never infer bank, main, or fallback.
 SELECT t.account_id INTO cash_account FROM public.treasury_accounts t JOIN public.chart_of_accounts a ON a.id=t.account_id
 JOIN public.account_mappings m ON m.account_id=a.id AND m.branch_id=p_branch AND m.semantic_key='cash'
 WHERE t.id=p_treasury AND t.branch_id=p_branch AND t.organization_id=org AND t.scope='branch'
 AND t.kind='branch_cash' AND t.account_type='cash' AND t.is_primary AND t.is_active
 AND a.branch_id=p_branch AND a.code='1000' AND a.is_active AND a.account_type='asset'
 FOR UPDATE OF t FOR SHARE OF a,m;
 IF NOT FOUND OR cash_account IS DISTINCT FROM public.resolve_account_key(p_branch,'cash')
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_CASH_FUNDING_SOURCE_UNVERIFIED'); END IF;
 IF EXISTS(SELECT 1 FROM public.purchases WHERE branch_id=p_branch AND invoice_number=p_invoice)
 OR EXISTS(SELECT 1 FROM public.supplier_payments sp WHERE sp.supplier_id=p_supplier AND sp.branch_id=p_branch
 AND sp.allocation_mode='managed' AND round(sp.amount-public._supplier_payment_net_allocated(sp.id),2)>0)
 OR EXISTS(SELECT 1 FROM public.raw_fifo_debts d WHERE d.raw_material_id=p_raw AND d.branch_id=p_branch
 AND d.warehouse_id=p_warehouse AND d.settled_quantity<d.debt_quantity)
 OR NOT EXISTS(SELECT 1 FROM public.suppliers WHERE id=p_supplier AND branch_id=p_branch)
 OR NOT EXISTS(SELECT 1 FROM public.warehouses WHERE id=p_warehouse AND branch_id=p_branch AND is_active)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PURCHASE_SOURCE_UNSUPPORTED'); END IF;
 SELECT COALESCE(u.symbol,u.name) INTO unit_name FROM public.raw_materials m JOIN public.units u ON u.id=m.unit_id
 WHERE m.id=p_raw AND m.branch_id=p_branch AND m.is_active AND u.is_active;
 IF NOT FOUND OR unit_name IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PURCHASE_SOURCE_UNSUPPORTED'); END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_proc a,pg_proc b
 WHERE a.oid='public.process_purchase(text,uuid,uuid,uuid,numeric,numeric,numeric,numeric,numeric,text,text,text,jsonb)'::regprocedure
 AND b.oid='private.fiscal_fresh_purchase_leaf(text,uuid,uuid,uuid,numeric,numeric,numeric,numeric,numeric,text,text,text,jsonb)'::regprocedure
 AND a.prosrc=b.prosrc AND a.prosecdef=b.prosecdef AND a.proconfig IS NOT DISTINCT FROM b.proconfig)
 OR position('CURRENT_DATE' IN pg_get_functiondef('public._post_journal_entry(uuid,text,uuid,text,text,jsonb)'::regprocedure))=0
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PURCHASE_CANONICAL_SOURCE_DRIFT'); END IF;
 outcome:=private.fiscal_fresh_purchase_leaf(p_invoice,p_supplier,p_branch,p_warehouse,amount,0,0,amount,amount,'cash','completed',NULL,
 jsonb_build_array(jsonb_build_object('raw_material_id',p_raw,'unit_name',unit_name,'quantity',p_quantity,'unit_cost',p_unit_cost)));
 IF outcome->>'success' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'FISCAL_PURCHASE_CANONICAL_FAILURE:%',outcome->>'error'; END IF;
 pid:=(outcome->>'purchase_id')::uuid;
 IF NOT EXISTS(SELECT 1 FROM public.purchases p WHERE id=pid AND branch_id=p_branch AND warehouse_id=p_warehouse
 AND supplier_id=p_supplier AND invoice_number=p_invoice AND buyer_id=actor AND total=amount AND paid_amount=amount AND COALESCE(returned_amount,0)=0
 AND payment_method='cash' AND status='completed' AND created_at>=started AND created_at<cutoff)
 OR (SELECT count(*) FROM public.purchase_items WHERE purchase_id=pid)<>1
 OR NOT EXISTS(SELECT 1 FROM public.purchase_items WHERE purchase_id=pid AND raw_material_id=p_raw AND product_id IS NULL
 AND quantity=p_quantity AND unit_cost=p_unit_cost AND total=amount)
 THEN RAISE EXCEPTION 'FISCAL_PURCHASE_DOCUMENT_UNVERIFIED'; END IF;
 SELECT array_agg(j.id ORDER BY j.id) INTO journal_ids FROM public.journal_entries j
 WHERE j.branch_id=p_branch AND j.reference_type='purchase' AND j.reference_id=pid;
 IF cardinality(journal_ids) IS DISTINCT FROM 1 THEN RAISE EXCEPTION 'FISCAL_PURCHASE_JOURNAL_UNVERIFIED'; END IF;
 jid:=journal_ids[1];
 IF NOT EXISTS(SELECT 1 FROM public.journal_entries j WHERE id=jid AND entry_date=work_date)
 OR private.fiscal_stage_current_fixed_date(org,p_branch) IS DISTINCT FROM work_date THEN RAISE EXCEPTION 'FISCAL_PURCHASE_DATE_CHANGED'; END IF;
 SELECT round(COALESCE(sum(debit-credit),0),2),
 round(COALESCE(sum(credit-debit) FILTER(WHERE account_id=cash_account),0),2),
 round(COALESCE(sum(debit-credit) FILTER(WHERE account_id=public.resolve_account_key(p_branch,'inventory_rm')),0),2)
 INTO net,cash_credit,inventory FROM public.journal_entry_lines WHERE journal_entry_id=jid;
 IF net<>0 OR cash_credit<>amount OR inventory<>amount OR EXISTS(SELECT 1 FROM public.journal_entry_lines WHERE journal_entry_id=jid
 AND account_id NOT IN(cash_account,public.resolve_account_key(p_branch,'inventory_rm')))
 THEN RAISE EXCEPTION 'FISCAL_PURCHASE_JOURNAL_UNVERIFIED'; END IF;
 -- Canonical fresh cash purchases debit inventory and credit cash directly; they do not create a second withdrawal or a payable allocation.
 IF EXISTS(SELECT 1 FROM public.treasury_transactions t WHERE t.reference_type='purchase' AND t.reference_id=pid)
 OR EXISTS(SELECT 1 FROM public.supplier_payment_allocations x WHERE x.purchase_id=pid)
 THEN RAISE EXCEPTION 'FISCAL_PURCHASE_DUPLICATE_FUNDING_EFFECT'; END IF;
 SELECT COALESCE(jsonb_agg(l.id::text ORDER BY l.id),'[]'::jsonb) INTO ledger_ids FROM public.inventory_ledger l WHERE l.branch_id=p_branch
 AND l.reference_type='purchase' AND l.reference_id=pid;
 IF jsonb_array_length(ledger_ids)=0 OR EXISTS(SELECT 1 FROM public.inventory_ledger l WHERE ledger_ids ? l.id::text
 AND (l.warehouse_id IS DISTINCT FROM p_warehouse OR l.raw_material_id IS DISTINCT FROM p_raw OR l.product_id IS NOT NULL OR l.quantity<=0))
 OR EXISTS(SELECT 1 FROM public.raw_fifo_settlements s WHERE ledger_ids ? s.receipt_ledger_id::text)
 OR (SELECT COALESCE(sum(l.quantity),0) FROM public.inventory_ledger l WHERE ledger_ids ? l.id::text)<>p_quantity
 THEN RAISE EXCEPTION 'FISCAL_PURCHASE_STOCK_UNVERIFIED'; END IF;
 revision:=(locked->>p_branch::text)::bigint;
 UPDATE private.fiscal_period_registry r SET evidence_revision=evidence_revision+1
 WHERE r.organization_id=org AND r.branch_id=p_branch AND r.evidence_revision=revision;
 GET DIAGNOSTICS affected=ROW_COUNT;
 IF affected<>1 THEN RAISE EXCEPTION 'FISCAL_PURCHASE_REVISION_CHANGED'; END IF;
 INSERT INTO private.fiscal_fresh_purchase_receipt(operation_id,organization_id,branch_id,actor_id,purchase_id,work_date,request,journal_id,ledger_ids,result,committed_revision,funding_treasury_id,funding_account_id)
 VALUES(p_operation,org,p_branch,actor,pid,work_date,req,jid,ledger_ids,outcome,revision+1,p_treasury,cash_account);
 RETURN jsonb_build_object('success',true,'replay',false,'operation_id',p_operation,'purchase_id',pid,'journal_id',jid,'ledger_ids',ledger_ids,
 'committed_revision',revision+1,'result',outcome,'funding_treasury_id',p_treasury,'funding_account_id',cash_account);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_execute_fresh_cash_purchase(uuid,uuid,date,uuid,uuid,uuid,text,uuid,numeric,numeric),
 private.fiscal_fresh_cash_purchase_ready(uuid) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
