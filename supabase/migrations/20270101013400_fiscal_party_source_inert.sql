BEGIN;
-- Inert read-only observed obligation/receipt source inventory. No verified packet,
-- no historical balance calculation, no grants, no readiness or posting changes.
CREATE FUNCTION private.fiscal_inspect_party_evidence(p_org uuid,p_end date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE base jsonb; scope jsonb; result jsonb; n bigint; upper_bound timestamptz;
BEGIN
 base:=private.fiscal_inspect_saved_close_evidence(p_org,p_end);
 IF base->>'success' IS DISTINCT FROM 'true' THEN RETURN base; END IF;
 IF NOT COALESCE(public.can_permission('customers.view') AND public.can_permission('suppliers.view'),false) THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_PARTY_AUTH_REQUIRED');
 END IF;
 scope:=base->'branches';
 IF EXISTS(SELECT 1 FROM jsonb_each(scope) x WHERE x.value->>'candidate_start' IS NULL
     OR NOT pg_input_is_valid(x.value->>'candidate_start','date')
     OR (x.value->>'candidate_start')::date>p_end OR p_end-(x.value->>'candidate_start')::date>365) THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_BOUNDARY_UNVERIFIED');
 END IF;
 -- Preserve earlier possible carry obligations, and expose next-day candidates
 -- around the overnight boundary. These timestamps are NOT certified effective dates.
 upper_bound:=(p_end+2)::timestamp AT TIME ZONE 'Africa/Cairo';
 WITH observed AS (
  SELECT 'sale' kind,s.id,s.branch_id,s.created_at,md5(to_jsonb(s)::text) digest,
   CASE WHEN c.id IS NULL THEN NULL ELSE s.customer_id END party_id,c.customer_type::text current_party_kind,
   NULL::uuid payment_id,NULL::uuid target_id,NULL::uuid reversal_id,
   s.total amount,NULL::text event_kind,
   CASE WHEN c.id IS NULL THEN 'PARTY_IDENTITY_UNVERIFIED' ELSE 'SALE_RECORD_MUTABLE_HISTORY_UNVERIFIED' END blocker
  FROM public.sales s LEFT JOIN public.customers c ON c.id=s.customer_id AND c.branch_id=s.branch_id
  WHERE scope ? s.branch_id::text AND s.created_at<upper_bound AND s.customer_id IS NOT NULL
  UNION ALL
  SELECT 'customer_receipt',p.id,p.branch_id,p.created_at,md5(to_jsonb(p)::text),
   c.id,c.customer_type::text,p.id,CASE WHEN s.id IS NOT NULL THEN s.id END,NULL,p.amount,NULL,
   CASE WHEN c.id IS NULL THEN 'PARTY_IDENTITY_UNVERIFIED'
    WHEN p.sale_id IS NULL THEN 'CUSTOMER_ALLOCATION_UNRECORDED'
    WHEN s.id IS NULL THEN 'CUSTOMER_ALLOCATION_LINK_UNVERIFIED'
    ELSE 'CUSTOMER_ALLOCATION_AMOUNT_HISTORY_UNVERIFIED' END
  FROM public.customer_payments p LEFT JOIN public.customers c ON c.id=p.customer_id AND c.branch_id=p.branch_id
  LEFT JOIN public.sales s ON s.id=p.sale_id AND s.branch_id=p.branch_id AND s.customer_id=c.id
  WHERE scope ? p.branch_id::text AND p.created_at<upper_bound
  UNION ALL
  SELECT 'employee_historical_entry',e.id,e.branch_id,e.created_at,md5(to_jsonb(e)::text),
   c.id,c.customer_type::text,NULL,NULL,NULL,e.amount,e.entry_type,
   CASE WHEN c.id IS NULL OR c.customer_type IS DISTINCT FROM 'employee' THEN 'EMPLOYEE_IDENTITY_HISTORY_UNVERIFIED'
    ELSE 'EMPLOYEE_OPENING_ALLOCATION_HISTORY_UNVERIFIED' END
  FROM public.employee_receivable_entries e LEFT JOIN public.customers c ON c.id=e.customer_id AND c.branch_id=e.branch_id
  WHERE scope ? e.branch_id::text AND (e.created_at<upper_bound OR e.occurred_at<upper_bound)
  UNION ALL
  SELECT 'purchase',p.id,p.branch_id,p.created_at,md5(to_jsonb(p)::text),s.id,'supplier',NULL,NULL,NULL,p.total,NULL,
   CASE WHEN s.id IS NULL THEN 'PARTY_IDENTITY_UNVERIFIED' ELSE 'PURCHASE_RECORD_MUTABLE_HISTORY_UNVERIFIED' END
  FROM public.purchases p LEFT JOIN public.suppliers s ON s.id=p.supplier_id AND s.branch_id=p.branch_id
  WHERE scope ? p.branch_id::text AND p.created_at<upper_bound AND p.supplier_id IS NOT NULL
  UNION ALL
  SELECT 'supplier_opening',o.id,o.branch_id,o.created_at,md5(to_jsonb(o)::text),s.id,'supplier',NULL,NULL,NULL,o.amount,NULL,
   CASE WHEN s.id IS NULL THEN 'PARTY_IDENTITY_UNVERIFIED' ELSE 'SUPPLIER_OPENING_UNVERIFIED' END
  FROM public.supplier_opening_balances o LEFT JOIN public.suppliers s ON s.id=o.supplier_id AND s.branch_id=o.branch_id
  WHERE scope ? o.branch_id::text AND (o.created_at<upper_bound OR o.opening_date<=p_end)
  UNION ALL
  SELECT 'supplier_payment',p.id,p.branch_id,p.created_at,md5(to_jsonb(p)::text),s.id,'supplier',p.id,NULL,NULL,p.amount,p.allocation_mode,
   CASE WHEN s.id IS NULL THEN 'PARTY_IDENTITY_UNVERIFIED' WHEN p.allocation_mode IS DISTINCT FROM 'managed' THEN 'SUPPLIER_LEGACY_ALLOCATION_UNRECORDED'
    ELSE 'SUPPLIER_ALLOCATION_CUTOFF_UNVERIFIED' END
  FROM public.supplier_payments p LEFT JOIN public.suppliers s ON s.id=p.supplier_id AND s.branch_id=p.branch_id
  WHERE scope ? p.branch_id::text AND p.created_at<upper_bound
  UNION ALL
  SELECT 'supplier_allocation',a.id,a.branch_id,a.created_at,md5(to_jsonb(a)::text),s.id,'supplier',p.id,
   CASE WHEN a.target_type='purchase' THEN pu.id ELSE op.id END,
   rev.id,a.amount,a.event_type,
   CASE WHEN s.id IS NULL OR p.id IS NULL OR p.allocation_mode IS DISTINCT FROM 'managed' THEN 'SUPPLIER_PAYMENT_LINK_UNVERIFIED'
    WHEN (a.target_type='purchase' AND pu.id IS NULL) OR (a.target_type='opening_balance' AND op.id IS NULL) THEN 'SUPPLIER_TARGET_LINK_UNVERIFIED'
    WHEN a.event_type='unapply' AND rev.id IS NULL THEN 'SUPPLIER_REVERSAL_LINK_UNVERIFIED'
    ELSE 'SUPPLIER_ALLOCATION_CUTOFF_UNVERIFIED' END
  FROM public.supplier_payment_allocations a
  LEFT JOIN public.suppliers s ON s.id=a.supplier_id AND s.branch_id=a.branch_id
  LEFT JOIN public.supplier_payments p ON p.id=a.supplier_payment_id AND p.branch_id=a.branch_id AND p.supplier_id=s.id
  LEFT JOIN public.purchases pu ON pu.id=a.purchase_id AND pu.branch_id=a.branch_id AND pu.supplier_id=s.id
  LEFT JOIN public.supplier_opening_balances op ON op.id=a.opening_balance_id AND op.branch_id=a.branch_id AND op.supplier_id=s.id
  LEFT JOIN public.supplier_payment_allocations rev ON rev.id=a.reverses_allocation_id AND rev.branch_id=a.branch_id
    AND rev.supplier_id=s.id AND rev.supplier_payment_id=p.id AND rev.event_type='apply' AND rev.target_type=a.target_type
    AND rev.purchase_id IS NOT DISTINCT FROM a.purchase_id AND rev.opening_balance_id IS NOT DISTINCT FROM a.opening_balance_id
    AND rev.amount>=a.amount AND rev.created_at<=a.created_at
  WHERE scope ? a.branch_id::text AND a.created_at<upper_bound
 ), bounded AS (
  SELECT * FROM observed LIMIT 20001
 ), payload AS (
  SELECT o.*,
   CASE WHEN o.kind='employee_historical_entry' THEN (SELECT e.occurred_at::text FROM public.employee_receivable_entries e WHERE e.id=o.id AND e.branch_id=o.branch_id)
    WHEN o.kind='supplier_opening' THEN (SELECT e.opening_date::text FROM public.supplier_opening_balances e WHERE e.id=o.id AND e.branch_id=o.branch_id) END recorded_source_date,
   CASE WHEN o.kind='supplier_allocation' AND o.party_id IS NOT NULL THEN (SELECT e.target_reference FROM public.supplier_payment_allocations e WHERE e.id=o.id AND e.branch_id=o.branch_id) END recorded_target_reference,
   (SELECT CASE WHEN count(*)=1 THEN min(w->>'business_date') END
    FROM jsonb_array_elements(scope->o.branch_id::text->'sources') w
    WHERE w->>'blocker' IS NULL AND o.created_at >= (w->>'window_start')::timestamptz
      AND o.created_at < (w->>'window_end')::timestamptz) observed_work_date,
   CASE WHEN o.kind IN('customer_receipt','supplier_payment') AND o.party_id IS NOT NULL THEN
    (SELECT COALESCE(jsonb_agg(jsonb_build_object('id',j.id,'digest',md5(to_jsonb(j)::text),'reference_type',j.reference_type)
     ORDER BY j.id),'[]'::jsonb) FROM public.journal_entries j
     WHERE j.branch_id=o.branch_id AND j.reference_id=o.id
       AND j.reference_type=CASE WHEN o.kind='customer_receipt' THEN 'payment' ELSE 'supplier_payment' END)
   END journals
  FROM bounded o
 )
 SELECT count(*),CASE WHEN count(*)<=20000 THEN COALESCE(jsonb_agg(jsonb_build_object(
   'kind',kind,'id',id,'branch_id',branch_id,'digest',digest,'recorded_at',created_at,
   'current_party_kind',current_party_kind,'party_id',party_id,'payment_id',payment_id,
   'target_id',target_id,'reverses_allocation_id',reversal_id,'observed_row_amount',amount,
   'event_kind',event_kind,'recorded_source_date',recorded_source_date,'recorded_target_reference',recorded_target_reference,'observed_work_date',observed_work_date,'journal_sources',journals,
   'blocker',blocker,'verified_historical_amount',NULL) ORDER BY created_at,kind,id),'[]'::jsonb) END
 INTO n,result FROM payload;
 IF n>20000 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PARTY_SOURCE_LIMIT_REQUIRES_REVIEW'); END IF;
 RETURN jsonb_build_object('success',true,'ready',false,'observed_only',true,'period_end',p_end,
  'sources',result,'verified_receivables',NULL,'verified_payables',NULL,'verified_employee_receivables',NULL,
  'blockers',jsonb_build_array('FISCAL_OPENING_UNVERIFIED','FISCAL_PARTY_IDENTITY_HISTORY_UNVERIFIED',
  'FISCAL_PARTY_ALLOCATION_CUTOFF_UNVERIFIED','FISCAL_PARTY_REVERSAL_HISTORY_UNVERIFIED','FISCAL_PARTY_LEDGER_RECONCILIATION_UNVERIFIED','FISCAL_COMMITTED_FENCE_NOT_READY'));
END;
$$;
REVOKE ALL ON FUNCTION private.fiscal_inspect_party_evidence(uuid,date) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
