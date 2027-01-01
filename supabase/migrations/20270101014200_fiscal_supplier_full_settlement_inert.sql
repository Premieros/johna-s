-- Disabled same-branch selected supplier full settlement. An old invoice may
-- remain payable: only the NEW payment's effective/posting date is guarded.
BEGIN;
CREATE FUNCTION private.fiscal_supplier_full_settlement_ready(p_org uuid) RETURNS boolean
 LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$;
CREATE TABLE private.fiscal_supplier_full_settlement_source(
 payment_id uuid PRIMARY KEY REFERENCES public.supplier_payments(id),
 treasury_transaction_id uuid UNIQUE NOT NULL REFERENCES public.treasury_transactions(id),
 journal_id uuid UNIQUE NOT NULL REFERENCES public.journal_entries(id),
 branch_id uuid NOT NULL REFERENCES public.branches(id),supplier_id uuid NOT NULL REFERENCES public.suppliers(id),
 purchase_id uuid NOT NULL REFERENCES public.purchases(id),treasury_account_id uuid NOT NULL REFERENCES public.treasury_accounts(id),
 effective_date date NOT NULL,amount numeric NOT NULL CHECK(amount>0),payment_method text NOT NULL CHECK(payment_method IN('cash','transfer')),
 paid_before numeric NOT NULL,paid_after numeric NOT NULL CHECK(paid_after=paid_before+amount)
);
ALTER TABLE private.fiscal_supplier_full_settlement_source ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_supplier_full_settlement_source FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_supplier_full_settlement_source_immutable BEFORE UPDATE OR DELETE ON private.fiscal_supplier_full_settlement_source
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE FUNCTION private.fiscal_supplier_full_settlement_enter(p_branch uuid,p_account uuid,p_purchase uuid)
 RETURNS date LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid; v_day date;
BEGIN
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 IF NOT FOUND OR private.fiscal_stage_ready(v_org) IS NOT TRUE OR private.fiscal_supplier_full_settlement_ready(v_org) IS NOT TRUE THEN RETURN NULL; END IF;
 IF auth.uid() IS NULL OR NOT public.user_may_access_branch(p_branch) OR NOT public.can_permission('procurement.payment.create')
 THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 -- Registry before actual funding account/purchase locks. This slice is
 -- selected invoice and same-branch funding only.
 PERFORM 1 FROM private.fiscal_period_registry WHERE branch_id=p_branch AND organization_id=v_org FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 IF p_purchase IS NULL THEN RAISE EXCEPTION 'FISCAL_SUPPLIER_SETTLEMENT_SCOPE_UNSUPPORTED'; END IF;
 PERFORM 1 FROM public.treasury_accounts WHERE id=p_account AND branch_id=p_branch AND organization_id=v_org
 AND scope='branch' AND is_active AND account_type IN('cash','bank') FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SUPPLIER_SETTLEMENT_SCOPE_UNSUPPORTED'; END IF;
 PERFORM 1 FROM public.branch_settings WHERE branch_id=p_branch FOR SHARE;
 PERFORM 1 FROM public.business_day_state WHERE branch_id=p_branch FOR SHARE;
 v_day:=private.fiscal_stage_current_fixed_date(v_org,p_branch);
 IF v_day IS NULL THEN RAISE EXCEPTION 'FISCAL_EFFECTIVE_DATE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,p_branch,v_day);
 -- The actual canonical _post_journal_entry posts CURRENT_DATE. No override,
 -- backdating or invented effective date if the configured work day differs.
 IF v_day IS DISTINCT FROM CURRENT_DATE THEN RAISE EXCEPTION 'FISCAL_SUPPLIER_POSTING_DATE_CONFLICT'; END IF;
 RETURN v_day;
END; $$;
CREATE FUNCTION private.fiscal_supplier_full_settlement_validate(p_branch uuid,p_account uuid,p_purchase uuid,p_day date,p_amount numeric,p_open numeric)
 RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid;
BEGIN
 IF p_day IS NULL THEN RETURN; END IF;
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 IF p_purchase IS NULL OR p_open IS NULL OR p_open<=0 OR round(p_amount,2) IS DISTINCT FROM p_open
 THEN RAISE EXCEPTION 'FISCAL_SUPPLIER_FULL_SETTLEMENT_REQUIRED'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.treasury_accounts WHERE id=p_account AND branch_id=p_branch AND organization_id=v_org
 AND scope='branch' AND is_active AND account_type IN('cash','bank'))
 OR private.fiscal_stage_current_fixed_date(v_org,p_branch) IS DISTINCT FROM p_day OR p_day IS DISTINCT FROM CURRENT_DATE
 THEN RAISE EXCEPTION 'FISCAL_SUPPLIER_SETTLEMENT_SCOPE_UNSUPPORTED'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,p_branch,p_day);
END; $$;
CREATE FUNCTION private.fiscal_supplier_full_settlement_touch(p_branch uuid,p_supplier uuid,p_purchase uuid,p_account uuid,p_day date,
 p_amount numeric,p_before_paid numeric,p_payment uuid,p_tx uuid)
 RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid; v_started timestamptz; v_cutoff timestamptz; v_account uuid; v_method text; v_ap uuid; v_journal uuid;
 v_debit numeric; v_credit numeric; v_ap_debit numeric; v_account_credit numeric;
BEGIN
 IF p_day IS NULL THEN RETURN; END IF;
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 SELECT started_at INTO v_started FROM public.business_day_state WHERE branch_id=p_branch AND business_date=p_day;
 v_cutoff:=private.business_day_fixed_cutoff(p_branch,p_day);
 SELECT account_id,CASE WHEN account_type='cash' THEN 'cash' ELSE 'transfer' END INTO v_account,v_method
 FROM public.treasury_accounts WHERE id=p_account AND branch_id=p_branch AND organization_id=v_org
 AND scope='branch' AND is_active AND account_type IN('cash','bank');
 IF NOT FOUND OR v_started IS NULL OR v_cutoff IS NULL OR p_amount<=0 OR private.fiscal_stage_current_fixed_date(v_org,p_branch) IS DISTINCT FROM p_day
 OR NOT EXISTS(SELECT 1 FROM public.supplier_payments WHERE id=p_payment AND branch_id=p_branch AND supplier_id=p_supplier AND purchase_id=p_purchase
 AND treasury_account_id=p_account AND treasury_transaction_id=p_tx AND amount=p_amount AND payment_method=v_method AND allocation_mode='managed'
 AND created_at>=v_started AND created_at<v_cutoff)
 OR NOT EXISTS(SELECT 1 FROM public.treasury_transactions WHERE id=p_tx AND branch_id=p_branch AND organization_id=v_org
 AND transaction_type='withdrawal' AND from_account_id=p_account AND from_branch_id=p_branch
 AND reference_type='supplier_payment' AND reference_id=p_payment AND amount=p_amount AND created_at>=v_started AND created_at<v_cutoff)
 OR NOT EXISTS(SELECT 1 FROM public.purchases WHERE id=p_purchase AND branch_id=p_branch AND supplier_id=p_supplier AND status='completed'
 AND paid_amount=p_before_paid+p_amount AND round(total-paid_amount-COALESCE(returned_amount,0),2)=0)
 OR public._supplier_payment_net_allocated(p_payment) IS DISTINCT FROM p_amount
 OR NOT EXISTS(SELECT 1 FROM public.supplier_payment_allocations WHERE supplier_payment_id=p_payment AND purchase_id=p_purchase AND event_type='apply')
 OR EXISTS(SELECT 1 FROM public.supplier_payment_allocations WHERE supplier_payment_id=p_payment
  AND (purchase_id IS DISTINCT FROM p_purchase OR event_type IS DISTINCT FROM 'apply'))
 THEN RAISE EXCEPTION 'FISCAL_SUPPLIER_PAYMENT_SOURCE_UNKNOWN'; END IF;
 SELECT id INTO STRICT v_journal FROM public.journal_entries WHERE branch_id=p_branch AND reference_type='supplier_payment'
 AND reference_id=p_payment AND entry_date=p_day;
 v_ap:=public.resolve_account_key(p_branch,'ap');
 IF v_ap IS NULL OR v_account IS NULL OR v_ap=v_account THEN RAISE EXCEPTION 'FISCAL_SUPPLIER_PAYMENT_SOURCE_UNKNOWN'; END IF;
 SELECT sum(debit),sum(credit),sum(CASE WHEN account_id=v_ap THEN debit ELSE 0 END),sum(CASE WHEN account_id=v_account THEN credit ELSE 0 END)
 INTO v_debit,v_credit,v_ap_debit,v_account_credit FROM public.journal_entry_lines WHERE journal_entry_id=v_journal;
 IF v_debit IS DISTINCT FROM p_amount OR v_credit IS DISTINCT FROM p_amount
 OR v_ap_debit IS DISTINCT FROM p_amount OR v_account_credit IS DISTINCT FROM p_amount
 THEN RAISE EXCEPTION 'FISCAL_SUPPLIER_PAYMENT_SOURCE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,p_branch,p_day);
 INSERT INTO private.fiscal_supplier_full_settlement_source(payment_id,treasury_transaction_id,journal_id,branch_id,supplier_id,purchase_id,
 treasury_account_id,effective_date,amount,payment_method,paid_before,paid_after)
 VALUES(p_payment,p_tx,v_journal,p_branch,p_supplier,p_purchase,p_account,p_day,p_amount,v_method,p_before_paid,p_before_paid+p_amount);
 UPDATE private.fiscal_period_registry SET evidence_revision=evidence_revision+1 WHERE branch_id=p_branch AND organization_id=v_org;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_supplier_full_settlement_ready(uuid),private.fiscal_supplier_full_settlement_enter(uuid,uuid,uuid),
 private.fiscal_supplier_full_settlement_validate(uuid,uuid,uuid,date,numeric,numeric),
 private.fiscal_supplier_full_settlement_touch(uuid,uuid,uuid,uuid,date,numeric,numeric,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
DO $bind$
DECLARE d text;
 decl constant text:='v_payment_id uuid;';
 lock_marker constant text:=$m$-- Lock the selected funding account for the duration of the payment.$m$;
 number_marker constant text:=$m$v_number := (public.next_document_number('supplier_payment')->>'number')::text;$m$;
 success constant text:=$m$RETURN jsonb_build_object(
    'success', true,
    'payment_id', v_payment_id,$m$;
BEGIN
 d:=pg_get_functiondef('public.pay_supplier_from_treasury(uuid,uuid,numeric,uuid,uuid,text)'::regprocedure);
 IF (length(d)-length(replace(d,decl,'')))/length(decl)<>1
 OR (length(d)-length(replace(d,lock_marker,'')))/length(lock_marker)<>1
 OR (length(d)-length(replace(d,number_marker,'')))/length(number_marker)<>1
 OR (length(d)-length(replace(d,success,'')))/length(success)<>1
 THEN RAISE EXCEPTION 'fiscal supplier settlement binding source drift'; END IF;
 d:=replace(d,decl,decl||chr(10)||'  v_fiscal_supplier_day date; v_fiscal_supplier_paid numeric;');
 d:=replace(d,lock_marker,'v_fiscal_supplier_day:=private.fiscal_supplier_full_settlement_enter(p_branch_id,p_treasury_account_id,p_purchase_id);'||chr(10)||'  '||lock_marker);
 d:=replace(d,number_marker,$m$IF v_fiscal_supplier_day IS NOT NULL THEN
    v_fiscal_supplier_paid:=v_purchase.paid_amount;
    PERFORM private.fiscal_supplier_full_settlement_validate(p_branch_id,v_source.id,p_purchase_id,v_fiscal_supplier_day,p_amount,
      round(v_purchase.total-v_purchase.paid_amount-v_purchase.returned_amount,2));
  END IF;$m$||chr(10)||'  '||number_marker);
 d:=replace(d,success,'PERFORM private.fiscal_supplier_full_settlement_touch(p_branch_id,p_supplier_id,p_purchase_id,v_source.id,v_fiscal_supplier_day,round(p_amount,2),v_fiscal_supplier_paid,v_payment_id,v_tx_id);'||chr(10)||'  '||success);
 EXECUTE d;
END $bind$;
COMMIT;
