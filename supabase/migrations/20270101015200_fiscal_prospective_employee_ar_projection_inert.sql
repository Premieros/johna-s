-- Inactive selected employee-credit invoice projection; private, no materializer/grants.
BEGIN;
CREATE TABLE private.fiscal_prospective_employee_ar_opening_evidence(
 receipt_id uuid NOT NULL REFERENCES private.fiscal_prospective_receipt(id),
 branch_id uuid NOT NULL REFERENCES public.branches(id),
 sale_id uuid NOT NULL REFERENCES public.sales(id),
 sale_at_cutoff jsonb NOT NULL CHECK(jsonb_typeof(sale_at_cutoff)='object'),
 original_journal_id uuid NOT NULL REFERENCES public.journal_entries(id),
 original_journal_digest text NOT NULL,
 original_lines_digest text NOT NULL,
 ar_account_id uuid NOT NULL REFERENCES public.chart_of_accounts(id),
 PRIMARY KEY(receipt_id,branch_id,sale_id)
);
ALTER TABLE private.fiscal_prospective_employee_ar_opening_evidence ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_prospective_employee_ar_opening_evidence FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_prospective_employee_ar_opening_immutable BEFORE UPDATE OR DELETE
 ON private.fiscal_prospective_employee_ar_opening_evidence FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE FUNCTION private.fiscal_prospective_employee_ar_invoice_projection(p_org uuid,p_branch uuid,p_sale uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE; e private.fiscal_prospective_employee_ar_opening_evidence%ROWTYPE;
 old public.daily_closes%ROWTYPE; s public.sales%ROWTYPE; j public.journal_entries%ROWTYPE;
 f private.fiscal_customer_full_receipt_source%ROWTYPE; cp public.customer_payments%ROWTYPE;
 v_scope uuid[]; day date; old_cutoff timestamptz; new_cutoff timestamptz;
 v_amount numeric; paid numeric:=0; lines_digest text; total_debit numeric; total_credit numeric;
 ar_debit numeric; ar_credit numeric; account_debit numeric; v_account uuid; n bigint;
BEGIN
 IF NOT private.fiscal_stage_owner(p_org) OR NOT COALESCE(public.can_permission('customers.view'),false)
  OR NOT public.user_may_access_branch(p_branch)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_AR_ACCESS_REQUIRED'); END IF;
 SELECT * INTO r FROM private.fiscal_prospective_receipt WHERE organization_id=p_org AND final_boundaries ? p_branch::text;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_RECEIPT_REQUIRED'); END IF;
 SELECT array_agg(id ORDER BY id) INTO v_scope FROM public.branches WHERE organization_id=p_org;
 IF v_scope IS NULL OR EXISTS(SELECT 1 FROM public.branches WHERE organization_id=p_org AND is_active IS DISTINCT FROM true)
   OR EXISTS(SELECT 1 FROM unnest(v_scope) b(id) WHERE NOT public.user_may_access_branch(b.id))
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
 day:=private.fiscal_stage_current_fixed_date(p_org,p_branch);
 IF day IS NULL OR day IS DISTINCT FROM r.through_date+1 OR day IS DISTINCT FROM CURRENT_DATE
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_AR_POSTING_DATE_CONFLICT'); END IF;
 new_cutoff:=private.business_day_fixed_cutoff(p_branch,day);
 IF new_cutoff IS NULL OR new_cutoff<=old_cutoff OR
    NOT EXISTS(SELECT 1 FROM public.business_day_state WHERE branch_id=p_branch AND business_date=day AND started_at=old_cutoff)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_AR_WINDOW_UNVERIFIED'); END IF;
 SELECT * INTO e FROM private.fiscal_prospective_employee_ar_opening_evidence
 WHERE receipt_id=r.id AND branch_id=p_branch AND sale_id=p_sale;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_AR_OPENING_UNASSESSED'); END IF;
 SELECT * INTO s FROM public.sales WHERE id=p_sale AND branch_id=p_branch;
 IF NOT FOUND OR s.customer_id IS NULL OR NOT EXISTS(SELECT 1 FROM public.customers WHERE id=s.customer_id AND branch_id=p_branch AND customer_type='employee')
 OR s.created_at>=old_cutoff OR s.status IS DISTINCT FROM 'completed' OR s.payment_method IS DISTINCT FROM 'credit'
 OR s.total IS NULL OR s.total<=0 OR s.refunded_amount IS DISTINCT FROM 0
 OR e.sale_at_cutoff->>'id' IS DISTINCT FROM s.id::text
 OR e.sale_at_cutoff->>'branch_id' IS DISTINCT FROM p_branch::text
 OR e.sale_at_cutoff->'paid_amount' IS DISTINCT FROM to_jsonb(0::numeric)
 OR (e.sale_at_cutoff - ARRAY['paid_amount','updated_at']) IS DISTINCT FROM (to_jsonb(s) - ARRAY['paid_amount','updated_at'])
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_AR_OPENING_SOURCE_CHANGED_OR_UNSUPPORTED'); END IF;
 v_amount:=s.total;
 SELECT * INTO j FROM public.journal_entries WHERE id=e.original_journal_id AND branch_id=p_branch
  AND reference_type='sale' AND reference_id=p_sale AND entry_date<=r.through_date AND created_at<old_cutoff;
 IF NOT FOUND OR md5(to_jsonb(j)::text) IS DISTINCT FROM e.original_journal_digest
 OR (SELECT count(*) FROM public.journal_entries WHERE branch_id=p_branch AND reference_type='sale' AND reference_id=p_sale)<>1
 OR e.ar_account_id IS DISTINCT FROM public.resolve_account_key(p_branch,'ar')
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_AR_ORIGINAL_JOURNAL_UNVERIFIED'); END IF;
 SELECT md5(jsonb_agg(to_jsonb(l) ORDER BY l.id)::text),sum(debit),sum(credit),
  sum(CASE WHEN account_id=e.ar_account_id AND customer_id=s.customer_id THEN debit ELSE 0 END),
  sum(CASE WHEN account_id=e.ar_account_id THEN credit ELSE 0 END)
 INTO lines_digest,total_debit,total_credit,ar_debit,ar_credit FROM public.journal_entry_lines l WHERE journal_entry_id=j.id;
 IF lines_digest IS DISTINCT FROM e.original_lines_digest OR total_debit IS NULL OR total_debit IS DISTINCT FROM total_credit
 OR ar_debit IS DISTINCT FROM v_amount OR ar_credit IS DISTINCT FROM 0
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_AR_ORIGINAL_JOURNAL_UNVERIFIED'); END IF;
 SELECT count(*) INTO n FROM public.customer_payments q WHERE q.sale_id=p_sale;
 IF n>1 OR EXISTS(SELECT 1 FROM public.customer_payments q WHERE q.branch_id=p_branch AND q.customer_id=s.customer_id AND q.sale_id IS NULL)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_AR_MOVEMENT_UNSUPPORTED'); END IF;
 IF n=1 THEN
  SELECT * INTO cp FROM public.customer_payments q WHERE q.sale_id=p_sale;
  SELECT * INTO f FROM private.fiscal_customer_full_receipt_source WHERE payment_id=cp.id AND sale_id=p_sale
   AND branch_id=p_branch AND customer_id=s.customer_id;
  IF NOT FOUND OR f.effective_date IS DISTINCT FROM day OR f.amount IS DISTINCT FROM v_amount
   OR f.paid_before IS DISTINCT FROM 0 OR f.paid_after IS DISTINCT FROM v_amount
   OR cp.branch_id IS DISTINCT FROM p_branch OR cp.customer_id IS DISTINCT FROM s.customer_id
   OR cp.amount IS DISTINCT FROM v_amount OR cp.payment_method IS DISTINCT FROM f.payment_method
   OR cp.created_at<old_cutoff OR cp.created_at>=new_cutoff
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_AR_RECEIPT_SOURCE_UNVERIFIED'); END IF;
  v_account:=public.resolve_account_key(p_branch,CASE WHEN f.payment_method='cash' THEN 'cash' ELSE 'bank' END);
  IF v_account IS NULL OR v_account=e.ar_account_id THEN RETURN jsonb_build_object('success',false,'error','FISCAL_AR_RECEIPT_SOURCE_UNVERIFIED'); END IF;
  SELECT * INTO j FROM public.journal_entries WHERE id=f.journal_id AND branch_id=p_branch
   AND reference_type='payment' AND reference_id=cp.id AND entry_date=day;
  IF NOT FOUND OR j.created_at<old_cutoff OR j.created_at>=new_cutoff
   OR (SELECT count(*) FROM public.journal_entries WHERE branch_id=p_branch AND reference_type='payment' AND reference_id=cp.id)<>1
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_AR_RECEIPT_JOURNAL_UNVERIFIED'); END IF;
  SELECT sum(debit),sum(credit),sum(CASE WHEN account_id=e.ar_account_id AND customer_id=s.customer_id THEN credit ELSE 0 END),
   sum(CASE WHEN account_id=v_account THEN debit ELSE 0 END)
  INTO total_debit,total_credit,ar_credit,account_debit FROM public.journal_entry_lines l WHERE journal_entry_id=j.id;
  IF total_debit IS DISTINCT FROM f.amount OR total_credit IS DISTINCT FROM f.amount
   OR ar_credit IS DISTINCT FROM f.amount OR account_debit IS DISTINCT FROM f.amount
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_AR_RECEIPT_JOURNAL_UNVERIFIED'); END IF;
  paid:=f.amount;
 END IF;
 IF s.paid_amount IS DISTINCT FROM paid THEN RETURN jsonb_build_object('success',false,'error','FISCAL_AR_CURRENT_MIRROR_CONFLICT'); END IF;
 RETURN jsonb_build_object('success',true,'ready',false,'historically_certified',false,
  'selected_employee_invoice_only',true,'receipt_id',r.id,'period_start',day,'period_end',day,'sale_id',p_sale,
  'old_boundary_digest',r.final_boundaries->p_branch::text->>'digest','old_sale_digest',md5(e.sale_at_cutoff::text),
  'opening_mode','carried_known','new_opening_due',v_amount,'new_receipt',paid,'new_ending_due',v_amount-paid,
  'old_observed_due',v_amount,'payment_id',f.payment_id,'payment_journal_id',f.journal_id);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_prospective_employee_ar_invoice_projection(uuid,uuid,uuid)
 FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
