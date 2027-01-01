-- Staged selected-invoice receipts. Existing prior receivables remain payable.
BEGIN;
CREATE FUNCTION private.fiscal_customer_full_receipt_ready(p_org uuid) RETURNS boolean
 LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$;
CREATE TABLE private.fiscal_customer_full_receipt_source(
 payment_id uuid PRIMARY KEY REFERENCES public.customer_payments(id),
 journal_id uuid UNIQUE NOT NULL REFERENCES public.journal_entries(id),
 branch_id uuid NOT NULL REFERENCES public.branches(id), customer_id uuid NOT NULL REFERENCES public.customers(id),
 sale_id uuid NOT NULL REFERENCES public.sales(id), effective_date date NOT NULL,
 amount numeric NOT NULL CHECK(amount>0), payment_method text NOT NULL CHECK(payment_method IN('cash','card','transfer')),
 paid_before numeric NOT NULL, paid_after numeric NOT NULL CHECK(paid_after=paid_before+amount)
);
ALTER TABLE private.fiscal_customer_full_receipt_source ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_customer_full_receipt_source FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_customer_full_receipt_source_immutable BEFORE UPDATE OR DELETE ON private.fiscal_customer_full_receipt_source
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE FUNCTION private.fiscal_customer_full_receipt_enter(p_branch uuid,p_sale uuid,p_method text)
 RETURNS date LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid; v_day date;
BEGIN
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 IF NOT FOUND OR private.fiscal_stage_ready(v_org) IS NOT TRUE OR private.fiscal_customer_full_receipt_ready(v_org) IS NOT TRUE THEN RETURN NULL; END IF;
 IF auth.uid() IS NULL OR NOT public.user_may_access_branch(p_branch) OR NOT public.can_permission('sales.payment.receive')
 THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 PERFORM 1 FROM private.fiscal_period_registry WHERE branch_id=p_branch AND organization_id=v_org FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 IF p_sale IS NULL OR p_method IS NULL OR p_method NOT IN('cash','card','transfer')
 THEN RAISE EXCEPTION 'FISCAL_CUSTOMER_RECEIPT_SCOPE_UNSUPPORTED'; END IF;
 PERFORM 1 FROM public.branch_settings WHERE branch_id=p_branch FOR SHARE;
 PERFORM 1 FROM public.business_day_state WHERE branch_id=p_branch FOR SHARE;
 v_day:=private.fiscal_stage_current_fixed_date(v_org,p_branch);
 IF v_day IS NULL THEN RAISE EXCEPTION 'FISCAL_EFFECTIVE_DATE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,p_branch,v_day);
 IF v_day IS DISTINCT FROM CURRENT_DATE THEN RAISE EXCEPTION 'FISCAL_CUSTOMER_POSTING_DATE_CONFLICT'; END IF;
 RETURN v_day;
END; $$;
CREATE FUNCTION private.fiscal_customer_full_receipt_touch(p_branch uuid,p_customer uuid,p_sale uuid,p_day date,
 p_amount numeric,p_method text,p_before_paid numeric,p_payment uuid)
 RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid; v_started timestamptz; v_cutoff timestamptz; v_account uuid; v_ar uuid; v_journal uuid;
 v_debit numeric; v_credit numeric; v_ar_credit numeric; v_account_debit numeric;
BEGIN
 IF p_day IS NULL THEN RETURN; END IF;
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 SELECT started_at INTO v_started FROM public.business_day_state WHERE branch_id=p_branch AND business_date=p_day;
 v_cutoff:=private.business_day_fixed_cutoff(p_branch,p_day);
 IF v_started IS NULL OR v_cutoff IS NULL OR p_amount<=0
 OR private.fiscal_stage_current_fixed_date(v_org,p_branch) IS DISTINCT FROM p_day
 OR NOT EXISTS(SELECT 1 FROM public.customer_payments WHERE id=p_payment AND branch_id=p_branch AND customer_id=p_customer
 AND sale_id=p_sale AND amount=p_amount AND payment_method=p_method AND created_at>=v_started AND created_at<v_cutoff)
 OR NOT EXISTS(SELECT 1 FROM public.sales WHERE id=p_sale AND branch_id=p_branch AND customer_id=p_customer AND status<>'returned'
 AND paid_amount=p_before_paid+p_amount AND round(total-paid_amount-COALESCE(refunded_amount,0),2)=0)
 THEN RAISE EXCEPTION 'FISCAL_CUSTOMER_PAYMENT_SOURCE_UNKNOWN'; END IF;
 SELECT id INTO STRICT v_journal FROM public.journal_entries WHERE branch_id=p_branch AND reference_type='payment'
 AND reference_id=p_payment AND entry_date=p_day;
 v_ar:=public.resolve_account_key(p_branch,'ar');
 v_account:=public.resolve_account_key(p_branch,CASE WHEN p_method='cash' THEN 'cash' ELSE 'bank' END);
 IF v_ar IS NULL OR v_account IS NULL OR v_ar=v_account THEN RAISE EXCEPTION 'FISCAL_CUSTOMER_PAYMENT_SOURCE_UNKNOWN'; END IF;
 SELECT sum(debit),sum(credit),sum(CASE WHEN account_id=v_ar AND customer_id=p_customer THEN credit ELSE 0 END),sum(CASE WHEN account_id=v_account THEN debit ELSE 0 END)
 INTO v_debit,v_credit,v_ar_credit,v_account_debit FROM public.journal_entry_lines WHERE journal_entry_id=v_journal;
 IF v_debit IS DISTINCT FROM p_amount OR v_credit IS DISTINCT FROM p_amount
 OR v_ar_credit IS DISTINCT FROM p_amount OR v_account_debit IS DISTINCT FROM p_amount
 THEN RAISE EXCEPTION 'FISCAL_CUSTOMER_PAYMENT_SOURCE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,p_branch,p_day);
 INSERT INTO private.fiscal_customer_full_receipt_source(payment_id,journal_id,branch_id,customer_id,sale_id,effective_date,amount,payment_method,paid_before,paid_after)
 VALUES(p_payment,v_journal,p_branch,p_customer,p_sale,p_day,p_amount,p_method,p_before_paid,p_before_paid+p_amount);
 UPDATE private.fiscal_period_registry SET evidence_revision=evidence_revision+1 WHERE branch_id=p_branch AND organization_id=v_org;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_customer_full_receipt_ready(uuid),
 private.fiscal_customer_full_receipt_enter(uuid,uuid,text),
 private.fiscal_customer_full_receipt_touch(uuid,uuid,uuid,date,numeric,text,numeric,uuid) FROM PUBLIC,anon,authenticated,service_role;
DO $bind$
DECLARE d text;
 decl constant text:='v_payment_id uuid;';
 marker constant text:=$m$IF p_sale_id IS NULL AND EXISTS ($m$;
 num constant text:=$m$v_number := (public.next_document_number('payment')->>'number')::text;$m$;
 success constant text:=$m$RETURN jsonb_build_object(
      'success', true,
      'payment_id', v_payment_id,$m$;
BEGIN
 d:=pg_get_functiondef('public.receive_payment(uuid,uuid,numeric,text,uuid,text)'::regprocedure);
 IF (length(d)-length(replace(d,decl,'')))/length(decl)<>1
 OR (length(d)-length(replace(d,marker,'')))/length(marker)<>1
 OR (length(d)-length(replace(d,num,'')))/length(num)<>1
 OR (length(d)-length(replace(d,success,'')))/length(success)<>1
 THEN RAISE EXCEPTION 'fiscal customer receipt binding source drift'; END IF;
 d:=replace(d,decl,decl||chr(10)||'  v_fiscal_customer_day date; v_fiscal_customer_paid numeric;');
 d:=replace(d,marker,'v_fiscal_customer_day:=private.fiscal_customer_full_receipt_enter(p_branch_id,p_sale_id,p_payment_method);'||chr(10)||'    '||marker);
 d:=replace(d,num,$m$IF v_fiscal_customer_day IS NOT NULL THEN
      v_fiscal_customer_paid:=v_sale.paid_amount;
      IF round(v_sale.total-v_sale.paid_amount-v_sale.refunded_amount,2) IS DISTINCT FROM round(p_amount,2)
      THEN RAISE EXCEPTION 'FISCAL_CUSTOMER_FULL_RECEIPT_REQUIRED'; END IF;
    END IF;$m$||chr(10)||'    '||num);
 d:=replace(d,success,'PERFORM private.fiscal_customer_full_receipt_touch(p_branch_id,p_customer_id,p_sale_id,v_fiscal_customer_day,round(p_amount,2),p_payment_method,v_fiscal_customer_paid,v_payment_id);'||chr(10)||'    '||success);
 EXECUTE d;
END $bind$;
COMMIT;
