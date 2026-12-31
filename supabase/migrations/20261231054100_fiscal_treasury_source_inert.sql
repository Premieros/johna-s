-- Inert observed financial evidence only. No grants, posting, balance update,
-- verified packet, owner confirmation or readiness change.
BEGIN;
CREATE FUNCTION private.fiscal_inspect_treasury_evidence(p_org uuid,p_end date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE source jsonb; branches jsonb; first_date date; b record; out_branches jsonb:='{}'::jsonb; facts jsonb; events jsonb; accounts jsonb;
BEGIN
 source:=private.fiscal_inspect_saved_close_evidence(p_org,p_end);
 IF source->>'success' IS DISTINCT FROM 'true' THEN RETURN source; END IF;
 -- Main treasury account access is separately restricted in the canonical account reader.
 IF NOT COALESCE((public.can_permission('accounting.treasury.transfer') OR public.can_permission('accounting.treasury.main_cash.pay')),false) THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_TREASURY_AUTH_REQUIRED');
 END IF;
 branches:=source->'branches';
 IF EXISTS(SELECT 1 FROM jsonb_each(branches) x WHERE x.value->>'candidate_start' IS NULL
   OR NOT pg_input_is_valid(x.value->>'candidate_start','date')
   OR (x.value->>'candidate_start')::date>p_end OR p_end-(x.value->>'candidate_start')::date>365) THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_BOUNDARY_UNVERIFIED');
 END IF;
 SELECT min((x.value->>'candidate_start')::date) INTO first_date FROM jsonb_each(branches) x;
 FOR b IN SELECT key::uuid id,value detail FROM jsonb_each(branches) ORDER BY key LOOP
   SELECT COALESCE(jsonb_agg(jsonb_build_object('daily_close_id',c.id,'business_date',c.business_date,
    'digest',md5(to_jsonb(c)::text),'window_blocker',s.value->'blocker',
    'cash_sales',CASE WHEN jsonb_typeof(c.report_snapshot->'cash_sales')='number' THEN c.report_snapshot->'cash_sales' END,
    'cash_expenses',CASE WHEN jsonb_typeof(c.report_snapshot->'cash_expenses')='number' THEN c.report_snapshot->'cash_expenses' END,
    'cash_purchases',CASE WHEN jsonb_typeof(c.report_snapshot->'cash_purchases')='number' THEN c.report_snapshot->'cash_purchases' END,
    'cash_after_outflows',CASE WHEN jsonb_typeof(c.report_snapshot->'cash_after_outflows')='number' THEN c.report_snapshot->'cash_after_outflows' END,
    'card_recorded',CASE WHEN EXISTS(SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(c.report_snapshot->'payment_methods')='array'
      THEN c.report_snapshot->'payment_methods' ELSE '[]'::jsonb END) m WHERE m->>'method'='card')
      AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(c.report_snapshot->'payment_methods')='array'
      THEN c.report_snapshot->'payment_methods' ELSE '[]'::jsonb END) m WHERE m->>'method'='card' AND jsonb_typeof(m->'sales_total') IS DISTINCT FROM 'number')
      THEN (SELECT sum((m->>'sales_total')::numeric) FROM jsonb_array_elements(c.report_snapshot->'payment_methods') m WHERE m->>'method'='card') END,
    'bank_settled',NULL) ORDER BY c.business_date,c.id),'[]'::jsonb)
   INTO facts FROM jsonb_array_elements(b.detail->'sources') s
   JOIN public.daily_closes c ON c.id=(s.value->>'id')::uuid AND c.branch_id=b.id
     AND md5(to_jsonb(c)::text)=s.value->>'digest';
   out_branches:=out_branches||jsonb_build_object(b.id::text,jsonb_build_object('saved_movements',facts,
     'missing_dates',b.detail->'missing_dates','invalid_dates',b.detail->'invalid_dates',
     'revision',b.detail->'revision','blockers',b.detail->'blockers',
     'verified_opening',NULL,'verified_physical_cash',NULL,'verified_bank_balance',NULL,'verified_card_settlement',NULL));
 END LOOP;
 -- Account opening field is recorded, not certified. We do not reinterpret the
 -- stored default zero as a physical or independently reconciled opening.
 SELECT COALESCE(jsonb_agg(jsonb_build_object('id',t.id,'branch_id',t.branch_id,'account_id',t.account_id,
   'account_type',t.account_type,'scope',t.scope,'active',t.is_active,
   'recorded_opening_field',t.opening_balance,'verified_opening',NULL,
   'verified_physical_or_settled_balance',NULL) ORDER BY t.id),'[]'::jsonb)
 INTO accounts FROM public.treasury_accounts t JOIN public.branches ob ON ob.id=t.branch_id AND ob.organization_id=p_org JOIN public.chart_of_accounts gl ON gl.id=t.account_id AND gl.branch_id=t.branch_id
 WHERE t.organization_id=p_org AND branches ? t.branch_id::text;
 WITH own_accounts AS (
  SELECT t.id,t.branch_id,t.account_id,t.account_type,t.scope FROM public.treasury_accounts t
  JOIN public.branches ob ON ob.id=t.branch_id AND ob.organization_id=p_org JOIN public.chart_of_accounts gl ON gl.id=t.account_id AND gl.branch_id=t.branch_id
  WHERE t.organization_id=p_org AND branches ? t.branch_id::text
 ), candidate AS (
  SELECT tx.*,md5(to_jsonb(tx)::text) digest,
    fa.id from_own,fa.branch_id from_branch,fa.account_id from_gl,fa.account_type from_kind,fa.scope from_scope,
    ta.id to_own,ta.branch_id to_branch,ta.account_id to_gl,ta.account_type to_kind,ta.scope to_scope
  FROM public.treasury_transactions tx LEFT JOIN own_accounts fa ON fa.id=tx.from_account_id
    LEFT JOIN own_accounts ta ON ta.id=tx.to_account_id
  WHERE (tx.organization_id=p_org OR branches ? tx.branch_id::text OR fa.id IS NOT NULL OR ta.id IS NOT NULL)
    AND tx.created_at >= first_date::timestamp AT TIME ZONE 'Africa/Cairo'
    AND tx.created_at < (p_end+2)::timestamp AT TIME ZONE 'Africa/Cairo'
 ), scoped AS (
  SELECT c.*,
   (c.organization_id=p_org AND branches ? c.branch_id::text
    AND (c.from_account_id IS NULL OR (c.from_own IS NOT NULL AND c.from_branch_id=c.from_branch))
    AND (c.to_account_id IS NULL OR (c.to_own IS NOT NULL AND c.to_branch_id=c.to_branch))
    AND CASE c.transaction_type WHEN 'transfer' THEN c.from_own IS NOT NULL AND c.to_own IS NOT NULL AND c.from_own<>c.to_own
      WHEN 'deposit' THEN c.from_account_id IS NULL AND c.to_own IS NOT NULL
      WHEN 'withdrawal' THEN c.to_account_id IS NULL AND c.from_own IS NOT NULL ELSE false END) scope_ok
  FROM candidate c
 ), linked AS (
  SELECT s.*,
    CASE WHEN s.scope_ok AND s.from_scope='branch' THEN (SELECT count(*) FROM jsonb_array_elements(branches->s.from_branch::text->'sources') w
      WHERE w->>'blocker' IS NULL AND s.created_at>=(w->>'window_start')::timestamptz AND s.created_at<(w->>'window_end')::timestamptz) END from_match,
    CASE WHEN s.scope_ok AND s.to_scope='branch' THEN (SELECT count(*) FROM jsonb_array_elements(branches->s.to_branch::text->'sources') w
      WHERE w->>'blocker' IS NULL AND s.created_at>=(w->>'window_start')::timestamptz AND s.created_at<(w->>'window_end')::timestamptz) END to_match
  FROM scoped s
 )
 SELECT COALESCE(jsonb_agg(CASE WHEN l.scope_ok IS DISTINCT FROM true THEN
   jsonb_build_object('id',l.id,'blocker','TREASURY_SCOPE_UNVERIFIED')
 ELSE jsonb_build_object('id',l.id,'digest',l.digest,'transaction_type',l.transaction_type,
   'recorded_amount',l.amount,'recorded_at',l.created_at,'reference_type',l.reference_type,'reference_id',l.reference_id,
   'from_account_id',l.from_own,'to_account_id',l.to_own,'from_branch_id',l.from_branch,'to_branch_id',l.to_branch,
   'from_account_type',l.from_kind,'to_account_type',l.to_kind,'from_scope',l.from_scope,'to_scope',l.to_scope,
   'from_work_date',CASE WHEN l.from_match=1 THEN (SELECT w->>'business_date' FROM jsonb_array_elements(branches->l.from_branch::text->'sources') w
      WHERE w->>'blocker' IS NULL AND l.created_at>=(w->>'window_start')::timestamptz AND l.created_at<(w->>'window_end')::timestamptz) END,
   'to_work_date',CASE WHEN l.to_match=1 THEN (SELECT w->>'business_date' FROM jsonb_array_elements(branches->l.to_branch::text->'sources') w
      WHERE w->>'blocker' IS NULL AND l.created_at>=(w->>'window_start')::timestamptz AND l.created_at<(w->>'window_end')::timestamptz) END,
   'journal_sources',CASE WHEN l.transaction_type='transfer' AND l.reference_type='treasury_transfer' AND l.reference_id=l.id THEN
      (SELECT COALESCE(jsonb_agg(jsonb_build_object('id',j.id,'branch_id',j.branch_id,'digest',md5(to_jsonb(j)::text),'reference_type',j.reference_type) ORDER BY j.id),'[]'::jsonb)
       FROM public.journal_entries j WHERE j.reference_id=l.id AND j.branch_id IN(l.from_branch,l.to_branch)
       AND j.reference_type IN('treasury_transfer','treasury_transfer_out','treasury_transfer_in')) END,
   'blocker',CASE WHEN l.transaction_type IS DISTINCT FROM 'transfer' OR l.reference_type IS DISTINCT FROM 'treasury_transfer' OR l.reference_id IS DISTINCT FROM l.id
       THEN 'TREASURY_REFERENCE_UNVERIFIED'
     WHEN l.from_scope IS DISTINCT FROM 'branch' OR l.to_scope IS DISTINCT FROM 'branch'
       OR l.from_match IS DISTINCT FROM 1::bigint OR l.to_match IS DISTINCT FROM 1::bigint THEN 'TREASURY_DATE_ATTRIBUTION_UNVERIFIED'
     WHEN (SELECT count(*) FROM public.journal_entries j WHERE j.reference_id=l.id AND j.branch_id IN(l.from_branch,l.to_branch)
       AND j.reference_type IN('treasury_transfer','treasury_transfer_out','treasury_transfer_in')) <>
       CASE WHEN l.from_branch=l.to_branch THEN 1 ELSE 2 END THEN 'TREASURY_JOURNAL_LINK_UNVERIFIED'
     ELSE 'TREASURY_LEDGER_AND_SETTLEMENT_UNVERIFIED' END)
 END ORDER BY l.created_at,l.id),'[]'::jsonb) INTO events FROM linked l;
 RETURN jsonb_build_object('success',true,'ready',false,'observed_only',true,'period_end',p_end,'branches',out_branches,
  'recorded_accounts',accounts,'candidate_treasury_events',events,
  'blockers',jsonb_build_array('FISCAL_OPENING_UNVERIFIED','FISCAL_PHYSICAL_CASH_UNVERIFIED',
   'FISCAL_CARD_SETTLEMENT_UNVERIFIED','FISCAL_BANK_RECONCILIATION_UNVERIFIED','FISCAL_LEDGER_RECONCILIATION_UNVERIFIED',
   'FISCAL_COMMITTED_FENCE_NOT_READY'));
END;
$$;
REVOKE ALL ON FUNCTION private.fiscal_inspect_treasury_evidence(uuid,date) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
