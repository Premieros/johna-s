-- Inactive selected known obligation source manifest. No fiscal receipt or opening write.
BEGIN;
CREATE TABLE private.fiscal_selected_obligation_manifest(
 capture_id uuid NOT NULL REFERENCES private.fiscal_prospective_capture(id),
 branch_id uuid NOT NULL REFERENCES public.branches(id),kind text NOT NULL CHECK(kind IN('employee_credit','supplier_credit')),
 source_id uuid NOT NULL,source_manifest jsonb NOT NULL CHECK(jsonb_typeof(source_manifest)='object'),
 created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 PRIMARY KEY(capture_id,branch_id,kind,source_id)
);
ALTER TABLE private.fiscal_selected_obligation_manifest ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_selected_obligation_manifest FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_selected_obligation_manifest_immutable BEFORE UPDATE OR DELETE
 ON private.fiscal_selected_obligation_manifest FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

-- Strict bounded source observations. Event timestamps and journal dates must
-- agree as recorded and predate the actual terminal cutoff. Not an inferred
-- historical work-date, aggregate party statement, or completeness certificate.
CREATE FUNCTION private.fiscal_selected_employee_credit_source(p_branch uuid,p_sale uuid,p_cutoff timestamptz,p_through date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE s public.sales%ROWTYPE; cp public.customer_payments%ROWTYPE; j public.journal_entries%ROWTYPE;
 v_ar uuid; v_account uuid; v_debit numeric; v_credit numeric; v_ar_debit numeric; v_ar_credit numeric; v_account_debit numeric;
 v_lines text; v_paid numeric:=0; n bigint; original jsonb; receipt jsonb:='null'::jsonb;
BEGIN
 SELECT * INTO s FROM public.sales WHERE id=p_sale AND branch_id=p_branch;
 IF NOT FOUND OR s.status IS DISTINCT FROM 'completed' OR s.payment_method IS DISTINCT FROM 'credit'
 OR s.customer_id IS NULL OR NOT EXISTS(SELECT 1 FROM public.customers WHERE id=s.customer_id AND branch_id=p_branch AND customer_type='employee')
 OR s.created_at IS NULL OR s.created_at>=p_cutoff OR s.total IS NULL OR s.total<=0
 OR s.refunded_amount IS DISTINCT FROM 0 OR s.paid_amount IS NULL OR s.paid_amount<0 OR s.paid_amount>=s.total
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_AR_INVOICE_UNSUPPORTED'); END IF;
 v_ar:=public.resolve_account_key(p_branch,'ar');
 SELECT * INTO j FROM public.journal_entries WHERE branch_id=p_branch AND reference_type='sale' AND reference_id=p_sale;
 IF NOT FOUND OR v_ar IS NULL OR j.created_at>=p_cutoff OR j.created_at<s.created_at OR j.entry_date>p_through
 OR j.entry_date IS DISTINCT FROM (j.created_at AT TIME ZONE 'Africa/Cairo')::date
 OR j.entry_date IS DISTINCT FROM (s.created_at AT TIME ZONE 'Africa/Cairo')::date
 OR (SELECT count(*) FROM public.journal_entries WHERE reference_type='sale' AND reference_id=p_sale)<>1
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_AR_ORIGINAL_JOURNAL_UNKNOWN'); END IF;
 SELECT sum(debit),sum(credit),sum(CASE WHEN account_id=v_ar AND customer_id=s.customer_id THEN debit ELSE 0 END),
 sum(CASE WHEN account_id=v_ar THEN credit ELSE 0 END),md5(jsonb_agg(to_jsonb(l) ORDER BY l.id)::text)
 INTO v_debit,v_credit,v_ar_debit,v_ar_credit,v_lines FROM public.journal_entry_lines l WHERE journal_entry_id=j.id;
 IF v_debit IS NULL OR v_debit IS DISTINCT FROM v_credit OR v_ar_debit IS DISTINCT FROM s.total OR v_ar_credit IS DISTINCT FROM 0 OR v_lines IS NULL
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_AR_ORIGINAL_JOURNAL_UNKNOWN'); END IF;
 original:=jsonb_build_object('journal_id',j.id,'journal_digest',md5(to_jsonb(j)::text),'lines_digest',v_lines,'entry_date',j.entry_date,'created_at',j.created_at);
 SELECT count(*) INTO n FROM public.customer_payments q WHERE q.sale_id=p_sale;
 IF n>1 OR EXISTS(SELECT 1 FROM public.customer_payments q WHERE q.branch_id=p_branch AND q.customer_id=s.customer_id AND q.sale_id IS NULL)
 OR EXISTS(SELECT 1 FROM public.employee_receivable_entries q WHERE q.branch_id=p_branch AND q.customer_id=s.customer_id)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_AR_AGGREGATE_OR_LEGACY_UNKNOWN'); END IF;
 IF n=1 THEN
  SELECT * INTO cp FROM public.customer_payments WHERE sale_id=p_sale;
  IF cp.branch_id IS DISTINCT FROM p_branch OR cp.customer_id IS DISTINCT FROM s.customer_id OR cp.created_at<s.created_at
  OR cp.created_at>=p_cutoff OR cp.amount IS NULL OR cp.amount<=0 OR cp.amount>=s.total OR cp.payment_method NOT IN('cash','card','transfer')
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_AR_RECEIPT_UNKNOWN'); END IF;
  v_account:=public.resolve_account_key(p_branch,CASE WHEN cp.payment_method='cash' THEN 'cash' ELSE 'bank' END);
  SELECT * INTO j FROM public.journal_entries WHERE branch_id=p_branch AND reference_type='payment' AND reference_id=cp.id;
  IF NOT FOUND OR v_account IS NULL OR v_account=v_ar OR j.created_at<cp.created_at OR j.created_at>=p_cutoff OR j.entry_date>p_through
  OR j.entry_date IS DISTINCT FROM (cp.created_at AT TIME ZONE 'Africa/Cairo')::date
  OR j.entry_date IS DISTINCT FROM (j.created_at AT TIME ZONE 'Africa/Cairo')::date
  OR (SELECT count(*) FROM public.journal_entries WHERE reference_type='payment' AND reference_id=cp.id)<>1
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_AR_RECEIPT_UNKNOWN'); END IF;
  SELECT sum(debit),sum(credit),sum(CASE WHEN account_id=v_ar AND customer_id=s.customer_id THEN credit ELSE 0 END),
   sum(CASE WHEN account_id=v_account THEN debit ELSE 0 END),md5(jsonb_agg(to_jsonb(l) ORDER BY l.id)::text)
  INTO v_debit,v_credit,v_ar_credit,v_account_debit,v_lines FROM public.journal_entry_lines l WHERE journal_entry_id=j.id;
  IF v_debit IS DISTINCT FROM cp.amount OR v_credit IS DISTINCT FROM cp.amount OR v_ar_credit IS DISTINCT FROM cp.amount
  OR v_account_debit IS DISTINCT FROM cp.amount OR v_lines IS NULL
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_AR_RECEIPT_UNKNOWN'); END IF;
  v_paid:=cp.amount;receipt:=jsonb_build_object('payment_id',cp.id,'payment_digest',md5(to_jsonb(cp)::text),'payment_method',cp.payment_method,
   'amount',cp.amount,'recorded_at',cp.created_at,'journal_id',j.id,'journal_digest',md5(to_jsonb(j)::text),'lines_digest',v_lines,'entry_date',j.entry_date);
 END IF;
 IF s.paid_amount IS DISTINCT FROM v_paid THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_AR_PAID_MIRROR_UNKNOWN'); END IF;
 RETURN jsonb_build_object('success',true,'kind','employee_credit','source_id',s.id,'party_id',s.customer_id,'invoice_at_observation',to_jsonb(s),
  'invoice_digest',md5(to_jsonb(s)::text),'recorded_at',s.created_at,'original_journal',original,'receipt',receipt,
  'principal',s.total,'known_recorded_paid',v_paid,'known_selected_due',s.total-v_paid,'current_party_type','employee','historical_role_certified',false);
END; $$;
CREATE FUNCTION private.fiscal_selected_supplier_credit_source(p_branch uuid,p_purchase uuid,p_cutoff timestamptz,p_through date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE p public.purchases%ROWTYPE; sp public.supplier_payments%ROWTYPE; a public.supplier_payment_allocations%ROWTYPE;
 tx public.treasury_transactions%ROWTYPE; j public.journal_entries%ROWTYPE;
 v_ap uuid; v_account uuid; v_debit numeric; v_credit numeric; v_ap_credit numeric; v_ap_debit numeric; v_account_credit numeric;
 v_lines text; v_paid numeric:=0; n bigint; original jsonb; payment jsonb:='null'::jsonb;
BEGIN
 SELECT * INTO p FROM public.purchases WHERE id=p_purchase AND branch_id=p_branch;
 IF NOT FOUND OR p.status IS DISTINCT FROM 'completed' OR p.payment_method IS DISTINCT FROM 'credit'
 OR p.supplier_id IS NULL OR NOT EXISTS(SELECT 1 FROM public.suppliers WHERE id=p.supplier_id AND branch_id=p_branch)
 OR p.created_at IS NULL OR p.created_at>=p_cutoff OR p.total IS NULL OR p.total<=0
 OR p.returned_amount IS DISTINCT FROM 0 OR p.paid_amount IS NULL OR p.paid_amount<0 OR p.paid_amount>=p.total
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_AP_INVOICE_UNSUPPORTED'); END IF;
 v_ap:=public.resolve_account_key(p_branch,'ap');
 SELECT * INTO j FROM public.journal_entries WHERE branch_id=p_branch AND reference_type='purchase' AND reference_id=p_purchase;
 IF NOT FOUND OR v_ap IS NULL OR j.created_at<p.created_at OR j.created_at>=p_cutoff OR j.entry_date>p_through
 OR j.entry_date IS DISTINCT FROM (j.created_at AT TIME ZONE 'Africa/Cairo')::date
 OR j.entry_date IS DISTINCT FROM (p.created_at AT TIME ZONE 'Africa/Cairo')::date
 OR (SELECT count(*) FROM public.journal_entries WHERE reference_type='purchase' AND reference_id=p_purchase)<>1
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_AP_ORIGINAL_JOURNAL_UNKNOWN'); END IF;
 SELECT sum(debit),sum(credit),sum(CASE WHEN account_id=v_ap THEN credit ELSE 0 END),sum(CASE WHEN account_id=v_ap THEN debit ELSE 0 END),
 md5(jsonb_agg(to_jsonb(l) ORDER BY l.id)::text) INTO v_debit,v_credit,v_ap_credit,v_ap_debit,v_lines
 FROM public.journal_entry_lines l WHERE journal_entry_id=j.id;
 IF v_debit IS NULL OR v_debit IS DISTINCT FROM v_credit OR v_ap_credit IS DISTINCT FROM p.total OR v_ap_debit IS DISTINCT FROM 0 OR v_lines IS NULL
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_AP_ORIGINAL_JOURNAL_UNKNOWN'); END IF;
 original:=jsonb_build_object('journal_id',j.id,'journal_digest',md5(to_jsonb(j)::text),'lines_digest',v_lines,'entry_date',j.entry_date,'created_at',j.created_at);
 SELECT count(*) INTO n FROM public.supplier_payments q WHERE q.purchase_id=p_purchase
 OR EXISTS(SELECT 1 FROM public.supplier_payment_allocations x WHERE x.supplier_payment_id=q.id AND x.purchase_id=p_purchase);
 IF n>1 OR EXISTS(SELECT 1 FROM public.supplier_payments q WHERE q.branch_id=p_branch AND q.supplier_id=p.supplier_id AND (q.purchase_id IS NULL OR q.allocation_mode IS DISTINCT FROM 'managed'))
 OR EXISTS(SELECT 1 FROM public.supplier_opening_balances q WHERE q.branch_id=p_branch AND q.supplier_id=p.supplier_id)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_AP_AGGREGATE_OR_LEGACY_UNKNOWN'); END IF;
 IF n=1 THEN
  SELECT * INTO sp FROM public.supplier_payments q WHERE q.purchase_id=p_purchase
   OR EXISTS(SELECT 1 FROM public.supplier_payment_allocations x WHERE x.supplier_payment_id=q.id AND x.purchase_id=p_purchase);
  IF sp.branch_id IS DISTINCT FROM p_branch OR sp.supplier_id IS DISTINCT FROM p.supplier_id OR sp.purchase_id IS DISTINCT FROM p_purchase
  OR sp.created_at<p.created_at OR sp.created_at>=p_cutoff OR sp.amount IS NULL OR sp.amount<=0 OR sp.amount>=p.total
  OR sp.allocation_mode IS DISTINCT FROM 'managed' OR sp.payment_method NOT IN('cash','transfer')
  OR sp.treasury_account_id IS NULL OR sp.treasury_transaction_id IS NULL
  OR (SELECT count(*) FROM public.supplier_payment_allocations WHERE supplier_payment_id=sp.id)<>1
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_AP_PAYMENT_UNKNOWN'); END IF;
  SELECT * INTO a FROM public.supplier_payment_allocations WHERE supplier_payment_id=sp.id;
  IF NOT FOUND OR a.branch_id IS DISTINCT FROM p_branch OR a.supplier_id IS DISTINCT FROM p.supplier_id
  OR a.purchase_id IS DISTINCT FROM p_purchase OR a.target_type IS DISTINCT FROM 'purchase' OR a.event_type IS DISTINCT FROM 'apply'
  OR a.reverses_allocation_id IS NOT NULL OR a.opening_balance_id IS NOT NULL OR a.amount IS DISTINCT FROM sp.amount
  OR a.created_at<sp.created_at OR a.created_at>=p_cutoff OR public._supplier_payment_net_allocated(sp.id) IS DISTINCT FROM sp.amount
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_AP_ALLOCATION_UNKNOWN'); END IF;
  SELECT * INTO tx FROM public.treasury_transactions WHERE id=sp.treasury_transaction_id AND branch_id=p_branch
   AND transaction_type='withdrawal' AND from_branch_id=p_branch AND from_account_id=sp.treasury_account_id
   AND reference_type='supplier_payment' AND reference_id=sp.id;
  IF NOT FOUND OR tx.amount IS DISTINCT FROM sp.amount OR tx.created_at<sp.created_at OR tx.created_at>=p_cutoff
  OR NOT EXISTS(SELECT 1 FROM public.branches b WHERE b.id=p_branch AND b.organization_id=tx.organization_id)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_AP_TREASURY_UNKNOWN'); END IF;
  SELECT t.account_id INTO v_account FROM public.treasury_accounts t JOIN public.branches b ON b.id=t.branch_id AND b.organization_id=t.organization_id
   WHERE t.id=sp.treasury_account_id AND t.branch_id=p_branch AND t.scope='branch' AND t.is_active
   AND t.account_type=CASE WHEN sp.payment_method='cash' THEN 'cash' ELSE 'bank' END;
  SELECT * INTO j FROM public.journal_entries WHERE branch_id=p_branch AND reference_type='supplier_payment' AND reference_id=sp.id;
  IF NOT FOUND OR v_account IS NULL OR v_account=v_ap OR j.created_at<sp.created_at OR j.created_at>=p_cutoff OR j.entry_date>p_through
  OR j.entry_date IS DISTINCT FROM (sp.created_at AT TIME ZONE 'Africa/Cairo')::date
  OR j.entry_date IS DISTINCT FROM (j.created_at AT TIME ZONE 'Africa/Cairo')::date
  OR (SELECT count(*) FROM public.journal_entries WHERE reference_type='supplier_payment' AND reference_id=sp.id)<>1
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_AP_PAYMENT_JOURNAL_UNKNOWN'); END IF;
  SELECT sum(debit),sum(credit),sum(CASE WHEN account_id=v_ap THEN debit ELSE 0 END),sum(CASE WHEN account_id=v_account THEN credit ELSE 0 END),
   md5(jsonb_agg(to_jsonb(l) ORDER BY l.id)::text)
  INTO v_debit,v_credit,v_ap_debit,v_account_credit,v_lines FROM public.journal_entry_lines l WHERE journal_entry_id=j.id;
  IF v_debit IS DISTINCT FROM sp.amount OR v_credit IS DISTINCT FROM sp.amount OR v_ap_debit IS DISTINCT FROM sp.amount
  OR v_account_credit IS DISTINCT FROM sp.amount OR v_lines IS NULL
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_AP_PAYMENT_JOURNAL_UNKNOWN'); END IF;
  v_paid:=sp.amount;payment:=jsonb_build_object('payment_id',sp.id,'payment_digest',md5(to_jsonb(sp)::text),'payment_method',sp.payment_method,
   'amount',sp.amount,'recorded_at',sp.created_at,'allocation_id',a.id,'allocation_digest',md5(to_jsonb(a)::text),'allocation_recorded_at',a.created_at,
   'treasury_transaction_id',tx.id,'treasury_transaction_digest',md5(to_jsonb(tx)::text),'journal_id',j.id,'journal_digest',md5(to_jsonb(j)::text),
   'lines_digest',v_lines,'entry_date',j.entry_date);
 END IF;
 IF p.paid_amount IS DISTINCT FROM v_paid THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_AP_PAID_MIRROR_UNKNOWN'); END IF;
 RETURN jsonb_build_object('success',true,'kind','supplier_credit','source_id',p.id,'party_id',p.supplier_id,'invoice_at_observation',to_jsonb(p),
  'invoice_digest',md5(to_jsonb(p)::text),'recorded_at',p.created_at,'original_journal',original,'payment',payment,
  'principal',p.total,'known_recorded_paid',v_paid,'known_selected_due',p.total-v_paid);
END; $$;

CREATE FUNCTION private.fiscal_materialize_selected_obligation_manifest(p_org uuid,p_capture uuid,p_branch uuid,p_revisions jsonb,p_sales uuid[],p_purchases uuid[])
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE cap private.fiscal_prospective_capture%ROWTYPE; pin private.fiscal_prospective_old_daily_close_pin%ROWTYPE;
 c public.daily_closes%ROWTYPE; v_scope uuid[]; revisions jsonb; cfg jsonb; cutoff timestamptz; v_id uuid;
 x jsonb; sources jsonb:='[]'::jsonb; existing jsonb; pin_digest text; n integer:=0;
BEGIN
 IF NOT private.fiscal_stage_owner(p_org) OR NOT public.user_may_access_branch(p_branch)
 OR NOT COALESCE(public.can_permission('customers.view') AND public.can_permission('suppliers.view'),false)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OBLIGATION_OWNER_REQUIRED'); END IF;
 IF p_sales IS NULL OR p_purchases IS NULL OR cardinality(p_sales)+cardinality(p_purchases) NOT BETWEEN 1 AND 20
 OR array_position(p_sales,NULL::uuid) IS NOT NULL OR array_position(p_purchases,NULL::uuid) IS NOT NULL
 OR (SELECT count(DISTINCT v) FROM unnest(p_sales) v)<>cardinality(p_sales)
 OR (SELECT count(DISTINCT v) FROM unnest(p_purchases) v)<>cardinality(p_purchases)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SELECTED_OBLIGATION_SCOPE_INVALID'); END IF;
 PERFORM 1 FROM public.organizations WHERE id=p_org AND is_active FOR UPDATE;
 IF NOT FOUND OR NOT private.fiscal_stage_owner(p_org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OBLIGATION_OWNER_REQUIRED'); END IF;
 SELECT * INTO cap FROM private.fiscal_prospective_capture WHERE id=p_capture AND organization_id=p_org AND owner_id=auth.uid();
 SELECT array_agg(id ORDER BY id) INTO v_scope FROM public.branches WHERE organization_id=p_org;
 IF cap.id IS NULL OR v_scope IS NULL OR NOT p_branch=ANY(v_scope)
 OR EXISTS(SELECT 1 FROM public.branches WHERE organization_id=p_org AND is_active IS DISTINCT FROM true)
 OR EXISTS(SELECT 1 FROM unnest(v_scope) b(id) WHERE NOT public.user_may_access_branch(b.id))
 OR (SELECT array_agg(key::uuid ORDER BY key::uuid) FROM jsonb_object_keys(cap.boundaries) t(key)) IS DISTINCT FROM v_scope
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OBLIGATION_SCOPE_UNKNOWN'); END IF;
 revisions:=private.fiscal_scope_revisions(p_org,v_scope);
 IF revisions IS NULL OR revisions IS DISTINCT FROM p_revisions
 OR EXISTS(SELECT 1 FROM private.fiscal_period_registry WHERE organization_id=p_org AND sealed_through IS NOT NULL)
 OR EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=p_org)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OBLIGATION_MANIFEST_STALE'); END IF;
 cutoff:=(cap.boundaries->p_branch::text->>'cutoff_at')::timestamptz;
 SELECT jsonb_build_object('mode',bs.business_day_mode,'start',bs.business_day_start,'end',bs.business_day_end)
 INTO cfg FROM public.branch_settings bs WHERE bs.branch_id=p_branch FOR SHARE;
 IF cfg IS DISTINCT FROM cap.boundaries->p_branch::text->'config' OR private.business_day_fixed_cutoff(p_branch,cap.through_date) IS DISTINCT FROM cutoff
 OR cutoff<=cap.captured_at OR statement_timestamp()<cutoff OR (revisions->>p_branch::text)::bigint<=(cap.branch_revisions->>p_branch::text)::bigint
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OBLIGATION_FINAL_CUTOFF_REQUIRED'); END IF;
 SELECT * INTO pin FROM private.fiscal_prospective_old_daily_close_pin WHERE capture_id=p_capture AND branch_id=p_branch AND business_date=cap.through_date;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OBLIGATION_FINAL_PIN_REQUIRED'); END IF;
 SELECT * INTO c FROM public.daily_closes WHERE id=pin.daily_close_id AND branch_id=p_branch AND business_date=cap.through_date AND status='closed' FOR SHARE;
 IF NOT FOUND OR pin.source_digest IS DISTINCT FROM md5(to_jsonb(c)::text) OR pin.report_snapshot IS DISTINCT FROM c.report_snapshot
 OR (c.report_snapshot->>'window_end')::timestamptz IS DISTINCT FROM cutoff
 OR NOT EXISTS(SELECT 1 FROM private.fiscal_manual_day_close_source src WHERE src.daily_close_id=c.id AND src.branch_id=p_branch
  AND src.effective_date=cap.through_date AND src.snapshot_digest=md5(c.report_snapshot::text) AND src.window_end=cutoff)
 OR NOT EXISTS(SELECT 1 FROM public.business_day_state WHERE branch_id=p_branch AND business_date=cap.through_date+1 AND started_at=cutoff)
 OR EXISTS(SELECT 1 FROM public.shifts WHERE branch_id=p_branch AND status='open')
 OR EXISTS(SELECT 1 FROM public.orders WHERE branch_id=p_branch AND status IN('open','held'))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OBLIGATION_FINAL_PIN_CONFLICT'); END IF;
 pin_digest:=pin.source_digest;
 FOREACH v_id IN ARRAY p_sales LOOP
  x:=private.fiscal_selected_employee_credit_source(p_branch,v_id,cutoff,cap.through_date);
  IF x->>'success' IS DISTINCT FROM 'true' THEN RETURN x||jsonb_build_object('source_id',v_id,'ready',false); END IF;
  sources:=sources||jsonb_build_array(x||jsonb_build_object('cutoff_pin_id',pin.daily_close_id,'cutoff_pin_digest',pin_digest,'cutoff_at',cutoff));
 END LOOP;
 FOREACH v_id IN ARRAY p_purchases LOOP
  x:=private.fiscal_selected_supplier_credit_source(p_branch,v_id,cutoff,cap.through_date);
  IF x->>'success' IS DISTINCT FROM 'true' THEN RETURN x||jsonb_build_object('source_id',v_id,'ready',false); END IF;
  sources:=sources||jsonb_build_array(x||jsonb_build_object('cutoff_pin_id',pin.daily_close_id,'cutoff_pin_digest',pin_digest,'cutoff_at',cutoff));
 END LOOP;
 FOR x IN SELECT value FROM jsonb_array_elements(sources) LOOP
  SELECT source_manifest INTO existing FROM private.fiscal_selected_obligation_manifest
   WHERE capture_id=p_capture AND branch_id=p_branch AND kind=x->>'kind' AND source_id=(x->>'source_id')::uuid;
  IF FOUND AND existing IS DISTINCT FROM x THEN RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_OBLIGATION_MANIFEST_CONFLICT'); END IF;
 END LOOP;
 IF NOT private.fiscal_stage_owner(p_org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OBLIGATION_OWNER_REQUIRED'); END IF;
 FOR x IN SELECT value FROM jsonb_array_elements(sources) LOOP
  INSERT INTO private.fiscal_selected_obligation_manifest(capture_id,branch_id,kind,source_id,source_manifest)
  VALUES(p_capture,p_branch,x->>'kind',(x->>'source_id')::uuid,x) ON CONFLICT(capture_id,branch_id,kind,source_id) DO NOTHING;
  IF FOUND THEN n:=n+1; END IF;
 END LOOP;
 RETURN jsonb_build_object('success',true,'ready',false,'historically_certified',false,'selected_only',true,'new_sources',n,
 'capture_id',p_capture,'branch_id',p_branch,'sources',sources,'opening_assessments_created',false,'receipt_created',false,
 'operational_holdings_changed',false,'blockers',jsonb_build_array('FISCAL_COMPLETE_PARTY_SCOPE_UNVERIFIED','FISCAL_HISTORICAL_WORKDATE_CONTINUITY_UNVERIFIED','FISCAL_FULL_WRITER_FENCE_NOT_READY'));
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_selected_employee_credit_source(uuid,uuid,timestamptz,date),
 private.fiscal_selected_supplier_credit_source(uuid,uuid,timestamptz,date),
 private.fiscal_materialize_selected_obligation_manifest(uuid,uuid,uuid,jsonb,uuid[],uuid[]) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
