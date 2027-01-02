-- Read-only canonical purchase admission before UI consumes a serial.
-- The existing dated intent transport remains the only receipt writer;
-- this read never authorizes a posting or selects a cash account silently.
BEGIN;
CREATE FUNCTION public.get_fiscal_purchase_admission_state(p_branch_id uuid,p_item_type text,p_item_id uuid,p_payment_method text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE;v_day date;v_unit uuid;v_unit_name text;
 cash uuid;cash_name text;ready boolean:=false;
BEGIN
 IF auth.uid() IS NULL OR NOT public.can_permission('purchases.manage') THEN RETURN jsonb_build_object('success',false,'error','NOT_ALLOWED'); END IF;
 IF p_branch_id IS NULL OR NOT public.user_may_access_branch(p_branch_id) THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
 SELECT * INTO r FROM private.fiscal_report_receipt_for_branch(p_branch_id);
 IF r.id IS NULL THEN RETURN jsonb_build_object('success',true,'mode','legacy'); END IF;
 IF NOT private.fiscal_report_receipt_scope_valid(p_branch_id,r.id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_RECEIPT_REQUIRED'); END IF;
 IF p_item_id IS NULL OR p_item_type IS NULL OR p_payment_method IS NULL OR p_item_type NOT IN('raw_material','product') OR p_payment_method NOT IN('cash','credit')
 THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_PURCHASE_INPUT_UNSUPPORTED'); END IF;
 v_day:=private.fiscal_stage_current_fixed_date(r.organization_id,p_branch_id);
 IF v_day IS NULL OR v_day<=r.through_date THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_PURCHASE_DATE_UNVERIFIED'); END IF;
 IF private.fiscal_stage_ready(r.organization_id) IS NOT TRUE THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_FRESH_PURCHASE_NOT_READY','business_date',v_day); END IF;
 IF p_item_type='raw_material' THEN
  SELECT COALESCE(u.symbol,u.name) INTO v_unit_name FROM public.raw_materials m JOIN public.units u ON u.id=m.unit_id
   WHERE m.id=p_item_id AND m.branch_id=p_branch_id AND m.is_active;
  ready:=CASE WHEN p_payment_method='cash' THEN private.fiscal_fresh_cash_purchase_ready(r.organization_id) ELSE private.fiscal_fresh_purchase_ready(r.organization_id) END;
 ELSE
  SELECT u.id,u.unit_name INTO v_unit,v_unit_name FROM public.products p JOIN public.product_units u ON u.product_id=p.id
   WHERE p.id=p_item_id AND p.branch_id=p_branch_id AND p.is_active AND u.is_base AND u.conversion_factor=1
   AND (SELECT count(*) FROM public.product_units x WHERE x.product_id=p.id AND x.is_base)=1;
  ready:=private.fiscal_fresh_product_purchase_ready(r.organization_id);
 END IF;
 IF ready IS NOT TRUE THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_FRESH_PURCHASE_NOT_READY','business_date',v_day); END IF;
 IF NULLIF(btrim(v_unit_name),'') IS NULL THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_PURCHASE_SOURCE_UNSUPPORTED'); END IF;
 IF p_payment_method='cash' THEN
  SELECT t.id,t.account_name INTO cash,cash_name FROM public.treasury_accounts t JOIN public.chart_of_accounts a ON a.id=t.account_id
   WHERE t.branch_id=p_branch_id AND t.organization_id=r.organization_id AND t.scope='branch' AND t.kind='branch_cash'
   AND t.account_type='cash' AND t.is_primary AND t.is_active AND a.branch_id=p_branch_id AND a.code='1000' AND a.is_active AND a.account_type='asset'
   AND t.account_id=public.resolve_account_key(p_branch_id,'cash');
  IF cash IS NULL OR (SELECT count(*) FROM public.treasury_accounts t WHERE t.branch_id=p_branch_id AND t.organization_id=r.organization_id AND t.scope='branch' AND t.kind='branch_cash' AND t.account_type='cash' AND t.is_primary AND t.is_active)<>1
  THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_PURCHASE_TREASURY_REQUIRED'); END IF;
 END IF;
 RETURN jsonb_build_object('success',true,'mode','fiscal','ready',true,'business_date',v_day,'item_type',p_item_type,'item_id',p_item_id,
 'unit_id',v_unit,'unit_name',v_unit_name,'eligible_cash_account_id',cash,'eligible_cash_account_name',cash_name);
END; $$;
REVOKE ALL ON FUNCTION public.get_fiscal_purchase_admission_state(uuid,text,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_fiscal_purchase_admission_state(uuid,text,uuid,text) TO authenticated;
COMMIT;
