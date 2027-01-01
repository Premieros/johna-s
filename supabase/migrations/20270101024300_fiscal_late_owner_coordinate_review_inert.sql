-- Late observed exact current coordinate snapshot and owner proposal.
-- Never re-label a current record as a cutoff holding; no fiscal activation.
BEGIN;
CREATE TABLE private.fiscal_late_coordinate_review(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),archive_id uuid NOT NULL REFERENCES private.fiscal_late_observed_archive(id),
 owner_id uuid NOT NULL REFERENCES public.users(id),request_id uuid NOT NULL,archive_digest text NOT NULL,base_proposal_digest text,
 observed_at timestamptz NOT NULL DEFAULT statement_timestamp(),manifest_digest text NOT NULL CHECK(manifest_digest~'^[0-9a-f]{32}$'),
 registry_revisions jsonb NOT NULL CHECK(jsonb_typeof(registry_revisions)='object'),
 manifest jsonb NOT NULL CHECK(jsonb_typeof(manifest)='array'),summary jsonb NOT NULL CHECK(jsonb_typeof(summary)='object'),
 UNIQUE(archive_id,request_id)
);
CREATE TABLE private.fiscal_late_coordinate_proposal(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),review_id uuid NOT NULL REFERENCES private.fiscal_late_coordinate_review(id),
 owner_id uuid NOT NULL REFERENCES public.users(id),request_id uuid NOT NULL,manifest_digest text NOT NULL,
 choices jsonb NOT NULL CHECK(jsonb_typeof(choices)='object'),proposal_digest text NOT NULL CHECK(proposal_digest~'^[0-9a-f]{32}$'),
 submitted_at timestamptz NOT NULL DEFAULT statement_timestamp(),UNIQUE(review_id,request_id)
);
ALTER TABLE private.fiscal_late_coordinate_review ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.fiscal_late_coordinate_proposal ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_late_coordinate_review,private.fiscal_late_coordinate_proposal FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_late_coordinate_review_immutable BEFORE UPDATE OR DELETE ON private.fiscal_late_coordinate_review FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE TRIGGER fiscal_late_coordinate_proposal_immutable BEFORE UPDATE OR DELETE ON private.fiscal_late_coordinate_proposal FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

CREATE FUNCTION private.fiscal_late_coordinate_permissions() RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT COALESCE(
 (public.can_permission('accounting.treasury.transfer') OR public.can_permission('accounting.treasury.main_cash.pay'))
 AND public.can_permission('customers.view') AND public.can_permission('suppliers.view')
 AND public.can_permission('inventory.view') AND public.can_permission('raw_materials.view') AND public.can_permission('inventory.ledger.view')
 AND public.can_permission('warehouses.view') AND public.can_permission('reports.costing')
 AND public.can_permission('pos.view') AND public.can_permission('pos.kds_view') AND public.can_permission('shifts.view')
 AND public.can_permission('waste.view') AND public.can_permission('approvals.review') AND public.can_permission('purchases.view')
 AND public.can_permission('purchases.requests') AND public.can_permission('purchases.rfq') AND public.can_permission('purchases.receiving')
 AND public.can_permission('production.manage'),false)
$$;
REVOKE ALL ON FUNCTION private.fiscal_late_coordinate_permissions() FROM PUBLIC,anon,authenticated,service_role;

-- Only private exact source identities/digests; no row financial/party payload.
-- Current recorded candidates, including post-cutoff records, not historical
-- amounts. The observation limit refuses rather than returning a partial census.
CREATE FUNCTION private.fiscal_late_coordinate_manifest(p_archive uuid,p_org uuid,p_scope uuid[])
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE a private.fiscal_late_observed_archive%ROWTYPE;coords jsonb;n bigint;invalid_source boolean;revisions jsonb;summary jsonb;digest text;
BEGIN
 SELECT * INTO a FROM private.fiscal_late_observed_archive WHERE id=p_archive AND organization_id=p_org AND owner_id=auth.uid() AND branch_scope=p_scope;
 IF NOT FOUND OR NOT private.fiscal_stage_owner(p_org) OR NOT private.fiscal_late_coordinate_permissions()
 OR p_scope IS DISTINCT FROM(SELECT array_agg(id ORDER BY id) FROM public.branches WHERE organization_id=p_org)
 OR EXISTS(SELECT 1 FROM public.branches WHERE organization_id=p_org AND (NOT is_active OR NOT public.can_review_fiscal_period(id)))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_COORDINATE_SCOPE_UNKNOWN'); END IF;
 IF EXISTS(SELECT 1 FROM public.treasury_transactions tx LEFT JOIN public.treasury_accounts fa ON fa.id=tx.from_account_id LEFT JOIN public.treasury_accounts ta ON ta.id=tx.to_account_id
  WHERE (tx.organization_id=p_org OR fa.branch_id=ANY(p_scope) OR ta.branch_id=ANY(p_scope)) AND (tx.branch_id IS NULL OR NOT tx.branch_id=ANY(p_scope)))
 OR EXISTS(SELECT 1 FROM public.warehouse_transfers t WHERE t.to_branch_id=ANY(p_scope) AND (t.branch_id IS NULL OR NOT t.branch_id=ANY(p_scope)) AND t.status NOT IN('approved','rejected'))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_COORDINATE_SCOPE_CONTRADICTION'); END IF;
 WITH own_accounts AS MATERIALIZED (
 SELECT t.id,t.branch_id,t.account_id,t.account_type::text account_type,t.account_name,t.organization_id,
  COALESCE(t.organization_id=p_org AND g.id IS NOT NULL,false) AS valid_scope,md5(to_jsonb(t)::text) digest
 FROM public.treasury_accounts t LEFT JOIN public.chart_of_accounts g ON g.id=t.account_id AND g.branch_id=t.branch_id
 WHERE t.branch_id=ANY(p_scope)
 ), candidate(group_kind,kind,branch_id,source_id,source_digest,blocker,account_display) AS (
 SELECT 'treasury','account',t.branch_id,t.id::text,t.digest,
  CASE WHEN t.valid_scope THEN 'PHYSICAL_OR_SETTLEMENT_EVIDENCE_REQUIRED' ELSE 'TREASURY_ACCOUNT_SCOPE_CONTRADICTION' END,
  CASE WHEN t.valid_scope THEN jsonb_build_object('label',t.account_name,'type',t.account_type,'scope_valid',true)
       ELSE jsonb_build_object('type','unknown','scope_valid',false) END
 FROM own_accounts t
 UNION ALL SELECT 'gl','account',g.branch_id,g.id::text,md5(to_jsonb(g)::text),'GL_HISTORIC_OPENING_UNVERIFIED',NULL::jsonb
 FROM public.chart_of_accounts g WHERE g.branch_id=ANY(p_scope)
 UNION ALL SELECT 'gl','mapping',m.branch_id,m.semantic_key::text,md5(to_jsonb(m)::text),
 CASE WHEN g.id IS NULL THEN 'GL_MAPPING_CONTRADICTION' ELSE 'GL_HISTORIC_OPENING_UNVERIFIED' END,NULL
 FROM public.account_mappings m LEFT JOIN public.chart_of_accounts g ON g.id=m.account_id AND g.branch_id=m.branch_id WHERE m.branch_id=ANY(p_scope)
 UNION ALL SELECT 'settlements','treasury_transaction',tx.branch_id,tx.id::text,md5(to_jsonb(tx)::text),
 CASE WHEN tx.organization_id IS DISTINCT FROM p_org
 OR (tx.from_account_id IS NOT NULL AND (fa.id IS NULL OR NOT fa.valid_scope OR tx.from_branch_id IS DISTINCT FROM fa.branch_id))
 OR (tx.to_account_id IS NOT NULL AND (ta.id IS NULL OR NOT ta.valid_scope OR tx.to_branch_id IS DISTINCT FROM ta.branch_id))
 OR CASE tx.transaction_type WHEN 'transfer' THEN fa.id IS NULL OR ta.id IS NULL OR fa.id=ta.id
 WHEN 'deposit' THEN tx.from_account_id IS NOT NULL OR ta.id IS NULL
 WHEN 'withdrawal' THEN tx.to_account_id IS NOT NULL OR fa.id IS NULL ELSE true END
 THEN 'TREASURY_TRANSACTION_SCOPE_CONTRADICTION' ELSE 'TREASURY_RECONCILIATION_EVIDENCE_REQUIRED' END,NULL
 FROM public.treasury_transactions tx LEFT JOIN own_accounts fa ON fa.id=tx.from_account_id LEFT JOIN own_accounts ta ON ta.id=tx.to_account_id
 WHERE tx.branch_id=ANY(p_scope)
 UNION ALL SELECT 'settlements','bank_reconciliation',r.branch_id,r.id::text,md5(to_jsonb(r)::text),
 CASE WHEN t.id IS NULL OR NOT t.valid_scope OR t.account_type<>'bank' THEN 'BANK_RECONCILIATION_ACCOUNT_CONTRADICTION'
 WHEN r.status IS DISTINCT FROM 'completed' OR r.difference IS DISTINCT FROM 0 OR r.closed_at IS NULL THEN 'BANK_RECONCILIATION_INCOMPLETE'
 ELSE 'BANK_SETTLEMENT_EXTERNAL_EVIDENCE_REQUIRED' END,NULL
 FROM public.bank_reconciliations r LEFT JOIN own_accounts t ON t.id=r.treasury_account_id AND t.branch_id=r.branch_id WHERE r.branch_id=ANY(p_scope)
 UNION ALL SELECT 'settlements','bank_statement_line',r.branch_id,l.id::text,md5(to_jsonb(l)::text),
 CASE WHEN l.matched_journal_entry_id IS NOT NULL AND j.id IS NULL THEN 'BANK_STATEMENT_JOURNAL_CONTRADICTION'
 WHEN j.id IS NULL THEN 'BANK_STATEMENT_LINE_UNMATCHED' ELSE 'BANK_SETTLEMENT_EXTERNAL_EVIDENCE_REQUIRED' END,NULL
 FROM public.bank_statement_lines l JOIN public.bank_reconciliations r ON r.id=l.reconciliation_id
 LEFT JOIN public.journal_entries j ON j.id=l.matched_journal_entry_id AND j.branch_id=r.branch_id WHERE r.branch_id=ANY(p_scope)
 UNION ALL SELECT 'settlements','direct_tender_sale',s.branch_id,s.id::text,md5(to_jsonb(s)::text),CASE WHEN s.payment_method::text='card' THEN 'CARD_MERCHANT_SETTLEMENT_EVIDENCE_REQUIRED' ELSE 'BANK_SETTLEMENT_EXTERNAL_EVIDENCE_REQUIRED' END,NULL
 FROM public.sales s WHERE s.branch_id=ANY(p_scope) AND s.payment_method::text IN('card','transfer')
 UNION ALL SELECT 'settlements','tender',p.branch_id,p.id::text,md5(to_jsonb(p)::text),
 CASE WHEN s.id IS NULL THEN 'TENDER_SALE_SCOPE_CONTRADICTION' ELSE 'TENDER_SETTLEMENT_HISTORY_UNVERIFIED' END,NULL
 FROM public.sale_payments p LEFT JOIN public.sales s ON s.id=p.sale_id AND s.branch_id=p.branch_id WHERE p.branch_id=ANY(p_scope)
 UNION ALL SELECT 'parties','customer',c.branch_id,c.id::text,md5(to_jsonb(c)::text),'PARTY_HISTORIC_ALLOCATION_UNVERIFIED',NULL
 FROM public.customers c WHERE c.branch_id=ANY(p_scope)
 UNION ALL SELECT 'parties','supplier',s.branch_id,s.id::text,md5(to_jsonb(s)::text),'PARTY_HISTORIC_ALLOCATION_UNVERIFIED',NULL
 FROM public.suppliers s WHERE s.branch_id=ANY(p_scope)
 UNION ALL SELECT 'parties','sale',s.branch_id,s.id::text,md5(to_jsonb(s)::text),
 CASE WHEN c.id IS NULL THEN 'PARTY_IDENTITY_CONTRADICTION' ELSE 'PARTY_HISTORIC_ALLOCATION_UNVERIFIED' END,NULL
 FROM public.sales s LEFT JOIN public.customers c ON c.id=s.customer_id AND c.branch_id=s.branch_id
 WHERE s.branch_id=ANY(p_scope) AND (s.customer_id IS NOT NULL OR s.payment_method::text='credit')
 UNION ALL SELECT 'parties','customer_receipt',p.branch_id,p.id::text,md5(to_jsonb(p)::text),
 CASE WHEN c.id IS NULL OR (p.sale_id IS NOT NULL AND s.id IS NULL) THEN 'CUSTOMER_ALLOCATION_CONTRADICTION' WHEN p.sale_id IS NULL THEN 'CUSTOMER_ALLOCATION_UNRECORDED' ELSE 'PARTY_HISTORIC_ALLOCATION_UNVERIFIED' END,NULL
 FROM public.customer_payments p LEFT JOIN public.customers c ON c.id=p.customer_id AND c.branch_id=p.branch_id
 LEFT JOIN public.sales s ON s.id=p.sale_id AND s.branch_id=p.branch_id AND s.customer_id=c.id WHERE p.branch_id=ANY(p_scope)
 UNION ALL SELECT 'parties','employee_entry',e.branch_id,e.id::text,md5(to_jsonb(e)::text),
 CASE WHEN c.id IS NULL OR c.customer_type IS DISTINCT FROM 'employee' THEN 'EMPLOYEE_IDENTITY_CONTRADICTION' ELSE 'PARTY_HISTORIC_ALLOCATION_UNVERIFIED' END,NULL
 FROM public.employee_receivable_entries e LEFT JOIN public.customers c ON c.id=e.customer_id AND c.branch_id=e.branch_id WHERE e.branch_id=ANY(p_scope)
 UNION ALL SELECT 'parties','purchase',p.branch_id,p.id::text,md5(to_jsonb(p)::text),
 CASE WHEN s.id IS NULL THEN 'PARTY_IDENTITY_CONTRADICTION' ELSE 'PARTY_HISTORIC_ALLOCATION_UNVERIFIED' END,NULL
 FROM public.purchases p LEFT JOIN public.suppliers s ON s.id=p.supplier_id AND s.branch_id=p.branch_id
 WHERE p.branch_id=ANY(p_scope) AND (p.supplier_id IS NOT NULL OR p.payment_method::text='credit')
 UNION ALL SELECT 'parties','supplier_opening',o.branch_id,o.id::text,md5(to_jsonb(o)::text),
 CASE WHEN s.id IS NULL THEN 'PARTY_IDENTITY_CONTRADICTION' ELSE 'PARTY_HISTORIC_ALLOCATION_UNVERIFIED' END,NULL
 FROM public.supplier_opening_balances o LEFT JOIN public.suppliers s ON s.id=o.supplier_id AND s.branch_id=o.branch_id WHERE o.branch_id=ANY(p_scope)
 UNION ALL SELECT 'parties','supplier_payment',p.branch_id,p.id::text,md5(to_jsonb(p)::text),
 CASE WHEN s.id IS NULL THEN 'PARTY_IDENTITY_CONTRADICTION' WHEN p.allocation_mode IS DISTINCT FROM 'managed' THEN 'SUPPLIER_LEGACY_ALLOCATION_UNRECORDED' ELSE 'PARTY_HISTORIC_ALLOCATION_UNVERIFIED' END,NULL
 FROM public.supplier_payments p LEFT JOIN public.suppliers s ON s.id=p.supplier_id AND s.branch_id=p.branch_id WHERE p.branch_id=ANY(p_scope)
 UNION ALL SELECT 'parties','supplier_allocation',x.branch_id,x.id::text,md5(to_jsonb(x)::text),
 CASE WHEN p.id IS NULL OR (x.target_type='purchase' AND pu.id IS NULL) OR (x.target_type='opening_balance' AND op.id IS NULL) THEN 'SUPPLIER_ALLOCATION_CONTRADICTION'
 ELSE 'PARTY_HISTORIC_ALLOCATION_UNVERIFIED' END,NULL
 FROM public.supplier_payment_allocations x LEFT JOIN public.supplier_payments p ON p.id=x.supplier_payment_id AND p.branch_id=x.branch_id AND p.supplier_id=x.supplier_id
 LEFT JOIN public.purchases pu ON pu.id=x.purchase_id AND pu.branch_id=x.branch_id AND pu.supplier_id=x.supplier_id
 LEFT JOIN public.supplier_opening_balances op ON op.id=x.opening_balance_id AND op.branch_id=x.branch_id AND op.supplier_id=x.supplier_id WHERE x.branch_id=ANY(p_scope)
 UNION ALL SELECT 'stock','warehouse',w.branch_id,w.id::text,md5(to_jsonb(w)::text),'PHYSICAL_COUNT_EVIDENCE_REQUIRED',NULL
 FROM public.warehouses w WHERE w.branch_id=ANY(p_scope)
 UNION ALL SELECT 'stock','product',p.branch_id,p.id::text,md5(to_jsonb(p)::text),'PHYSICAL_COUNT_EVIDENCE_REQUIRED',NULL
 FROM public.products p WHERE p.branch_id=ANY(p_scope)
 UNION ALL SELECT 'stock','product_unit',p.branch_id,u.id::text,md5(to_jsonb(u)::text),'PHYSICAL_COUNT_EVIDENCE_REQUIRED',NULL
 FROM public.product_units u JOIN public.products p ON p.id=u.product_id WHERE p.branch_id=ANY(p_scope)
 UNION ALL SELECT 'stock','raw_material',r.branch_id,r.id::text,md5(to_jsonb(r)::text),
 CASE WHEN r.unit_id IS NULL THEN 'RAW_MEASUREMENT_UNIT_MISSING' ELSE 'PHYSICAL_COUNT_EVIDENCE_REQUIRED' END,NULL
 FROM public.raw_materials r WHERE r.branch_id=ANY(p_scope)
 UNION ALL SELECT 'stock','inventory_unit',u.branch_id,u.id::text,md5(to_jsonb(u)::text),'PHYSICAL_COUNT_EVIDENCE_REQUIRED',NULL
 FROM public.inventory_units u WHERE u.branch_id=ANY(p_scope)
 UNION ALL SELECT 'stock','product_lot',b.branch_id,b.id::text,md5(to_jsonb(b)::text),
 CASE WHEN p.id IS NULL OR w.id IS NULL THEN 'STOCK_COORDINATE_CONTRADICTION' ELSE 'PHYSICAL_COUNT_EVIDENCE_REQUIRED' END,NULL
 FROM public.inventory_batches b LEFT JOIN public.products p ON p.id=b.product_id AND p.branch_id=b.branch_id
 LEFT JOIN public.warehouses w ON w.id=b.warehouse_id AND w.branch_id=b.branch_id WHERE b.branch_id=ANY(p_scope)
 UNION ALL SELECT 'stock','raw_lot',b.branch_id,b.id::text,md5(to_jsonb(b)::text),
 CASE WHEN r.id IS NULL OR w.id IS NULL OR r.unit_id IS NULL THEN 'STOCK_COORDINATE_CONTRADICTION' ELSE 'PHYSICAL_COUNT_EVIDENCE_REQUIRED' END,NULL
 FROM public.raw_material_batches b LEFT JOIN public.raw_materials r ON r.id=b.raw_material_id AND r.branch_id=b.branch_id
 LEFT JOIN public.warehouses w ON w.id=b.warehouse_id AND w.branch_id=b.branch_id WHERE b.branch_id=ANY(p_scope)
 UNION ALL SELECT 'stock','unit_lot',b.branch_id,b.id::text,md5(to_jsonb(b)::text),
 CASE WHEN u.id IS NULL OR w.id IS NULL THEN 'STOCK_COORDINATE_CONTRADICTION' ELSE 'PHYSICAL_COUNT_EVIDENCE_REQUIRED' END,NULL
 FROM public.inventory_unit_batches b LEFT JOIN public.inventory_units u ON u.id=b.unit_id AND u.branch_id=b.branch_id
 LEFT JOIN public.warehouses w ON w.id=b.warehouse_id AND w.branch_id=b.branch_id WHERE b.branch_id=ANY(p_scope)
 UNION ALL SELECT 'stock','product_mirror',i.branch_id,i.product_id::text||':'||i.warehouse_id::text,md5(to_jsonb(i)::text),
 CASE WHEN p.id IS NULL OR w.id IS NULL THEN 'STOCK_COORDINATE_CONTRADICTION' ELSE 'PHYSICAL_COUNT_EVIDENCE_REQUIRED' END,NULL
 FROM public.inventory i LEFT JOIN public.products p ON p.id=i.product_id AND p.branch_id=i.branch_id
 LEFT JOIN public.warehouses w ON w.id=i.warehouse_id AND w.branch_id=i.branch_id WHERE i.branch_id=ANY(p_scope)
 UNION ALL SELECT 'stock','raw_mirror',i.branch_id,i.raw_material_id::text,md5(to_jsonb(i)::text),
 CASE WHEN r.id IS NULL OR r.unit_id IS NULL THEN 'STOCK_COORDINATE_CONTRADICTION' ELSE 'PHYSICAL_COUNT_EVIDENCE_REQUIRED' END,NULL
 FROM public.raw_material_inventory i LEFT JOIN public.raw_materials r ON r.id=i.raw_material_id AND r.branch_id=i.branch_id WHERE i.branch_id=ANY(p_scope)
 UNION ALL SELECT 'stock','raw_warehouse_mirror',i.branch_id,i.raw_material_id::text||':'||COALESCE(i.warehouse_id::text,'unscoped'),md5(to_jsonb(i)::text),
 CASE WHEN r.id IS NULL OR r.unit_id IS NULL OR w.id IS NULL THEN 'STOCK_COORDINATE_CONTRADICTION' ELSE 'PHYSICAL_COUNT_EVIDENCE_REQUIRED' END,NULL
 FROM public.raw_material_warehouse_inventory i LEFT JOIN public.raw_materials r ON r.id=i.raw_material_id AND r.branch_id=i.branch_id
 LEFT JOIN public.warehouses w ON w.id=i.warehouse_id AND w.branch_id=i.branch_id WHERE i.branch_id=ANY(p_scope)
 UNION ALL SELECT 'stock','raw_fifo_debt',d.branch_id,d.id::text,md5(to_jsonb(d)::text),'RAW_DEBT_HISTORY_UNVERIFIED',NULL
 FROM public.raw_fifo_debts d WHERE d.branch_id=ANY(p_scope)
 UNION ALL SELECT 'stock','raw_fifo_settlement',d.branch_id,x.id::text,md5(to_jsonb(x)::text),'RAW_DEBT_SETTLEMENT_HISTORY_UNVERIFIED',NULL
 FROM public.raw_fifo_settlements x JOIN public.raw_fifo_debts d ON d.id=x.debt_id WHERE d.branch_id=ANY(p_scope)
 UNION ALL SELECT 'open_work','shift',s.branch_id,s.id::text,md5(to_jsonb(s)::text),'CURRENT_OPEN_WORK_REVIEW_REQUIRED',NULL
 FROM public.shifts s WHERE s.branch_id=ANY(p_scope) AND s.status IS DISTINCT FROM 'closed'
 UNION ALL SELECT 'open_work','order',o.branch_id,o.id::text,md5(to_jsonb(o)::text),'CURRENT_OPEN_WORK_REVIEW_REQUIRED',NULL
 FROM public.orders o WHERE o.branch_id=ANY(p_scope) AND o.status IN('open','held')
 UNION ALL SELECT 'open_work','stock_count',c.branch_id,c.id::text,md5(to_jsonb(c)::text),'CURRENT_OPEN_WORK_REVIEW_REQUIRED',NULL
 FROM public.stock_counts c WHERE c.branch_id=ANY(p_scope) AND c.status IN('draft','submitted','approved')
 UNION ALL SELECT 'open_work','waste',w.branch_id,w.id::text,md5(to_jsonb(w)::text),'CURRENT_OPEN_WORK_REVIEW_REQUIRED',NULL
 FROM public.waste_entries w WHERE w.branch_id=ANY(p_scope) AND w.status='pending'
 UNION ALL SELECT 'open_work','approval',x.branch_id,x.id::text,md5(to_jsonb(x)::text),'CURRENT_OPEN_WORK_REVIEW_REQUIRED',NULL
 FROM public.approval_requests x WHERE x.branch_id=ANY(p_scope) AND x.status IN('pending','approved')
 UNION ALL SELECT 'open_work','purchase_request',p.branch_id,p.id::text,md5(to_jsonb(p)::text),'CURRENT_OPEN_WORK_REVIEW_REQUIRED',NULL
 FROM public.purchase_requests p WHERE p.branch_id=ANY(p_scope) AND p.status NOT IN('ordered','rejected','cancelled')
 UNION ALL SELECT 'open_work','rfq',p.branch_id,p.id::text,md5(to_jsonb(p)::text),'CURRENT_OPEN_WORK_REVIEW_REQUIRED',NULL
 FROM public.rfqs p WHERE p.branch_id=ANY(p_scope) AND p.status NOT IN('awarded','cancelled')
 UNION ALL SELECT 'open_work','production_order',p.branch_id,p.id::text,md5(to_jsonb(p)::text),'CURRENT_OPEN_WORK_REVIEW_REQUIRED',NULL
 FROM public.production_orders p WHERE p.branch_id=ANY(p_scope) AND p.status IN('planned','in_progress')
 UNION ALL SELECT 'open_work','purchase',p.branch_id,p.id::text,md5(to_jsonb(p)::text),
 CASE WHEN w.id IS NULL THEN 'PURCHASE_WAREHOUSE_CONTRADICTION' ELSE 'CURRENT_OPEN_WORK_REVIEW_REQUIRED' END,NULL
 FROM public.purchases p LEFT JOIN public.warehouses w ON w.id=p.warehouse_id AND w.branch_id=p.branch_id
 WHERE p.branch_id=ANY(p_scope) AND p.status NOT IN('completed','returned','cancelled')
 UNION ALL SELECT 'open_work','order_item',o.branch_id,i.id::text,md5(to_jsonb(i)::text),
 CASE WHEN p.id IS NULL THEN 'ORDER_PRODUCT_SCOPE_CONTRADICTION' ELSE 'CURRENT_OPEN_WORK_REVIEW_REQUIRED' END,NULL
 FROM public.order_items i JOIN public.orders o ON o.id=i.order_id LEFT JOIN public.products p ON p.id=i.product_id AND p.branch_id=o.branch_id
 WHERE o.branch_id=ANY(p_scope) AND o.status IN('open','held')
 UNION ALL SELECT 'open_work','stock_count_item',c.branch_id,i.id::text,md5(to_jsonb(i)::text),'CURRENT_OPEN_WORK_REVIEW_REQUIRED',NULL
 FROM public.stock_count_items i JOIN public.stock_counts c ON c.id=i.stock_count_id
 WHERE c.branch_id=ANY(p_scope) AND c.status IN('draft','submitted','approved')
 UNION ALL SELECT 'open_work','warehouse_transfer',t.branch_id,t.id::text,md5(to_jsonb(t)::text),
 CASE WHEN NOT t.to_branch_id=ANY(p_scope) OR fw.id IS NULL OR tw.id IS NULL THEN 'TRANSFER_SCOPE_CONTRADICTION' ELSE 'CURRENT_OPEN_WORK_REVIEW_REQUIRED' END,NULL
 FROM public.warehouse_transfers t LEFT JOIN public.warehouses fw ON fw.id=t.from_warehouse_id AND fw.branch_id=t.branch_id
 LEFT JOIN public.warehouses tw ON tw.id=t.to_warehouse_id AND tw.branch_id=t.to_branch_id AND tw.branch_id=ANY(p_scope)
 WHERE t.branch_id=ANY(p_scope) AND t.status NOT IN('approved','rejected')
 UNION ALL SELECT 'open_work','warehouse_transfer_item',t.branch_id,i.id::text,md5(to_jsonb(i)::text),'CURRENT_OPEN_WORK_REVIEW_REQUIRED',NULL
 FROM public.warehouse_transfer_items i JOIN public.warehouse_transfers t ON t.id=i.transfer_id
 WHERE t.branch_id=ANY(p_scope) AND t.to_branch_id=ANY(p_scope) AND t.status NOT IN('approved','rejected')
 ), categorized AS MATERIALIZED (
 SELECT c.*,(group_kind IN('parties','settlements') AND kind NOT IN('customer','supplier')) AS bundled
 FROM candidate c
 ), invalid AS (
 SELECT 1 FROM categorized WHERE source_id IS NULL OR source_digest IS NULL OR branch_id IS NULL
 UNION ALL SELECT 1 FROM categorized GROUP BY group_kind,kind,branch_id,source_id HAVING count(*)<>1
 ), exact_coordinates AS (
 SELECT group_kind,kind,branch_id,source_id,source_digest,blocker,account_display,1::bigint source_count FROM categorized WHERE NOT bundled
 UNION ALL
 SELECT group_kind,kind,branch_id,'bounded_record_set:'||blocker,
 md5(string_agg(source_id||':'||source_digest,',' ORDER BY source_id,source_digest)),
 blocker,NULL::jsonb,count(*) FROM categorized WHERE bundled GROUP BY group_kind,kind,branch_id,blocker
 ), bounded AS (SELECT * FROM exact_coordinates LIMIT 20001)

 SELECT count(*),EXISTS(SELECT 1 FROM invalid),CASE WHEN count(*)<=20000 THEN COALESCE(jsonb_agg(jsonb_build_object(
 'group',group_kind,'kind',kind,'branch_id',branch_id,'id',source_id,'digest',source_digest,'blocker',blocker,'account',account_display,'source_count',source_count
 ) ORDER BY group_kind,kind,branch_id,source_id),'[]'::jsonb) END INTO n,invalid_source,coords FROM bounded;
 IF n>20000 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_COORDINATE_LIMIT'); END IF;
 IF invalid_source OR EXISTS(SELECT 1 FROM jsonb_array_elements(coords)x WHERE x->>'id' IS NULL OR x->>'digest' IS NULL)
 OR EXISTS(SELECT 1 FROM jsonb_array_elements(coords)x GROUP BY x->>'group',x->>'kind',x->>'branch_id',x->>'id' HAVING count(*)<>1)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_COORDINATE_SOURCE_UNKNOWN'); END IF;
 SELECT jsonb_object_agg(b::text,to_jsonb(r.evidence_revision)) INTO revisions FROM unnest(p_scope)b
 LEFT JOIN private.fiscal_period_registry r ON r.organization_id=p_org AND r.branch_id=b;
 SELECT jsonb_object_agg(b::text,jsonb_build_object(
 'treasury_accounts',(SELECT COALESCE(sum((x->>'source_count')::bigint),0) FROM jsonb_array_elements(coords)x WHERE x->>'branch_id'=b::text AND x->>'group'='treasury'),
 'gl_records',(SELECT COALESCE(sum((x->>'source_count')::bigint),0) FROM jsonb_array_elements(coords)x WHERE x->>'branch_id'=b::text AND x->>'group'='gl'),
 'settlement_records',(SELECT COALESCE(sum((x->>'source_count')::bigint),0) FROM jsonb_array_elements(coords)x WHERE x->>'branch_id'=b::text AND x->>'group'='settlements'),
 'party_records',(SELECT COALESCE(sum((x->>'source_count')::bigint),0) FROM jsonb_array_elements(coords)x WHERE x->>'branch_id'=b::text AND x->>'group'='parties'),
 'stock_records',(SELECT COALESCE(sum((x->>'source_count')::bigint),0) FROM jsonb_array_elements(coords)x WHERE x->>'branch_id'=b::text AND x->>'group'='stock'),
 'open_work_records',(SELECT COALESCE(sum((x->>'source_count')::bigint),0) FROM jsonb_array_elements(coords)x WHERE x->>'branch_id'=b::text AND x->>'group'='open_work'),
 'scope_conflicts',(SELECT COALESCE(sum((x->>'source_count')::bigint),0) FROM jsonb_array_elements(coords)x WHERE x->>'branch_id'=b::text AND x->>'blocker' LIKE '%CONTRADICTION')))
 INTO summary FROM unnest(p_scope)b;
 digest:=md5(jsonb_build_object('archive',a.id,'archive_digest',a.source_digest,'scope',p_scope,'revisions',revisions,'current_manifest',coords,'summary',summary)::text);
 RETURN jsonb_build_object('success',true,'manifest',coords,'manifest_digest',digest,'registry_revisions',revisions,'summary',summary);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_late_coordinate_manifest(uuid,uuid,uuid[]) FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION private.fiscal_late_coordinate_review_result(a private.fiscal_late_observed_archive,r private.fiscal_late_coordinate_review)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE accounts jsonb;prior private.fiscal_late_coordinate_proposal%ROWTYPE;
BEGIN
 IF r.id IS NULL OR r.archive_id<>a.id OR r.owner_id<>auth.uid() OR r.archive_digest<>a.source_digest
 OR r.manifest_digest IS DISTINCT FROM md5(jsonb_build_object('archive',a.id,'archive_digest',a.source_digest,'scope',a.branch_scope,
 'revisions',r.registry_revisions,'current_manifest',r.manifest,'summary',r.summary)::text)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_COORDINATE_SOURCE_UNKNOWN'); END IF;
 SELECT COALESCE(jsonb_agg(jsonb_build_object('key',md5(r.id::text||':'||(x->>'branch_id')||':'||(x->>'id')),
 'branch_id',x->>'branch_id','label',x->'account'->>'label','type',x->'account'->>'type',
 'scope_valid',x->'account'->'scope_valid','physical_amount_known',false,
 'reporting_zero_candidate_available',COALESCE(x->'account'->>'type'='cash' AND x->'account'->>'scope_valid'='true'
 AND EXISTS(SELECT 1 FROM private.fiscal_late_observed_close c WHERE c.archive_id=a.id AND c.branch_id::text=x->>'branch_id' AND c.business_date=a.through_date AND c.source_status='missing'),false)
 ) ORDER BY x->>'branch_id',x->'account'->>'label',x->>'id'),'[]'::jsonb)
 INTO accounts FROM jsonb_array_elements(r.manifest)x WHERE x->>'group'='treasury' AND x->>'kind'='account';
 SELECT * INTO prior FROM private.fiscal_late_coordinate_proposal WHERE review_id=r.id AND owner_id=auth.uid() ORDER BY submitted_at DESC,id DESC LIMIT 1;
 RETURN jsonb_build_object('success',true,'available',true,'review_reference',r.id,'manifest_digest',r.manifest_digest,
 'archive_reference',a.id,'archive_digest',a.source_digest,'base_proposal_digest',r.base_proposal_digest,'observed_at',r.observed_at,'opening_date',a.through_date+1,
 'accounts',accounts,'branch_summary',r.summary,'previous_proposal_digest',prior.proposal_digest,'previous_choices',prior.choices,
 'observation_class','current_recorded_sources_after_cutoff','record_counts_not_balances',true,'historically_certified',false,
 'physical_holdings_assessed',false,'whole_holdings_assessed',false,'owner_confirmation_available',false,'ready',false,'receipt_created',false);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_late_coordinate_review_result(private.fiscal_late_observed_archive,private.fiscal_late_coordinate_review) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.get_fiscal_late_coordinate_review(p_branch_id uuid,p_archive_id uuid,p_source_digest text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE a private.fiscal_late_observed_archive%ROWTYPE;r private.fiscal_late_coordinate_review%ROWTYPE;
BEGIN
 a:=private.fiscal_late_archive_for_owner(p_branch_id,p_archive_id,p_source_digest);
 IF a.id IS NULL OR NOT private.fiscal_late_coordinate_permissions()
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_COORDINATE_ACCESS_REQUIRED'); END IF;
 SELECT * INTO r FROM private.fiscal_late_coordinate_review WHERE archive_id=a.id AND owner_id=auth.uid() ORDER BY observed_at DESC,id DESC LIMIT 1;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',true,'available',false,'ready',false); END IF;
 RETURN private.fiscal_late_coordinate_review_result(a,r);
END; $$;

CREATE FUNCTION public.capture_fiscal_late_coordinate_review(p_branch_id uuid,p_archive_id uuid,p_source_digest text,p_request_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE a private.fiscal_late_observed_archive%ROWTYPE;r private.fiscal_late_coordinate_review%ROWTYPE;census jsonb;base_digest text;
BEGIN
 a:=private.fiscal_late_archive_for_owner(p_branch_id,p_archive_id,p_source_digest);
 IF a.id IS NULL OR NOT private.fiscal_late_coordinate_permissions() THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_COORDINATE_ACCESS_REQUIRED'); END IF;
 IF p_request_id IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REQUEST_REQUIRED'); END IF;
 PERFORM 1 FROM public.organizations WHERE id=a.organization_id AND is_active FOR UPDATE NOWAIT;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_COORDINATE_SCOPE_UNKNOWN'); END IF;
 a:=private.fiscal_late_archive_for_owner(p_branch_id,p_archive_id,p_source_digest);
 IF a.id IS NULL OR NOT private.fiscal_late_coordinate_permissions() THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_COORDINATE_ACCESS_REQUIRED'); END IF;
 IF EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=a.organization_id)
 OR EXISTS(SELECT 1 FROM private.fiscal_period_registry WHERE organization_id=a.organization_id AND sealed_through IS NOT NULL)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PERIOD_ALREADY_BOUND'); END IF;
 SELECT * INTO r FROM private.fiscal_late_coordinate_review WHERE archive_id=a.id AND request_id=p_request_id;
 IF FOUND THEN
  IF r.owner_id<>auth.uid() OR r.archive_digest<>a.source_digest THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REQUEST_CONFLICT'); END IF;
  RETURN private.fiscal_late_coordinate_review_result(a,r)||jsonb_build_object('replay',true);
 END IF;
 census:=private.fiscal_late_coordinate_manifest(a.id,a.organization_id,a.branch_scope);
 IF census->>'success' IS DISTINCT FROM 'true' THEN RETURN census; END IF;
 SELECT p.proposal_digest INTO base_digest FROM private.fiscal_late_opening_proposal p WHERE p.archive_id=a.id AND p.owner_id=auth.uid() ORDER BY p.submitted_at DESC,p.id DESC LIMIT 1;
 INSERT INTO private.fiscal_late_coordinate_review(archive_id,owner_id,request_id,archive_digest,base_proposal_digest,manifest_digest,registry_revisions,manifest,summary)
 VALUES(a.id,auth.uid(),p_request_id,a.source_digest,base_digest,census->>'manifest_digest',census->'registry_revisions',census->'manifest',census->'summary') RETURNING * INTO r;
 RETURN private.fiscal_late_coordinate_review_result(a,r)||jsonb_build_object('replay',false);
EXCEPTION WHEN lock_not_available THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SOURCE_SCOPE_BUSY');
WHEN OTHERS THEN RAISE LOG 'late coordinate capture SQLSTATE %',SQLSTATE;RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_COORDINATE_CAPTURE_FAILED');
END; $$;

CREATE FUNCTION public.save_fiscal_late_coordinate_proposal(p_branch_id uuid,p_archive_id uuid,p_source_digest text,p_review_id uuid,p_manifest_digest text,p_request_id uuid,p_choices jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE a private.fiscal_late_observed_archive%ROWTYPE;r private.fiscal_late_coordinate_review%ROWTYPE;prior private.fiscal_late_coordinate_proposal%ROWTYPE;
 sanitized jsonb;census jsonb;base_digest text;accounts jsonb;row_info jsonb;choice jsonb;key text;mode text;branch uuid;amount numeric;new_docs integer:=0;zeros integer:=0;kept integer:=0;deferred integer:=0;
BEGIN
 a:=private.fiscal_late_archive_for_owner(p_branch_id,p_archive_id,p_source_digest);
 IF a.id IS NULL OR NOT private.fiscal_late_coordinate_permissions() THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_COORDINATE_ACCESS_REQUIRED'); END IF;
 IF p_request_id IS NULL OR p_review_id IS NULL OR p_manifest_digest IS NULL OR jsonb_typeof(p_choices) IS DISTINCT FROM 'object' OR octet_length(p_choices::text)>1048576
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_COORDINATE_PROPOSAL_INVALID'); END IF;
 PERFORM 1 FROM public.organizations WHERE id=a.organization_id AND is_active FOR UPDATE NOWAIT;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_COORDINATE_SCOPE_UNKNOWN'); END IF;
 a:=private.fiscal_late_archive_for_owner(p_branch_id,p_archive_id,p_source_digest);
 IF a.id IS NULL OR NOT private.fiscal_late_coordinate_permissions() THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_COORDINATE_ACCESS_REQUIRED'); END IF;
 IF EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=a.organization_id)
 OR EXISTS(SELECT 1 FROM private.fiscal_period_registry WHERE organization_id=a.organization_id AND sealed_through IS NOT NULL)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PERIOD_ALREADY_BOUND'); END IF;
 SELECT * INTO r FROM private.fiscal_late_coordinate_review WHERE id=p_review_id AND archive_id=a.id AND owner_id=auth.uid() AND manifest_digest=p_manifest_digest;
 sanitized:=private.fiscal_late_coordinate_review_result(a,r);
 IF sanitized->>'success' IS DISTINCT FROM 'true' THEN RETURN sanitized; END IF;
 accounts:=sanitized->'accounts';
 IF (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(p_choices) k) IS DISTINCT FROM ARRAY['accounts','branches']
 OR jsonb_typeof(p_choices->'accounts') IS DISTINCT FROM 'object' OR jsonb_typeof(p_choices->'branches') IS DISTINCT FROM 'object'
 OR (SELECT COALESCE(array_agg(k ORDER BY k),ARRAY[]::text[]) FROM jsonb_object_keys(p_choices->'accounts')k)
 IS DISTINCT FROM (SELECT COALESCE(array_agg(x->>'key' ORDER BY x->>'key'),ARRAY[]::text[]) FROM jsonb_array_elements(accounts)x)
 OR (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(p_choices->'branches')k)
 IS DISTINCT FROM (SELECT array_agg(b::text ORDER BY b::text) FROM unnest(a.branch_scope)b)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_COORDINATE_SCOPE_INVALID'); END IF;
 FOREACH branch IN ARRAY a.branch_scope LOOP
  IF p_choices->'branches'->branch::text IS DISTINCT FROM jsonb_build_object('gl','preserve_known','settlements','preserve_known','parties','preserve_known','stock','preserve_known','open_work','preserve_known')
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_KNOWN_OBLIGATIONS_MUST_BE_PRESERVED'); END IF;
 END LOOP;
 FOR row_info IN SELECT value FROM jsonb_array_elements(accounts) LOOP
  key:=row_info->>'key';choice:=p_choices->'accounts'->key;mode:=choice->>'mode';
  IF jsonb_typeof(choice) IS DISTINCT FROM 'object' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_COORDINATE_PROPOSAL_INVALID'); END IF;
  IF mode='defer_unverified' AND (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(choice)k)=ARRAY['mode'] THEN deferred:=deferred+1;
  ELSIF row_info->>'scope_valid' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_COORDINATE_SCOPE_INVALID');
  ELSIF mode='carry_recorded' AND (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(choice)k)=ARRAY['mode'] THEN kept:=kept+1;
  ELSIF mode='owner_document_candidate' AND row_info->>'type' IN('cash','bank')
  AND (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(choice)k)=ARRAY['amount','mode','opening_date','reference']
  AND jsonb_typeof(choice->'amount')='number' AND jsonb_typeof(choice->'reference')='string'
  AND choice->>'opening_date'=(a.through_date+1)::text AND length(btrim(choice->>'reference')) BETWEEN 3 AND 512 THEN
   amount:=(choice->>'amount')::numeric;
   IF abs(amount)>999999999999.99 OR amount<>round(amount,2) OR (row_info->>'type'='cash' AND amount<0)
   THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_OPENING_AMOUNT_INVALID'); END IF;
   new_docs:=new_docs+1;
  ELSIF mode='default_zero_unverified' AND row_info->>'reporting_zero_candidate_available'='true'
   AND (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(choice)k)=ARRAY['amount','mode','reason']
   AND choice->'amount'='0'::jsonb AND jsonb_typeof(choice->'reason')='string' AND length(btrim(choice->>'reason')) BETWEEN 3 AND 512 THEN zeros:=zeros+1;
  ELSE RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_COORDINATE_DECISION_UNSUPPORTED'); END IF;
 END LOOP;
 SELECT * INTO prior FROM private.fiscal_late_coordinate_proposal WHERE review_id=r.id AND request_id=p_request_id;
 IF FOUND THEN
  IF prior.owner_id<>auth.uid() OR prior.manifest_digest<>r.manifest_digest OR prior.choices<>p_choices THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REQUEST_CONFLICT'); END IF;
 ELSE
  -- Re-evaluate the exact same current observational sources before saving a
  -- new proposal. This is not a committed all-writer lock or a fiscal seal.
  SELECT p.proposal_digest INTO base_digest FROM private.fiscal_late_opening_proposal p WHERE p.archive_id=a.id AND p.owner_id=auth.uid() ORDER BY p.submitted_at DESC,p.id DESC LIMIT 1;
  IF base_digest IS DISTINCT FROM r.base_proposal_digest THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_BRANCH_PROPOSAL_CHANGED'); END IF;
  census:=private.fiscal_late_coordinate_manifest(a.id,a.organization_id,a.branch_scope);
  IF census->>'success' IS DISTINCT FROM 'true' THEN RETURN census; END IF;
  IF census->>'manifest_digest' IS DISTINCT FROM r.manifest_digest THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_COORDINATE_SOURCE_CHANGED'); END IF;
  INSERT INTO private.fiscal_late_coordinate_proposal(review_id,owner_id,request_id,manifest_digest,choices,proposal_digest)
  VALUES(r.id,auth.uid(),p_request_id,r.manifest_digest,p_choices,md5(jsonb_build_object('review',r.id,'archive',a.id,'manifest',r.manifest_digest,'base_proposal_digest',r.base_proposal_digest,'owner',auth.uid(),'choices',p_choices)::text))
  RETURNING * INTO prior;
 END IF;
 RETURN jsonb_build_object('success',true,'proposal_digest',prior.proposal_digest,'submitted_at',prior.submitted_at,'opening_date',a.through_date+1,
 'owner_document_candidates',new_docs,'explicit_reporting_zero_candidates',zeros,'carry_recorded_candidates',kept,'deferred_unknown',deferred,
 'known_obligations_preserved',true,'supersedes_branch_proposal_detail',r.base_proposal_digest IS NOT NULL,'ready',false,'historically_certified',false,'whole_holdings_assessed',false,'owner_confirmation_available',false,
 'opening_applied',false,'receipt_created',false);
EXCEPTION WHEN lock_not_available THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SOURCE_SCOPE_BUSY');
WHEN OTHERS THEN RAISE LOG 'late coordinate proposal SQLSTATE %',SQLSTATE;RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_COORDINATE_PROPOSAL_FAILED');
END; $$;
REVOKE ALL ON FUNCTION public.get_fiscal_late_coordinate_review(uuid,uuid,text),public.capture_fiscal_late_coordinate_review(uuid,uuid,text,uuid),public.save_fiscal_late_coordinate_proposal(uuid,uuid,text,uuid,text,uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_fiscal_late_coordinate_review(uuid,uuid,text),public.capture_fiscal_late_coordinate_review(uuid,uuid,text,uuid),public.save_fiscal_late_coordinate_proposal(uuid,uuid,text,uuid,text,uuid,jsonb) TO authenticated;
COMMIT;
