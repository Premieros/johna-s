-- Disabled first same-date direct cash-to-card correction. The canonical
-- approval and single current-day journal update remain authoritative.
BEGIN;
CREATE FUNCTION private.fiscal_payment_correction_ready(p_org uuid) RETURNS boolean
 LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$;
CREATE TABLE private.fiscal_payment_correction_source(
 sale_id uuid PRIMARY KEY REFERENCES public.sales(id),branch_id uuid NOT NULL REFERENCES public.branches(id),
 shift_id uuid NOT NULL REFERENCES public.shifts(id),effective_date date NOT NULL,journal_id uuid NOT NULL REFERENCES public.journal_entries(id),
 amount numeric NOT NULL CHECK(amount>0),old_method text NOT NULL CHECK(old_method='cash'),
 new_method text NOT NULL CHECK(new_method='card'),actor_id uuid NOT NULL
);
ALTER TABLE private.fiscal_payment_correction_source ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_payment_correction_source FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_payment_correction_source_immutable BEFORE UPDATE OR DELETE ON private.fiscal_payment_correction_source
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE FUNCTION private.fiscal_payment_correction_enter(p_sale uuid)
 RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_branch uuid; v_org uuid; v_day date; v_src private.fiscal_sale_source%ROWTYPE;
BEGIN
 SELECT s.branch_id,b.organization_id INTO v_branch,v_org FROM public.sales s
 JOIN public.branches b ON b.id=s.branch_id AND b.is_active WHERE s.id=p_sale;
 IF NOT FOUND OR private.fiscal_stage_ready(v_org) IS NOT TRUE OR private.fiscal_payment_correction_ready(v_org) IS NOT TRUE THEN RETURN NULL; END IF;
 IF auth.uid() IS NULL OR NOT public.user_may_access_branch(v_branch) THEN
  RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 PERFORM 1 FROM private.fiscal_period_registry WHERE branch_id=v_branch AND organization_id=v_org FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 PERFORM 1 FROM public.branch_settings WHERE branch_id=v_branch FOR SHARE;
 PERFORM 1 FROM public.business_day_state WHERE branch_id=v_branch FOR SHARE;
 v_day:=private.fiscal_stage_current_fixed_date(v_org,v_branch);
 IF v_day IS NULL THEN RAISE EXCEPTION 'FISCAL_EFFECTIVE_DATE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,v_branch,v_day);
 -- Split, returned and invalid canonical routes can refuse before validation.
 -- The locked ordinary sale must prove its original shift before any mutation.
 SELECT * INTO v_src FROM private.fiscal_sale_source WHERE sale_id=p_sale AND branch_id=v_branch;
 IF FOUND THEN
  PERFORM private.fiscal_assert_open_date(v_org,v_branch,v_src.effective_date);
  IF v_src.effective_date IS DISTINCT FROM v_day THEN RAISE EXCEPTION 'FISCAL_EFFECTIVE_DATE_UNKNOWN'; END IF;
  PERFORM 1 FROM public.shifts WHERE id=v_src.shift_id AND branch_id=v_branch AND status='open' FOR SHARE;
  IF NOT FOUND OR (SELECT count(*) FROM public.shifts WHERE branch_id=v_branch AND status='open')<>1
  THEN RAISE EXCEPTION 'FISCAL_SHIFT_SCOPE_UNKNOWN'; END IF;
 END IF;
 RETURN jsonb_build_object('branch_id',v_branch,'effective_date',v_day);
END; $$;
-- Exact source check, also used after the canonical correction. The locked
-- sale has one actual tender shift row and one original balanced journal.
CREATE FUNCTION private.fiscal_payment_correction_evidence(p_sale uuid,p_branch uuid,p_day date,p_method text,p_amount numeric)
 RETURNS uuid LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_src private.fiscal_sale_source%ROWTYPE; v_journal uuid; v_cash uuid; v_bank uuid;
 v_debit numeric; v_credit numeric; v_cash_debit numeric; v_bank_debit numeric;
BEGIN
 IF p_day IS NULL THEN RETURN NULL; END IF;
 SELECT * INTO v_src FROM private.fiscal_sale_source WHERE sale_id=p_sale AND branch_id=p_branch AND effective_date=p_day;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_PAYMENT_CORRECTION_SOURCE_UNKNOWN'; END IF;
 IF p_method NOT IN ('cash','card') OR p_amount<=0 OR NOT EXISTS(
  SELECT 1 FROM public.sales WHERE id=p_sale AND branch_id=p_branch AND status='completed' AND payment_method=p_method
  AND paid_amount=p_amount AND total=p_amount AND COALESCE(refunded_amount,0)=0)
 OR EXISTS(SELECT 1 FROM public.sale_payments WHERE sale_id=p_sale)
 OR EXISTS(SELECT 1 FROM public.sale_items WHERE sale_id=p_sale AND COALESCE(refunded_quantity,0)<>0)
 THEN RAISE EXCEPTION 'FISCAL_PAYMENT_CORRECTION_SCOPE_UNSUPPORTED'; END IF;
 IF (SELECT count(*) FROM public.shift_operations WHERE reference_type='sale' AND operation_type='sale' AND reference_id=p_sale)<>1
 OR NOT EXISTS(SELECT 1 FROM public.shift_operations WHERE reference_type='sale' AND operation_type='sale' AND reference_id=p_sale
 AND shift_id=v_src.shift_id AND payment_method=p_method AND amount=p_amount)
 THEN RAISE EXCEPTION 'FISCAL_PAYMENT_CORRECTION_SOURCE_UNKNOWN'; END IF;
 SELECT id INTO STRICT v_journal FROM public.journal_entries WHERE branch_id=p_branch AND reference_type='sale' AND reference_id=p_sale;
 v_cash:=public.resolve_account_key(p_branch,'cash');v_bank:=public.resolve_account_key(p_branch,'bank');
 IF v_cash IS NULL OR v_bank IS NULL OR v_cash=v_bank THEN RAISE EXCEPTION 'FISCAL_PAYMENT_CORRECTION_SOURCE_UNKNOWN'; END IF;
 SELECT sum(debit),sum(credit),sum(CASE WHEN account_id=v_cash THEN debit ELSE 0 END),sum(CASE WHEN account_id=v_bank THEN debit ELSE 0 END)
 INTO v_debit,v_credit,v_cash_debit,v_bank_debit FROM public.journal_entry_lines WHERE journal_entry_id=v_journal;
 IF v_debit IS NULL OR v_debit IS DISTINCT FROM v_credit
 OR v_cash_debit IS DISTINCT FROM (CASE WHEN p_method='cash' THEN p_amount ELSE 0 END)
 OR v_bank_debit IS DISTINCT FROM (CASE WHEN p_method='card' THEN p_amount ELSE 0 END)
 THEN RAISE EXCEPTION 'FISCAL_PAYMENT_CORRECTION_SOURCE_UNKNOWN'; END IF;
 RETURN v_journal;
END; $$;
CREATE FUNCTION private.fiscal_payment_correction_validate(p_sale uuid,p_branch uuid,p_day date,p_old text,p_new text,p_amount numeric)
 RETURNS uuid LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_journal uuid;
BEGIN
 IF p_day IS NULL THEN RETURN NULL; END IF;
 IF p_old='cash' AND p_new IN ('cash','card') THEN
  IF EXISTS(SELECT 1 FROM private.fiscal_payment_correction_source WHERE sale_id=p_sale)
  THEN RAISE EXCEPTION 'FISCAL_PAYMENT_CORRECTION_SCOPE_UNSUPPORTED'; END IF;
  RETURN private.fiscal_payment_correction_evidence(p_sale,p_branch,p_day,p_old,p_amount);
 ELSIF p_old='card' AND p_new='card' THEN
  v_journal:=private.fiscal_payment_correction_evidence(p_sale,p_branch,p_day,p_old,p_amount);
  IF NOT EXISTS(SELECT 1 FROM private.fiscal_payment_correction_source WHERE sale_id=p_sale
   AND branch_id=p_branch AND effective_date=p_day AND amount=p_amount AND journal_id=v_journal)
  THEN RAISE EXCEPTION 'FISCAL_PAYMENT_CORRECTION_SOURCE_UNKNOWN'; END IF;
  RETURN v_journal;
 END IF;
 RAISE EXCEPTION 'FISCAL_PAYMENT_CORRECTION_SCOPE_UNSUPPORTED';
END; $$;
CREATE FUNCTION private.fiscal_payment_correction_touch(p_sale uuid,p_branch uuid,p_day date,p_journal uuid,p_amount numeric)
 RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_src private.fiscal_sale_source%ROWTYPE; v_org uuid;
BEGIN
 IF p_day IS NULL THEN RETURN; END IF;
 IF p_journal IS NULL OR private.fiscal_payment_correction_evidence(p_sale,p_branch,p_day,'card',p_amount) IS DISTINCT FROM p_journal
 THEN RAISE EXCEPTION 'FISCAL_PAYMENT_CORRECTION_SOURCE_UNKNOWN'; END IF;
 SELECT * INTO STRICT v_src FROM private.fiscal_sale_source WHERE sale_id=p_sale AND branch_id=p_branch AND effective_date=p_day;
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 PERFORM private.fiscal_assert_open_date(v_org,p_branch,p_day);
 INSERT INTO private.fiscal_payment_correction_source(sale_id,branch_id,shift_id,effective_date,journal_id,amount,old_method,new_method,actor_id)
 VALUES(p_sale,p_branch,v_src.shift_id,p_day,p_journal,p_amount,'cash','card',auth.uid());
 UPDATE private.fiscal_period_registry SET evidence_revision=evidence_revision+1 WHERE branch_id=p_branch AND organization_id=v_org;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_payment_correction_ready(uuid),private.fiscal_payment_correction_enter(uuid),
 private.fiscal_payment_correction_evidence(uuid,uuid,date,text,numeric),private.fiscal_payment_correction_validate(uuid,uuid,date,text,text,numeric),
 private.fiscal_payment_correction_touch(uuid,uuid,date,uuid,numeric) FROM PUBLIC,anon,authenticated,service_role;
DO $bind$
DECLARE d text;
 decl constant text:=$m$DECLARE
  v_uid uuid := auth.uid();$m$;
 acquire constant text:=$m$SELECT id, branch_id, payment_method, paid_amount, status, invoice_number
    INTO v_sale
  FROM public.sales
  WHERE id = p_sale_id
  FOR UPDATE;$m$;
 recheck constant text:=$m$IF lower(COALESCE(v_sale.payment_method, 'cash')) = p_new_method THEN$m$;
 success constant text:=$m$RETURN jsonb_build_object('success', true, 'sale_id', p_sale_id,
    'old_method', v_sale.payment_method, 'payment_method', p_new_method);$m$;
BEGIN
 d:=pg_get_functiondef('public.change_sale_payment_method(uuid,text,text)'::regprocedure);
 IF (length(d)-length(replace(d,decl,'')))/length(decl)<>1
 OR (length(d)-length(replace(d,acquire,'')))/length(acquire)<>1
 OR (length(d)-length(replace(d,recheck,'')))/length(recheck)<>1
 OR (length(d)-length(replace(d,success,'')))/length(success)<>1
 THEN RAISE EXCEPTION 'fiscal payment correction binding source drift'; END IF;
 d:=replace(d,decl,decl||chr(10)||'  v_fiscal_correction_scope jsonb;'||chr(10)||'  v_fiscal_correction_day date;'||chr(10)||'  v_fiscal_correction_journal uuid;');
 d:=replace(d,acquire,'v_fiscal_correction_scope:=private.fiscal_payment_correction_enter(p_sale_id);'||chr(10)||'  v_fiscal_correction_day:=(v_fiscal_correction_scope->>''effective_date'')::date;'||chr(10)||'  '||acquire);
 d:=replace(d,recheck,'IF v_fiscal_correction_scope IS NOT NULL AND (v_fiscal_correction_scope->>''branch_id'')::uuid IS DISTINCT FROM v_sale.branch_id THEN RAISE EXCEPTION ''FISCAL_SCOPE_UNKNOWN''; END IF;'||chr(10)||'  IF v_fiscal_correction_scope IS NULL AND EXISTS(SELECT 1 FROM public.branches b WHERE b.id=v_sale.branch_id AND private.fiscal_stage_ready(b.organization_id) IS TRUE AND private.fiscal_payment_correction_ready(b.organization_id) IS TRUE) THEN RAISE EXCEPTION ''FISCAL_SCOPE_UNKNOWN''; END IF;'||chr(10)||'  v_fiscal_correction_journal:=private.fiscal_payment_correction_validate(p_sale_id,v_sale.branch_id,v_fiscal_correction_day,v_sale.payment_method,p_new_method,v_sale.paid_amount);'||chr(10)||'  '||recheck);
 d:=replace(d,success,'PERFORM private.fiscal_payment_correction_touch(p_sale_id,v_sale.branch_id,v_fiscal_correction_day,v_fiscal_correction_journal,v_sale.paid_amount);'||chr(10)||'  '||success);
 EXECUTE d;
END $bind$;
COMMIT;
