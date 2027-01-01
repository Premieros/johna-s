-- Inert private selected-AP-invoice reporting projection. No app grants,
-- materializer, historical reconstruction or live reporting replacement.
BEGIN;
CREATE TABLE private.fiscal_prospective_ap_opening_evidence(
 receipt_id uuid NOT NULL REFERENCES private.fiscal_prospective_receipt(id),
 branch_id uuid NOT NULL REFERENCES public.branches(id),
 purchase_id uuid NOT NULL REFERENCES public.purchases(id),
 invoice_at_cutoff jsonb NOT NULL CHECK(jsonb_typeof(invoice_at_cutoff)='object'),
 original_journal_id uuid NOT NULL REFERENCES public.journal_entries(id),
 original_journal_digest text NOT NULL,
 original_lines_digest text NOT NULL,
 ap_account_id uuid NOT NULL REFERENCES public.chart_of_accounts(id),
 PRIMARY KEY(receipt_id,branch_id,purchase_id)
);
ALTER TABLE private.fiscal_prospective_ap_opening_evidence ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_prospective_ap_opening_evidence FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_prospective_ap_opening_immutable BEFORE UPDATE OR DELETE
 ON private.fiscal_prospective_ap_opening_evidence FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

-- First current fixed work-date only. One previously wholly unpaid,
-- completed credit purchase and at most one verified full settlement.
-- The opening evidence is an immutable assessed snapshot, not a balance
-- reconstructed from the current purchase's mutable paid/returned mirror.
-- No trusted evidence capture/materialization exists yet.
CREATE FUNCTION private.fiscal_prospective_ap_invoice_projection(p_org uuid,p_branch uuid,p_purchase uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE; e private.fiscal_prospective_ap_opening_evidence%ROWTYPE;
 old public.daily_closes%ROWTYPE; p public.purchases%ROWTYPE; j public.journal_entries%ROWTYPE;
 f private.fiscal_supplier_full_settlement_source%ROWTYPE; sp public.supplier_payments%ROWTYPE;
 tx public.treasury_transactions%ROWTYPE; v_scope uuid[]; day date; old_cutoff timestamptz; new_cutoff timestamptz;
 amount numeric; paid numeric:=0; lines_digest text; total_debit numeric; total_credit numeric;
 ap_debit numeric; ap_credit numeric; treasury_credit numeric; account uuid; n bigint;
BEGIN
 IF NOT private.fiscal_stage_owner(p_org) OR NOT COALESCE(public.can_permission('suppliers.view'),false)
  OR NOT public.user_may_access_branch(p_branch)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_AP_ACCESS_REQUIRED'); END IF;
 SELECT * INTO r FROM private.fiscal_prospective_receipt WHERE organization_id=p_org AND final_boundaries ? p_branch::text;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_RECEIPT_REQUIRED'); END IF;
 SELECT array_agg(id ORDER BY id) INTO v_scope FROM public.branches WHERE organization_id=p_org;
 IF v_scope IS NULL OR EXISTS(SELECT 1 FROM public.branches WHERE organization_id=p_org AND is_active IS DISTINCT FROM true)
   OR EXISTS(SELECT 1 FROM unnest(v_scope) s(id) WHERE NOT public.user_may_access_branch(s.id))
   OR (SELECT array_agg(key::uuid ORDER BY key::uuid) FROM jsonb_object_keys(r.final_boundaries) t(key)) IS DISTINCT FROM v_scope
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN'); END IF;
 SELECT * INTO old FROM public.daily_closes WHERE id=(r.final_boundaries->p_branch::text->>'daily_close_id')::uuid
  AND branch_id=p_branch AND business_date=r.through_date AND status='closed';
 IF NOT FOUND OR md5(to_jsonb(old)::text) IS DISTINCT FROM r.final_boundaries->p_branch::text->>'digest'
  OR NOT COALESCE(pg_input_is_valid(r.final_boundaries->p_branch::text->>'window_end','timestamp with time zone'),false)
  OR NOT COALESCE(pg_input_is_valid(old.report_snapshot->>'window_end','timestamp with time zone'),false)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ORIGINAL_BOUNDARY_CHANGED'); END IF;
 old_cutoff:=(r.final_boundaries->p_branch::text->>'window_end')::timestamptz;
 IF (old.report_snapshot->>'window_end')::timestamptz IS DISTINCT FROM old_cutoff
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ORIGINAL_BOUNDARY_CHANGED'); END IF;
 -- Do not infer the work date from posting calendar date, or fill gaps.
 day:=private.fiscal_stage_current_fixed_date(p_org,p_branch);
 IF day IS NULL OR day IS DISTINCT FROM r.through_date+1 OR day IS DISTINCT FROM CURRENT_DATE
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_AP_POSTING_DATE_CONFLICT'); END IF;
 new_cutoff:=private.business_day_fixed_cutoff(p_branch,day);
 IF new_cutoff IS NULL OR new_cutoff<=old_cutoff OR
    NOT EXISTS(SELECT 1 FROM public.business_day_state WHERE branch_id=p_branch AND business_date=day AND started_at=old_cutoff)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_AP_WINDOW_UNVERIFIED'); END IF;
 SELECT * INTO e FROM private.fiscal_prospective_ap_opening_evidence
 WHERE receipt_id=r.id AND branch_id=p_branch AND purchase_id=p_purchase;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_AP_OPENING_UNASSESSED'); END IF;
 SELECT * INTO p FROM public.purchases WHERE id=p_purchase AND branch_id=p_branch;
 IF NOT FOUND OR p.supplier_id IS NULL OR NOT EXISTS(SELECT 1 FROM public.suppliers WHERE id=p.supplier_id AND branch_id=p_branch)
 OR p.created_at>=old_cutoff OR p.status IS DISTINCT FROM 'completed' OR p.payment_method IS DISTINCT FROM 'credit'
 OR p.total IS NULL OR p.total<=0 OR p.returned_amount IS DISTINCT FROM 0
 OR e.invoice_at_cutoff->>'id' IS DISTINCT FROM p.id::text
 OR e.invoice_at_cutoff->>'branch_id' IS DISTINCT FROM p_branch::text
 OR e.invoice_at_cutoff->'paid_amount' IS DISTINCT FROM to_jsonb(0::numeric)
 OR (e.invoice_at_cutoff - ARRAY['paid_amount','updated_at']) IS DISTINCT FROM (to_jsonb(p) - ARRAY['paid_amount','updated_at'])
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_AP_OPENING_SOURCE_CHANGED_OR_UNSUPPORTED'); END IF;
 amount:=p.total;
 SELECT * INTO j FROM public.journal_entries WHERE id=e.original_journal_id AND branch_id=p_branch
  AND reference_type='purchase' AND reference_id=p_purchase AND entry_date<=r.through_date AND created_at<old_cutoff;
 IF NOT FOUND OR md5(to_jsonb(j)::text) IS DISTINCT FROM e.original_journal_digest
 OR (SELECT count(*) FROM public.journal_entries WHERE branch_id=p_branch AND reference_type='purchase' AND reference_id=p_purchase)<>1
 OR e.ap_account_id IS DISTINCT FROM public.resolve_account_key(p_branch,'ap')
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_AP_ORIGINAL_JOURNAL_UNVERIFIED'); END IF;
 SELECT md5(jsonb_agg(to_jsonb(l) ORDER BY l.id)::text),sum(debit),sum(credit),
  sum(CASE WHEN account_id=e.ap_account_id THEN credit ELSE 0 END)
 INTO lines_digest,total_debit,total_credit,ap_credit FROM public.journal_entry_lines l WHERE journal_entry_id=j.id;
 IF lines_digest IS DISTINCT FROM e.original_lines_digest OR total_debit IS DISTINCT FROM amount
 OR total_credit IS DISTINCT FROM amount OR ap_credit IS DISTINCT FROM amount
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_AP_ORIGINAL_JOURNAL_UNVERIFIED'); END IF;
 -- All purchase-linked payment/allocations must be accounted for. Unknown,
 -- legacy, partial, reversal, pre-cutoff or extra movement is not a zero.
 SELECT count(*) INTO n FROM public.supplier_payments q WHERE q.purchase_id=p_purchase
  OR EXISTS(SELECT 1 FROM public.supplier_payment_allocations a WHERE a.supplier_payment_id=q.id AND a.purchase_id=p_purchase);
 IF n>1 OR EXISTS(SELECT 1 FROM public.supplier_payment_allocations a WHERE a.purchase_id=p_purchase AND
   (a.created_at<old_cutoff OR a.created_at>=new_cutoff OR a.branch_id IS DISTINCT FROM p_branch OR a.event_type IS DISTINCT FROM 'apply'))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_AP_MOVEMENT_UNSUPPORTED'); END IF;
 IF n=1 THEN
  SELECT * INTO sp FROM public.supplier_payments q WHERE q.purchase_id=p_purchase
   OR EXISTS(SELECT 1 FROM public.supplier_payment_allocations a WHERE a.supplier_payment_id=q.id AND a.purchase_id=p_purchase);
  SELECT * INTO f FROM private.fiscal_supplier_full_settlement_source WHERE payment_id=sp.id AND purchase_id=p_purchase
   AND branch_id=p_branch AND supplier_id=p.supplier_id;
  IF NOT FOUND OR f.effective_date IS DISTINCT FROM day OR f.amount IS DISTINCT FROM amount
   OR f.paid_before IS DISTINCT FROM 0 OR f.paid_after IS DISTINCT FROM amount
   OR sp.purchase_id IS DISTINCT FROM p_purchase OR sp.branch_id IS DISTINCT FROM p_branch
   OR sp.supplier_id IS DISTINCT FROM p.supplier_id OR sp.amount IS DISTINCT FROM amount
   OR sp.payment_method IS DISTINCT FROM f.payment_method OR sp.allocation_mode IS DISTINCT FROM 'managed'
   OR sp.treasury_account_id IS DISTINCT FROM f.treasury_account_id OR sp.treasury_transaction_id IS DISTINCT FROM f.treasury_transaction_id
   OR sp.created_at<old_cutoff OR sp.created_at>=new_cutoff
   OR public._supplier_payment_net_allocated(sp.id) IS DISTINCT FROM amount
   OR NOT EXISTS(SELECT 1 FROM public.supplier_payment_allocations WHERE supplier_payment_id=sp.id AND purchase_id=p_purchase AND event_type='apply')
   OR EXISTS(SELECT 1 FROM public.supplier_payment_allocations WHERE supplier_payment_id=sp.id AND
     (purchase_id IS DISTINCT FROM p_purchase OR supplier_id IS DISTINCT FROM p.supplier_id OR branch_id IS DISTINCT FROM p_branch OR event_type IS DISTINCT FROM 'apply'))
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_AP_PAYMENT_SOURCE_UNVERIFIED'); END IF;
  SELECT * INTO tx FROM public.treasury_transactions WHERE id=f.treasury_transaction_id AND branch_id=p_branch
   AND organization_id=p_org AND transaction_type='withdrawal' AND from_branch_id=p_branch AND from_account_id=f.treasury_account_id
   AND reference_type='supplier_payment' AND reference_id=sp.id;
  -- Use an independently qualified comparison to avoid a variable/column collision.
  IF NOT FOUND OR tx.amount IS DISTINCT FROM f.amount OR tx.created_at<old_cutoff OR tx.created_at>=new_cutoff
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_AP_PAYMENT_SOURCE_UNVERIFIED'); END IF;
  SELECT account_id INTO account FROM public.treasury_accounts WHERE id=f.treasury_account_id AND branch_id=p_branch
   AND organization_id=p_org AND scope='branch' AND is_active AND account_type IN ('cash','bank');
  IF NOT FOUND OR account IS NULL OR account=e.ap_account_id
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_AP_PAYMENT_SOURCE_UNVERIFIED'); END IF;
  SELECT * INTO j FROM public.journal_entries WHERE id=f.journal_id AND branch_id=p_branch
   AND reference_type='supplier_payment' AND reference_id=sp.id AND entry_date=day;
  IF NOT FOUND OR j.created_at<old_cutoff OR j.created_at>=new_cutoff
   OR (SELECT count(*) FROM public.journal_entries WHERE branch_id=p_branch AND reference_type='supplier_payment' AND reference_id=sp.id)<>1
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_AP_PAYMENT_JOURNAL_UNVERIFIED'); END IF;
  SELECT sum(debit),sum(credit),sum(CASE WHEN account_id=e.ap_account_id THEN debit ELSE 0 END),
   sum(CASE WHEN account_id=account THEN credit ELSE 0 END)
  INTO total_debit,total_credit,ap_debit,treasury_credit FROM public.journal_entry_lines l WHERE journal_entry_id=j.id;
  IF total_debit IS DISTINCT FROM f.amount OR total_credit IS DISTINCT FROM f.amount
   OR ap_debit IS DISTINCT FROM f.amount OR treasury_credit IS DISTINCT FROM f.amount
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_AP_PAYMENT_JOURNAL_UNVERIFIED'); END IF;
  paid:=f.amount;
 END IF;
 IF p.paid_amount IS DISTINCT FROM paid
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_AP_CURRENT_MIRROR_CONFLICT'); END IF;
 RETURN jsonb_build_object('success',true,'ready',false,'historically_certified',false,
  'selected_invoice_only',true,'receipt_id',r.id,'period_start',day,'period_end',day,'purchase_id',p_purchase,
  'old_boundary_digest',r.final_boundaries->p_branch::text->>'digest',
  'old_invoice_digest',md5(e.invoice_at_cutoff::text),
  'opening_mode','carried_known','new_opening_due',amount,'new_payment',paid,
  'new_ending_due',amount-paid,'old_observed_due',amount,
  'payment_id',f.payment_id,'payment_journal_id',f.journal_id);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_prospective_ap_invoice_projection(uuid,uuid,uuid)
 FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
