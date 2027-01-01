-- Recorded bank matching only: no external statement/physical balance certification.
BEGIN;
CREATE FUNCTION private.fiscal_late_completed_bank_match_effect(b private.fiscal_owner_program_balance_bundle,e private.fiscal_late_existing_event)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE r public.bank_reconciliations%ROWTYPE;t public.treasury_accounts%ROWTYPE;l public.bank_statement_lines%ROWTYPE;j public.journal_entries%ROWTYPE;k private.fiscal_late_existing_core_pin%ROWTYPE;ev private.fiscal_late_existing_event%ROWTYPE;lines jsonb:='[]';amount numeric:=0;
BEGIN
 IF e.observation_id IS DISTINCT FROM b.observation_id OR e.source_kind<>'bank_reconciliation' OR e.source_role<>'statement' OR e.recognition_status<>'recognized_lifecycle' OR e.effective_date IS NULL THEN RETURN NULL; END IF;
 SELECT * INTO r FROM public.bank_reconciliations WHERE id::text=e.source_id AND branch_id=e.branch_id;
 IF NOT FOUND OR r.status<>'completed' OR r.closed_at IS NULL OR r.statement_date IS DISTINCT FROM e.effective_date OR e.source_digest IS DISTINCT FROM md5(to_jsonb(r)::text) OR r.statement_balance-r.book_balance IS DISTINCT FROM r.difference THEN RETURN NULL; END IF;
 SELECT * INTO t FROM public.treasury_accounts WHERE id=r.treasury_account_id AND branch_id=r.branch_id AND organization_id=b.organization_id AND account_type='bank' AND kind='bank' AND scope='branch';
 IF NOT FOUND OR t.account_id IS NULL THEN RETURN NULL; END IF;
 IF EXISTS(SELECT 1 FROM public.bank_statement_lines x WHERE x.reconciliation_id=r.id AND x.matched_journal_entry_id IS NOT NULL GROUP BY x.matched_journal_entry_id HAVING count(*)>1) THEN RETURN NULL; END IF;
 FOR l IN SELECT * FROM public.bank_statement_lines WHERE reconciliation_id=r.id ORDER BY id LOOP
  IF l.statement_date>r.statement_date OR l.matched_journal_entry_id IS NULL OR l.amount=0 THEN RETURN NULL; END IF;
  SELECT * INTO j FROM public.journal_entries WHERE id=l.matched_journal_entry_id AND branch_id=r.branch_id AND entry_date<=r.statement_date;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO k FROM private.fiscal_late_existing_core_pin WHERE projection_id=b.core_id AND branch_id=r.branch_id AND source_kind='journal' AND source_id=j.id::text AND proof_status='verified_journal' AND effective_date<=e.effective_date AND source_digest=md5(jsonb_build_array(to_jsonb(j),(SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id),'[]'::jsonb) FROM public.journal_entry_lines x WHERE x.journal_entry_id=j.id))::text);
  IF NOT FOUND OR private.fiscal_late_cash_gl_effect(k.payload,t.account_id) IS DISTINCT FROM l.amount OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(k.payload->'lines') x WHERE x->>'account_id'=t.account_id::text) THEN RETURN NULL; END IF;
  SELECT * INTO ev FROM private.fiscal_late_existing_event WHERE observation_id=b.observation_id AND branch_id=e.branch_id AND source_kind='bank_statement_line' AND source_id=l.id::text AND source_role='line';
  IF NOT FOUND OR ev.recognition_status<>'recognized_lifecycle' OR ev.effective_date IS DISTINCT FROM e.effective_date OR ev.source_digest IS DISTINCT FROM md5(jsonb_build_array(to_jsonb(l),r.id)::text) THEN RETURN NULL; END IF;
  amount:=amount+l.amount;lines:=lines||jsonb_build_array(jsonb_build_object('line_id',l.id,'digest',ev.source_digest,'journal_pin',k.pin_digest,'amount',l.amount));
 END LOOP;
 IF jsonb_array_length(lines)=0 OR amount IS DISTINCT FROM r.difference THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('document_digest',e.source_digest,'recorded_account_digest',md5(to_jsonb(t)::text),'lines',lines,'recorded_difference',r.difference,'matched_recorded_total',amount,'recorded_matching_only',true,'external_statement_verified',false,'physical_balance_verified',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_completed_bank_match_effect(private.fiscal_owner_program_balance_bundle,private.fiscal_late_existing_event) FROM PUBLIC,anon,authenticated,service_role;
CREATE OR REPLACE FUNCTION private.fiscal_owner_event_coverage(h private.fiscal_owner_holdings_evidence_scope,b private.fiscal_owner_program_balance_bundle,p_branch uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE o private.fiscal_late_existing_event_observation%ROWTYPE;rows jsonb;n int;verified int;unknown int;family_summary jsonb;
BEGIN
 IF h.owner_id IS DISTINCT FROM auth.uid() OR b.owner_id IS DISTINCT FROM auth.uid() OR h.id IS DISTINCT FROM b.scope_id OR h.organization_id IS DISTINCT FROM b.organization_id OR h.scope_digest IS DISTINCT FROM b.scope_digest OR NOT COALESCE(p_branch=ANY(h.branch_scope),false) OR NOT private.fiscal_stage_owner(h.organization_id) OR NOT private.fiscal_late_coordinate_permissions() THEN RETURN jsonb_build_object('success',false,'error','FISCAL_EVENT_COVERAGE_SCOPE_REQUIRED'); END IF;
 SELECT * INTO o FROM private.fiscal_late_existing_event_observation WHERE id=b.observation_id AND organization_id=b.organization_id AND owner_id=b.owner_id AND archive_id=b.archive_id AND archive_digest=b.archive_digest;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_EVENT_COVERAGE_OBSERVATION_UNKNOWN'); END IF;
 WITH treasury_source AS MATERIALIZED (
 SELECT source_id,md5(jsonb_agg(jsonb_build_array(branch_id,source_role,source_digest) ORDER BY branch_id,source_role)::text) digest
 FROM private.fiscal_late_existing_event WHERE observation_id=o.id AND source_kind='treasury' GROUP BY source_id
 ), drawer_group AS MATERIALIZED (
 SELECT pin.pin_digest,pin.payload,pin.status,pin.source_digest,src.digest,src.ids
 FROM private.fiscal_late_cash_reconciliation_pin pin
 CROSS JOIN LATERAL (SELECT md5(jsonb_agg(jsonb_build_array(e.source_id,e.source_digest) ORDER BY e.source_id)::text) digest,array_agg(e.source_id) ids FROM private.fiscal_late_existing_event e WHERE e.observation_id=o.id AND e.source_kind='drawer' AND e.source_id IN(SELECT jsonb_array_elements_text(pin.payload->'source_ids')))src
 WHERE pin.reconciliation_id=b.cash_id AND pin.family='drawer' AND pin.status='verified' AND src.digest=pin.source_digest AND cardinality(src.ids)=jsonb_array_length(pin.payload->'source_ids')
 ), drawer_members AS MATERIALIZED (
 SELECT source_id, min(g.pin_digest) pin_digest, (array_agg(g.payload))[1] payload
 FROM drawer_group g CROSS JOIN LATERAL unnest(g.ids)source_id GROUP BY source_id HAVING count(*)=1
 ), sale_drawer AS MATERIALIZED (
 SELECT (g.payload->>'branch_id')::uuid branch_id,g.payload->>'reference_id' sale_id,(g.payload->>'work_date')::date work_date,min(g.pin_digest) pin_digest
 FROM drawer_group g WHERE g.payload->>'operation_type'='sale' AND g.payload->>'classification'='linked_sale_or_refund'
 GROUP BY g.payload->>'branch_id',g.payload->>'reference_id',g.payload->>'work_date' HAVING count(*)=1
 ), sale_source AS MATERIALIZED (
 SELECT d.branch_id,d.sale_id,d.work_date,d.pin_digest,ev.source_digest
 FROM sale_drawer d JOIN private.fiscal_late_existing_event ev ON ev.observation_id=o.id AND ev.branch_id=d.branch_id AND ev.source_kind='sale' AND ev.source_id=d.sale_id AND ev.source_role='document' AND ev.recognition_status='recognized_lifecycle' AND ev.effective_date=d.work_date
 JOIN public.sales s ON s.id::text=d.sale_id AND s.branch_id=d.branch_id
 WHERE ev.source_digest=md5(jsonb_build_array(to_jsonb(s),(SELECT COALESCE(jsonb_agg(to_jsonb(i) ORDER BY i.id),'[]'::jsonb) FROM public.sale_items i WHERE i.sale_id=s.id))::text)
 ), sale_tender AS MATERIALIZED (
 SELECT s.branch_id,s.work_date,p.id::text source_id,md5(to_jsonb(p)::text) source_digest,s.pin_digest
 FROM sale_source s JOIN public.sale_payments p ON p.sale_id::text=s.sale_id AND p.branch_id=s.branch_id
 ), party_sources AS MATERIALIZED (
 SELECT pp.branch_id,pp.pin_digest,CASE pp.party_kind WHEN 'customer' THEN 'customer_payment' ELSE 'supplier_payment' END kind,item->>0 source_id,item->>1 source_digest
 FROM private.fiscal_late_party_obligation_pin pp CROSS JOIN LATERAL jsonb_array_elements(pp.source_manifest->'payment_sources')item WHERE pp.projection_id=b.party_id AND pp.status='recorded_book_reconciled'
 UNION ALL SELECT pp.branch_id,pp.pin_digest,'supplier_payment_allocation',item->>0,item->>1 FROM private.fiscal_late_party_obligation_pin pp CROSS JOIN LATERAL jsonb_array_elements(pp.source_manifest->'allocation_sources')item WHERE pp.projection_id=b.party_id AND pp.party_kind='supplier' AND pp.status='recorded_book_reconciled'
 UNION ALL SELECT pp.branch_id,pp.pin_digest,item->>0,item->>1,item->>2 FROM private.fiscal_late_party_obligation_pin pp CROSS JOIN LATERAL jsonb_array_elements(pp.source_manifest->'document_sources')item WHERE pp.projection_id=b.party_id AND pp.status='recorded_book_reconciled' AND item->>0 IN('employee_receivable','supplier_opening')
 ), party_unique AS MATERIALIZED (
 SELECT branch_id,kind,source_id,source_digest,min(pin_digest) pin_digest FROM party_sources GROUP BY branch_id,kind,source_id,source_digest HAVING count(*)=1
 ), purchase_facts AS MATERIALIZED (
 SELECT ev.branch_id,ev.source_id,ev.source_digest,ev.effective_date,private.fiscal_late_direct_purchase_effect(b,ev) proof FROM private.fiscal_late_existing_event ev WHERE ev.observation_id=o.id AND ev.branch_id=p_branch AND ev.source_kind='purchase' AND ev.recognition_status='recognized_lifecycle'
 ), purchase_sources AS MATERIALIZED (
 SELECT branch_id,source_id,source_digest,effective_date,'purchase' kind,md5(proof::text) digest FROM purchase_facts WHERE proof IS NOT NULL
 UNION ALL SELECT f.branch_id,x->>'item_id',x->>'digest',f.effective_date,'purchase_item',md5(f.proof::text) FROM purchase_facts f CROSS JOIN LATERAL jsonb_array_elements(f.proof->'items')x WHERE f.proof IS NOT NULL
 ), grn_facts AS MATERIALIZED (
 SELECT ev.branch_id,ev.source_id,ev.source_digest,ev.effective_date,private.fiscal_late_product_grn_effect(b,ev) proof FROM private.fiscal_late_existing_event ev WHERE ev.observation_id=o.id AND ev.branch_id=p_branch AND ev.source_kind='purchase_receipt' AND ev.recognition_status='recognized_lifecycle'
 ), grn_sources AS MATERIALIZED (
 SELECT branch_id,source_id,source_digest,effective_date,'purchase_receipt' kind,md5(proof::text) digest FROM grn_facts WHERE proof IS NOT NULL
 UNION ALL SELECT f.branch_id,x->>'item_id',x->>'item_digest',f.effective_date,'purchase_receipt_item',md5(f.proof::text) FROM grn_facts f CROSS JOIN LATERAL jsonb_array_elements(f.proof->'items')x WHERE f.proof IS NOT NULL
 UNION ALL SELECT f.branch_id,x->>'stock_transaction_id',x->>'stock_transaction_digest',f.effective_date,'stock_transaction',md5(f.proof::text) FROM grn_facts f CROSS JOIN LATERAL jsonb_array_elements(f.proof->'items')x WHERE f.proof IS NOT NULL
 ), grn_unique AS MATERIALIZED (
 SELECT branch_id,source_id,source_digest,effective_date,kind,min(digest) digest FROM grn_sources GROUP BY branch_id,source_id,source_digest,effective_date,kind HAVING count(*)=1
 ), po_facts AS MATERIALIZED (
 SELECT ev.branch_id,ev.source_id,ev.source_digest,ev.effective_date,private.fiscal_late_complete_product_po_effect(b,ev) proof FROM private.fiscal_late_existing_event ev WHERE ev.observation_id=o.id AND ev.branch_id=p_branch AND ev.source_kind='purchase' AND ev.recognition_status='recognized_lifecycle'
 ), po_sources AS MATERIALIZED (
 SELECT branch_id,source_id,source_digest,effective_date,'purchase' kind,md5(proof::text) digest FROM po_facts WHERE proof IS NOT NULL
 UNION ALL SELECT f.branch_id,x->>'item_id',x->>'digest',f.effective_date,'purchase_item',md5(f.proof::text) FROM po_facts f CROSS JOIN LATERAL jsonb_array_elements(f.proof->'items')x WHERE f.proof IS NOT NULL
 ), transfer_facts AS MATERIALIZED (
 SELECT ev.branch_id,ev.source_id,ev.source_digest,ev.effective_date,private.fiscal_late_internal_transfer_effect(b,ev) proof FROM private.fiscal_late_existing_event ev WHERE ev.observation_id=o.id AND ev.branch_id=p_branch AND ev.source_kind='warehouse_transfer' AND ev.source_role='source' AND ev.recognition_status='recognized_lifecycle'
 ), transfer_sources AS MATERIALIZED (
 SELECT f.branch_id,f.source_id,f.source_digest,f.effective_date,'warehouse_transfer' kind,v.role,md5(f.proof::text) digest FROM transfer_facts f CROSS JOIN (VALUES('source'),('destination'))v(role) WHERE f.proof IS NOT NULL
 UNION ALL SELECT f.branch_id,x->>'item_id',x->>'digest',f.effective_date,'warehouse_transfer_item',v.role,md5(f.proof::text) FROM transfer_facts f CROSS JOIN LATERAL jsonb_array_elements(f.proof->'items')x CROSS JOIN (VALUES('source'),('destination'))v(role) WHERE f.proof IS NOT NULL
 UNION ALL SELECT f.branch_id,x->>'id',x->>'digest',f.effective_date,'stock_transaction','movement',md5(f.proof::text) FROM transfer_facts f CROSS JOIN LATERAL jsonb_array_elements(f.proof->'stock_transactions')x WHERE f.proof IS NOT NULL
 ), transfer_unique AS MATERIALIZED (
 SELECT branch_id,source_id,source_digest,effective_date,kind,role,min(digest) digest FROM transfer_sources GROUP BY branch_id,source_id,source_digest,effective_date,kind,role HAVING count(*)=1
 ), count_facts AS MATERIALIZED (
 SELECT ev.branch_id,ev.source_id,ev.source_digest,ev.effective_date,private.fiscal_late_applied_count_effect(b,ev) proof FROM private.fiscal_late_existing_event ev WHERE ev.observation_id=o.id AND ev.branch_id=p_branch AND ev.source_kind='stock_count' AND ev.recognition_status='recognized_lifecycle'
 ), count_sources AS MATERIALIZED (
 SELECT branch_id,source_id,source_digest,effective_date,'stock_count' kind,md5(proof::text) digest FROM count_facts WHERE proof IS NOT NULL
 UNION ALL SELECT f.branch_id,x->>'item_id',x->>'digest',f.effective_date,'stock_count_item',md5(f.proof::text) FROM count_facts f CROSS JOIN LATERAL jsonb_array_elements(f.proof->'items')x WHERE f.proof IS NOT NULL
 ), waste_facts AS MATERIALIZED (
 SELECT ev.branch_id,ev.source_id,ev.source_digest,ev.effective_date,private.fiscal_late_approved_product_waste_effect(b,ev) proof FROM private.fiscal_late_existing_event ev WHERE ev.observation_id=o.id AND ev.branch_id=p_branch AND ev.source_kind='waste' AND ev.recognition_status='recognized_lifecycle'
 ), waste_sources AS MATERIALIZED (
 SELECT branch_id,source_id,source_digest,effective_date,'waste' kind,md5(proof::text) digest FROM waste_facts WHERE proof IS NOT NULL
 UNION ALL SELECT branch_id,proof->>'movement_id',proof->>'movement_digest',effective_date,'waste_movement',md5(proof::text) FROM waste_facts WHERE proof IS NOT NULL
 ), bank_facts AS MATERIALIZED (
 SELECT ev.branch_id,ev.source_id,ev.source_digest,ev.effective_date,private.fiscal_late_completed_bank_match_effect(b,ev) proof FROM private.fiscal_late_existing_event ev WHERE ev.observation_id=o.id AND ev.branch_id=p_branch AND ev.source_kind='bank_reconciliation' AND ev.recognition_status='recognized_lifecycle'
 ), bank_sources AS MATERIALIZED (
 SELECT branch_id,source_id,source_digest,effective_date,'bank_reconciliation' kind,md5(proof::text) digest FROM bank_facts WHERE proof IS NOT NULL
 UNION ALL SELECT f.branch_id,x->>'line_id',x->>'digest',f.effective_date,'bank_statement_line',md5(f.proof::text) FROM bank_facts f CROSS JOIN LATERAL jsonb_array_elements(f.proof->'lines') x WHERE f.proof IS NOT NULL
 ), classified AS (
 SELECT e.*,COALESCE(k.pin_digest,t.pin_digest,x.pin_digest,d.pin_digest,pp.pin_digest,sv.pin_digest,sp.pin_digest,pf.digest,gf.digest,po.digest,tr.digest,sc.digest,wf.digest,bk.digest) pin_digest,CASE
 WHEN e.recognition_status NOT IN('recognized_new','recognized_lifecycle') THEN 'DATE_OR_SCOPE_UNRESOLVED'
 WHEN e.source_kind='journal' AND k.proof_status='verified_journal' THEN 'RECORDED_JOURNAL_EFFECT_BOUND'
 WHEN e.source_kind='inventory' AND k.proof_status='verified_inventory' AND EXISTS (SELECT 1 FROM private.fiscal_late_stock_carry_pin s CROSS JOIN LATERAL jsonb_array_elements(COALESCE(s.payload->'source_manifest'->'new_movement_sources','[]'::jsonb)) m WHERE s.projection_id=b.stock_id AND s.branch_id=e.branch_id AND s.quantity_status='recorded_quantity_reconciled' AND m->>0=e.source_id AND m->>1=e.source_digest AND m->>2=k.pin_digest) THEN 'RECORDED_INVENTORY_EFFECT_BOUND'
 WHEN e.source_kind='treasury' AND t.status='verified' AND t.payload->>'transaction_id'=e.source_id AND EXISTS(SELECT 1 FROM jsonb_array_elements(t.payload->'effects') effect WHERE effect->>'branch_id'=e.branch_id::text AND effect->>'work_date'=e.effective_date::text AND (e.source_role='record' OR effect->>'direction'=e.source_role)) THEN 'RECORDED_TREASURY_EFFECT_BOUND'
 WHEN e.source_kind='expense' AND x.status='verified' AND x.payload->>'expense_id'=e.source_id AND EXISTS(SELECT 1 FROM jsonb_array_elements(x.payload->'effects') effect WHERE effect->>'branch_id'=e.branch_id::text AND effect->>'work_date'=e.effective_date::text) THEN 'RECORDED_EXPENSE_EFFECT_BOUND'
 WHEN e.source_kind='drawer' AND d.pin_digest IS NOT NULL AND d.payload->>'work_date'=e.effective_date::text AND d.payload->>'classification' NOT IN('drawer_boundary_only','recorded_drawer_only') THEN 'RECORDED_LINKED_DRAWER_EFFECT_BOUND'
 WHEN pp.pin_digest IS NOT NULL THEN 'RECORDED_PARTY_OBLIGATION_EFFECT_BOUND'
 WHEN sv.pin_digest IS NOT NULL OR sp.pin_digest IS NOT NULL THEN 'RECORDED_SALE_TENDER_EFFECT_BOUND'
 WHEN pf.digest IS NOT NULL THEN 'RECORDED_DIRECT_PURCHASE_EFFECT_BOUND'
 WHEN gf.digest IS NOT NULL THEN 'RECORDED_GRN_STOCK_EFFECT_BOUND'
 WHEN po.digest IS NOT NULL THEN 'RECORDED_COMPLETE_PO_EFFECT_BOUND'
 WHEN tr.digest IS NOT NULL THEN 'RECORDED_INTERNAL_TRANSFER_EFFECT_BOUND'
 WHEN sc.digest IS NOT NULL THEN 'RECORDED_APPLIED_COUNT_EFFECT_BOUND'
 WHEN wf.digest IS NOT NULL THEN 'RECORDED_WASTE_STOCK_EFFECT_BOUND'
 WHEN bk.digest IS NOT NULL THEN 'RECORDED_BANK_MATCH_EFFECT_BOUND'
 ELSE 'LIFECYCLE_OR_VALUATION_UNRESOLVED' END proof_status
 FROM private.fiscal_late_existing_event e LEFT JOIN private.fiscal_late_existing_core_pin k ON k.projection_id=b.core_id AND k.branch_id=e.branch_id AND k.source_kind=e.source_kind AND k.source_id=e.source_id AND k.effective_date=e.effective_date AND k.source_digest=e.source_digest
 LEFT JOIN treasury_source g ON e.source_kind='treasury' AND g.source_id=e.source_id
 LEFT JOIN private.fiscal_late_cash_reconciliation_pin t ON t.reconciliation_id=b.cash_id AND t.family='treasury' AND t.source_key=g.source_id AND t.source_digest=g.digest
 LEFT JOIN private.fiscal_late_cash_reconciliation_pin x ON e.source_kind='expense' AND x.reconciliation_id=b.cash_id AND x.family='expense' AND x.source_key=e.source_id AND x.source_digest=e.source_digest
 LEFT JOIN drawer_members d ON e.source_kind='drawer' AND e.source_id=d.source_id AND d.payload->>'branch_id'=e.branch_id::text
 LEFT JOIN party_unique pp ON pp.branch_id=e.branch_id AND pp.kind=e.source_kind AND pp.source_id=e.source_id AND pp.source_digest=e.source_digest
 LEFT JOIN sale_source sv ON e.source_kind='sale' AND e.branch_id=sv.branch_id AND e.source_id=sv.sale_id AND e.source_digest=sv.source_digest AND e.effective_date=sv.work_date
 LEFT JOIN sale_tender sp ON e.source_kind='sale_payment' AND e.branch_id=sp.branch_id AND e.source_id=sp.source_id AND e.source_digest=sp.source_digest AND e.effective_date=sp.work_date
 LEFT JOIN purchase_sources pf ON pf.branch_id=e.branch_id AND pf.kind=e.source_kind AND pf.source_id=e.source_id AND pf.source_digest=e.source_digest AND pf.effective_date=e.effective_date
 LEFT JOIN grn_unique gf ON gf.branch_id=e.branch_id AND gf.kind=e.source_kind AND gf.source_id=e.source_id AND gf.source_digest=e.source_digest AND gf.effective_date=e.effective_date
 LEFT JOIN po_sources po ON po.branch_id=e.branch_id AND po.kind=e.source_kind AND po.source_id=e.source_id AND po.source_digest=e.source_digest AND po.effective_date=e.effective_date
 LEFT JOIN transfer_unique tr ON tr.branch_id=e.branch_id AND tr.kind=e.source_kind AND tr.role=e.source_role AND tr.source_id=e.source_id AND tr.source_digest=e.source_digest AND tr.effective_date=e.effective_date
 LEFT JOIN count_sources sc ON sc.branch_id=e.branch_id AND sc.kind=e.source_kind AND sc.source_id=e.source_id AND sc.source_digest=e.source_digest AND sc.effective_date=e.effective_date
 LEFT JOIN waste_sources wf ON wf.branch_id=e.branch_id AND wf.kind=e.source_kind AND wf.source_id=e.source_id AND wf.source_digest=e.source_digest AND wf.effective_date=e.effective_date
 LEFT JOIN bank_sources bk ON bk.branch_id=e.branch_id AND bk.kind=e.source_kind AND bk.source_id=e.source_id AND bk.source_digest=e.source_digest AND bk.effective_date=e.effective_date
 WHERE e.observation_id=o.id AND e.branch_id=p_branch)
 SELECT count(*)::int,count(*) FILTER(WHERE proof_status IN('RECORDED_JOURNAL_EFFECT_BOUND','RECORDED_INVENTORY_EFFECT_BOUND','RECORDED_TREASURY_EFFECT_BOUND','RECORDED_EXPENSE_EFFECT_BOUND','RECORDED_LINKED_DRAWER_EFFECT_BOUND','RECORDED_PARTY_OBLIGATION_EFFECT_BOUND','RECORDED_SALE_TENDER_EFFECT_BOUND','RECORDED_DIRECT_PURCHASE_EFFECT_BOUND','RECORDED_GRN_STOCK_EFFECT_BOUND','RECORDED_COMPLETE_PO_EFFECT_BOUND','RECORDED_INTERNAL_TRANSFER_EFFECT_BOUND','RECORDED_APPLIED_COUNT_EFFECT_BOUND','RECORDED_WASTE_STOCK_EFFECT_BOUND','RECORDED_BANK_MATCH_EFFECT_BOUND'))::int,count(*) FILTER(WHERE proof_status NOT IN('RECORDED_JOURNAL_EFFECT_BOUND','RECORDED_INVENTORY_EFFECT_BOUND','RECORDED_TREASURY_EFFECT_BOUND','RECORDED_EXPENSE_EFFECT_BOUND','RECORDED_LINKED_DRAWER_EFFECT_BOUND','RECORDED_PARTY_OBLIGATION_EFFECT_BOUND','RECORDED_SALE_TENDER_EFFECT_BOUND','RECORDED_DIRECT_PURCHASE_EFFECT_BOUND','RECORDED_GRN_STOCK_EFFECT_BOUND','RECORDED_COMPLETE_PO_EFFECT_BOUND','RECORDED_INTERNAL_TRANSFER_EFFECT_BOUND','RECORDED_APPLIED_COUNT_EFFECT_BOUND','RECORDED_WASTE_STOCK_EFFECT_BOUND','RECORDED_BANK_MATCH_EFFECT_BOUND'))::int,
 COALESCE(jsonb_agg(jsonb_build_array(source_kind,source_id,source_role,source_digest,window_digest,effective_date,recognition_status,proof_status,pin_digest) ORDER BY source_kind,source_id,source_role),'[]'::jsonb)
 INTO n,verified,unknown,rows FROM classified;
 SELECT COALESCE(jsonb_object_agg(kind,stats),'{}'::jsonb) INTO family_summary FROM (
  SELECT x->>0 kind,jsonb_build_object('total',count(*),'recorded_effect_count',count(*) FILTER(WHERE x->>7 IN('RECORDED_JOURNAL_EFFECT_BOUND','RECORDED_INVENTORY_EFFECT_BOUND','RECORDED_TREASURY_EFFECT_BOUND','RECORDED_EXPENSE_EFFECT_BOUND','RECORDED_LINKED_DRAWER_EFFECT_BOUND','RECORDED_PARTY_OBLIGATION_EFFECT_BOUND','RECORDED_SALE_TENDER_EFFECT_BOUND','RECORDED_DIRECT_PURCHASE_EFFECT_BOUND','RECORDED_GRN_STOCK_EFFECT_BOUND','RECORDED_COMPLETE_PO_EFFECT_BOUND','RECORDED_INTERNAL_TRANSFER_EFFECT_BOUND','RECORDED_APPLIED_COUNT_EFFECT_BOUND','RECORDED_WASTE_STOCK_EFFECT_BOUND','RECORDED_BANK_MATCH_EFFECT_BOUND')),'unresolved_count',count(*) FILTER(WHERE x->>7 IN('DATE_OR_SCOPE_UNRESOLVED','LIFECYCLE_OR_VALUATION_UNRESOLVED'))) stats
  FROM jsonb_array_elements(rows)x GROUP BY x->>0) grouped;
 RETURN jsonb_build_object('success',true,'family_summary',family_summary,'event_count',n,'recorded_effect_count',verified,'event_unresolved_count',unknown,'event_coverage_digest',md5(jsonb_build_object('observation',o.manifest_digest,'program',b.source_digest,'branch',p_branch,'rows',rows)::text),'financial_complete',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_owner_event_coverage(private.fiscal_owner_holdings_evidence_scope,private.fiscal_owner_program_balance_bundle,uuid) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
