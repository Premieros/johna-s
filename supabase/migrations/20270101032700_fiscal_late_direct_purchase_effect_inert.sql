-- Exact recorded direct purchase effects; unsupported receipt/return/price/funding remain unresolved.
BEGIN;
CREATE FUNCTION private.fiscal_late_direct_purchase_effect(b private.fiscal_owner_program_balance_bundle,e private.fiscal_late_existing_event)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE p public.purchases%ROWTYPE;i public.purchase_items%ROWTYPE;j private.fiscal_late_existing_core_pin%ROWTYPE;k private.fiscal_late_existing_core_pin%ROWTYPE;l public.inventory_ledger%ROWTYPE;child private.fiscal_late_existing_event%ROWTYPE;items jsonb:='[]';total numeric:=0;rm numeric:=0;fg numeric:=0;fund uuid;rm_account uuid;fg_account uuid;line jsonb;norm jsonb;source_n int;
BEGIN
 IF e.observation_id IS DISTINCT FROM b.observation_id OR e.source_kind<>'purchase' OR e.source_role<>'document' OR e.recognition_status<>'recognized_lifecycle' OR e.effective_date IS NULL THEN RETURN NULL; END IF;
 SELECT * INTO p FROM public.purchases WHERE id::text=e.source_id AND branch_id=e.branch_id;
 IF NOT FOUND OR e.source_digest IS DISTINCT FROM md5(to_jsonb(p)::text) OR p.status<>'completed' OR p.warehouse_id IS NULL OR p.total<=0 OR p.total IS DISTINCT FROM p.subtotal OR COALESCE(p.discount_amount,0)<>0 OR COALESCE(p.tax_amount,0)<>0 OR COALESCE(p.returned_amount,0)<>0 OR p.payment_method NOT IN('cash','credit') OR p.paid_amount IS DISTINCT FROM (CASE WHEN p.payment_method='cash' THEN p.total ELSE 0 END)
 OR NOT EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=p.warehouse_id AND w.branch_id=p.branch_id)
 OR NOT EXISTS(SELECT 1 FROM public.suppliers s WHERE s.id=p.supplier_id AND s.branch_id=p.branch_id)
 OR EXISTS(SELECT 1 FROM public.purchase_receipts x WHERE x.purchase_id=p.id)
 OR EXISTS(SELECT 1 FROM public.treasury_transactions x WHERE x.reference_type='purchase' AND x.reference_id=p.id)
 OR EXISTS(SELECT 1 FROM public.supplier_payment_allocations x WHERE x.purchase_id=p.id)
 THEN RETURN NULL; END IF;
 FOR i IN SELECT * FROM public.purchase_items WHERE purchase_id=p.id ORDER BY id LOOP
  IF i.quantity<=0 OR i.unit_cost<=0 OR i.total IS DISTINCT FROM round(i.quantity*i.unit_cost,2) OR i.total<>i.quantity*i.unit_cost OR ((i.raw_material_id IS NULL)=(i.product_id IS NULL)) THEN RETURN NULL; END IF;
  SELECT * INTO child FROM private.fiscal_late_existing_event WHERE observation_id=b.observation_id AND branch_id=p.branch_id AND source_kind='purchase_item' AND source_id=i.id::text AND source_role='line';
  IF NOT FOUND OR child.source_digest IS DISTINCT FROM md5(jsonb_build_array(to_jsonb(i),p.id)::text) OR child.effective_date IS DISTINCT FROM e.effective_date OR child.recognition_status<>'recognized_lifecycle' THEN RETURN NULL; END IF;
  IF i.raw_material_id IS NOT NULL THEN
   norm:=public._normalize_raw_purchase_uom(i.raw_material_id,i.quantity,i.unit_cost,i.unit_name);
   IF norm->>'success' IS DISTINCT FROM 'true' OR (norm->>'stock_quantity')::numeric IS DISTINCT FROM i.quantity OR (norm->>'stock_unit_cost')::numeric IS DISTINCT FROM i.unit_cost THEN RETURN NULL; END IF;
   rm:=rm+i.total;
  ELSE
   IF NOT EXISTS(SELECT 1 FROM public.product_units u WHERE u.product_id=i.product_id AND u.is_base AND u.unit_name=i.unit_name) THEN RETURN NULL; END IF;
   fg:=fg+i.total;
  END IF;
  SELECT count(*)::int INTO source_n FROM public.inventory_ledger x WHERE x.reference_type='purchase' AND x.reference_id=p.id AND x.raw_material_id IS NOT DISTINCT FROM i.raw_material_id AND x.product_id IS NOT DISTINCT FROM i.product_id;
  IF source_n<>1 OR (SELECT count(*) FROM public.purchase_items x WHERE x.purchase_id=p.id AND x.product_id IS NOT DISTINCT FROM i.product_id AND x.raw_material_id IS NOT DISTINCT FROM i.raw_material_id)<>1 THEN RETURN NULL; END IF;
  SELECT * INTO l FROM public.inventory_ledger x WHERE x.reference_type='purchase' AND x.reference_id=p.id AND x.raw_material_id IS NOT DISTINCT FROM i.raw_material_id AND x.product_id IS NOT DISTINCT FROM i.product_id;
  IF l.branch_id IS DISTINCT FROM p.branch_id OR l.warehouse_id IS DISTINCT FROM p.warehouse_id OR l.entry_type<>'purchase' OR l.quantity IS DISTINCT FROM i.quantity OR l.unit_cost IS DISTINCT FROM i.unit_cost OR l.total_cost IS DISTINCT FROM i.total THEN RETURN NULL; END IF;
  SELECT * INTO k FROM private.fiscal_late_existing_core_pin WHERE projection_id=b.core_id AND branch_id=p.branch_id AND source_kind='inventory' AND source_id=l.id::text AND source_digest=md5(to_jsonb(l)::text) AND effective_date=e.effective_date AND proof_status='verified_inventory';
  IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM private.fiscal_late_stock_carry_pin s CROSS JOIN LATERAL jsonb_array_elements(s.payload->'source_manifest'->'new_movement_sources') m WHERE s.projection_id=b.stock_id AND s.branch_id=p.branch_id AND s.warehouse_id=p.warehouse_id AND s.quantity_status='recorded_quantity_reconciled' AND m->>0=l.id::text AND m->>1=k.source_digest AND m->>2=k.pin_digest) THEN RETURN NULL; END IF;
  items:=items||jsonb_build_array(jsonb_build_object('item_id',i.id,'digest',child.source_digest,'ledger_pin',k.pin_digest));total:=total+i.total;
 END LOOP;
 IF jsonb_array_length(items)=0 OR total IS DISTINCT FROM p.total OR (SELECT count(*) FROM public.inventory_ledger x WHERE x.reference_type='purchase' AND x.reference_id=p.id)<>jsonb_array_length(items) THEN RETURN NULL; END IF;
 SELECT count(*)::int INTO source_n FROM public.journal_entries x WHERE x.reference_type='purchase' AND x.reference_id=p.id;
 IF source_n<>1 THEN RETURN NULL; END IF;
 SELECT pin.* INTO j FROM private.fiscal_late_existing_core_pin pin JOIN public.journal_entries x ON x.id::text=pin.source_id WHERE pin.projection_id=b.core_id AND pin.branch_id=p.branch_id AND pin.source_kind='journal' AND pin.effective_date=e.effective_date AND pin.proof_status='verified_journal' AND x.reference_type='purchase' AND x.reference_id=p.id AND x.branch_id=p.branch_id;
 IF NOT FOUND OR j.payload->>'reference_id' IS DISTINCT FROM p.id::text OR j.payload->>'reference_type' IS DISTINCT FROM 'purchase' THEN RETURN NULL; END IF;
 SELECT account_id INTO fund FROM public.account_mappings WHERE branch_id=p.branch_id AND semantic_key=CASE WHEN p.payment_method='cash' THEN 'cash' ELSE 'ap' END;
 SELECT account_id INTO rm_account FROM public.account_mappings WHERE branch_id=p.branch_id AND semantic_key='inventory_rm';
 SELECT account_id INTO fg_account FROM public.account_mappings WHERE branch_id=p.branch_id AND semantic_key='inventory_fg';
 IF fund IS NULL OR (rm>0 AND (rm_account IS NULL OR rm_account=fund)) OR (fg>0 AND (fg_account IS NULL OR fg_account=fund)) OR (rm>0 AND fg>0 AND rm_account=fg_account) THEN RETURN NULL; END IF;
 IF private.fiscal_late_cash_gl_effect(j.payload,fund) IS DISTINCT FROM -total OR (rm>0 AND private.fiscal_late_cash_gl_effect(j.payload,rm_account) IS DISTINCT FROM rm) OR (fg>0 AND private.fiscal_late_cash_gl_effect(j.payload,fg_account) IS DISTINCT FROM fg) THEN RETURN NULL; END IF;
 FOR line IN SELECT x FROM jsonb_array_elements(j.payload->'lines')x LOOP
  IF (line->>'account_id')::uuid NOT IN(fund,CASE WHEN rm>0 THEN rm_account ELSE fund END,CASE WHEN fg>0 THEN fg_account ELSE fund END) OR ((line->>'account_id')::uuid=fund AND p.payment_method='credit' AND line->>'supplier_id' IS DISTINCT FROM p.supplier_id::text) THEN RETURN NULL; END IF;
 END LOOP;
 IF p.payment_method='credit' AND NOT EXISTS(SELECT 1 FROM private.fiscal_late_party_obligation_pin pp CROSS JOIN LATERAL jsonb_array_elements(pp.source_manifest->'document_sources') m WHERE pp.projection_id=b.party_id AND pp.branch_id=p.branch_id AND pp.party_kind='supplier' AND pp.party_id=p.supplier_id AND pp.status='recorded_book_reconciled' AND m->>0='purchase' AND m->>1=p.id::text AND m->>2=e.source_digest) THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('document_digest',e.source_digest,'journal_pin',j.pin_digest,'items',items,'payment_method',p.payment_method,'recorded_effects_only',true);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_direct_purchase_effect(private.fiscal_owner_program_balance_bundle,private.fiscal_late_existing_event) FROM PUBLIC,anon,authenticated,service_role;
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
 ), classified AS (
 SELECT e.*,COALESCE(k.pin_digest,t.pin_digest,x.pin_digest,d.pin_digest,pp.pin_digest,sv.pin_digest,sp.pin_digest,pf.digest) pin_digest,CASE
 WHEN e.recognition_status NOT IN('recognized_new','recognized_lifecycle') THEN 'DATE_OR_SCOPE_UNRESOLVED'
 WHEN e.source_kind='journal' AND k.proof_status='verified_journal' THEN 'RECORDED_JOURNAL_EFFECT_BOUND'
 WHEN e.source_kind='inventory' AND k.proof_status='verified_inventory' AND EXISTS (SELECT 1 FROM private.fiscal_late_stock_carry_pin s CROSS JOIN LATERAL jsonb_array_elements(COALESCE(s.payload->'source_manifest'->'new_movement_sources','[]'::jsonb)) m WHERE s.projection_id=b.stock_id AND s.branch_id=e.branch_id AND s.quantity_status='recorded_quantity_reconciled' AND m->>0=e.source_id AND m->>1=e.source_digest AND m->>2=k.pin_digest) THEN 'RECORDED_INVENTORY_EFFECT_BOUND'
 WHEN e.source_kind='treasury' AND t.status='verified' AND t.payload->>'transaction_id'=e.source_id AND EXISTS(SELECT 1 FROM jsonb_array_elements(t.payload->'effects') effect WHERE effect->>'branch_id'=e.branch_id::text AND effect->>'work_date'=e.effective_date::text AND (e.source_role='record' OR effect->>'direction'=e.source_role)) THEN 'RECORDED_TREASURY_EFFECT_BOUND'
 WHEN e.source_kind='expense' AND x.status='verified' AND x.payload->>'expense_id'=e.source_id AND EXISTS(SELECT 1 FROM jsonb_array_elements(x.payload->'effects') effect WHERE effect->>'branch_id'=e.branch_id::text AND effect->>'work_date'=e.effective_date::text) THEN 'RECORDED_EXPENSE_EFFECT_BOUND'
 WHEN e.source_kind='drawer' AND d.pin_digest IS NOT NULL AND d.payload->>'work_date'=e.effective_date::text AND d.payload->>'classification' NOT IN('drawer_boundary_only','recorded_drawer_only') THEN 'RECORDED_LINKED_DRAWER_EFFECT_BOUND'
 WHEN pp.pin_digest IS NOT NULL THEN 'RECORDED_PARTY_OBLIGATION_EFFECT_BOUND'
 WHEN sv.pin_digest IS NOT NULL OR sp.pin_digest IS NOT NULL THEN 'RECORDED_SALE_TENDER_EFFECT_BOUND'
 WHEN pf.digest IS NOT NULL THEN 'RECORDED_DIRECT_PURCHASE_EFFECT_BOUND'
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
 WHERE e.observation_id=o.id AND e.branch_id=p_branch)
 SELECT count(*)::int,count(*) FILTER(WHERE proof_status IN('RECORDED_JOURNAL_EFFECT_BOUND','RECORDED_INVENTORY_EFFECT_BOUND','RECORDED_TREASURY_EFFECT_BOUND','RECORDED_EXPENSE_EFFECT_BOUND','RECORDED_LINKED_DRAWER_EFFECT_BOUND','RECORDED_PARTY_OBLIGATION_EFFECT_BOUND','RECORDED_SALE_TENDER_EFFECT_BOUND','RECORDED_DIRECT_PURCHASE_EFFECT_BOUND'))::int,count(*) FILTER(WHERE proof_status NOT IN('RECORDED_JOURNAL_EFFECT_BOUND','RECORDED_INVENTORY_EFFECT_BOUND','RECORDED_TREASURY_EFFECT_BOUND','RECORDED_EXPENSE_EFFECT_BOUND','RECORDED_LINKED_DRAWER_EFFECT_BOUND','RECORDED_PARTY_OBLIGATION_EFFECT_BOUND','RECORDED_SALE_TENDER_EFFECT_BOUND','RECORDED_DIRECT_PURCHASE_EFFECT_BOUND'))::int,
 COALESCE(jsonb_agg(jsonb_build_array(source_kind,source_id,source_role,source_digest,window_digest,effective_date,recognition_status,proof_status,pin_digest) ORDER BY source_kind,source_id,source_role),'[]'::jsonb)
 INTO n,verified,unknown,rows FROM classified;
 SELECT COALESCE(jsonb_object_agg(kind,stats),'{}'::jsonb) INTO family_summary FROM (
  SELECT x->>0 kind,jsonb_build_object('total',count(*),'recorded_effect_count',count(*) FILTER(WHERE x->>7 IN('RECORDED_JOURNAL_EFFECT_BOUND','RECORDED_INVENTORY_EFFECT_BOUND','RECORDED_TREASURY_EFFECT_BOUND','RECORDED_EXPENSE_EFFECT_BOUND','RECORDED_LINKED_DRAWER_EFFECT_BOUND','RECORDED_PARTY_OBLIGATION_EFFECT_BOUND','RECORDED_SALE_TENDER_EFFECT_BOUND','RECORDED_DIRECT_PURCHASE_EFFECT_BOUND')),'unresolved_count',count(*) FILTER(WHERE x->>7 IN('DATE_OR_SCOPE_UNRESOLVED','LIFECYCLE_OR_VALUATION_UNRESOLVED'))) stats
  FROM jsonb_array_elements(rows)x GROUP BY x->>0) grouped;
 RETURN jsonb_build_object('success',true,'family_summary',family_summary,'event_count',n,'recorded_effect_count',verified,'event_unresolved_count',unknown,'event_coverage_digest',md5(jsonb_build_object('observation',o.manifest_digest,'program',b.source_digest,'branch',p_branch,'rows',rows)::text),'financial_complete',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_owner_event_coverage(private.fiscal_owner_holdings_evidence_scope,private.fiscal_owner_program_balance_bundle,uuid) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
