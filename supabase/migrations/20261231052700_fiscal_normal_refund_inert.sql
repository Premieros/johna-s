-- Disabled stage: ordinary direct cash refund on the original verified work date.
-- No backfill, activation, public mutation endpoint, financial history rewrite, or grants.
BEGIN;
CREATE FUNCTION private.fiscal_refund_stage_ready(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$;
CREATE FUNCTION private.fiscal_refund_stage_enter(p_sale uuid)
RETURNS date LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_branch uuid; v_org uuid; v_src private.fiscal_sale_source%ROWTYPE; v_day date;
BEGIN
 SELECT s.branch_id,b.organization_id INTO v_branch,v_org FROM public.sales s
 JOIN public.branches b ON b.id=s.branch_id AND b.is_active WHERE s.id=p_sale;
 IF NOT FOUND OR private.fiscal_refund_stage_ready(v_org) IS NOT TRUE
 OR private.fiscal_stage_ready(v_org) IS NOT TRUE THEN RETURN NULL; END IF;
 -- Canonical core still owns its independent permission and approval checks.
 IF auth.uid() IS NULL OR NOT public.user_may_access_branch(v_branch) THEN
  RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 IF NOT public.is_pos_admin() AND NOT public.can_permission('refunds.approve')
 AND NOT public.can_permission('sales.refund.create') THEN RETURN NULL; END IF;
 -- Split outer path invokes this before its own sale lock. It remains outside scope.
 IF EXISTS(SELECT 1 FROM public.sale_payments WHERE sale_id=p_sale) THEN
  RAISE EXCEPTION 'FISCAL_REFUND_SCOPE_UNSUPPORTED'; END IF;
 PERFORM 1 FROM private.fiscal_period_registry WHERE branch_id=v_branch AND organization_id=v_org FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 PERFORM 1 FROM public.branch_settings WHERE branch_id=v_branch FOR SHARE;
 PERFORM 1 FROM public.business_day_state WHERE branch_id=v_branch FOR SHARE;
 SELECT * INTO v_src FROM private.fiscal_sale_source WHERE sale_id=p_sale AND branch_id=v_branch;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_REFUND_SOURCE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,v_branch,v_src.effective_date);
 v_day:=private.fiscal_stage_current_fixed_date(v_org,v_branch);
 IF v_day IS NULL OR v_day IS DISTINCT FROM v_src.effective_date THEN
  RAISE EXCEPTION 'FISCAL_EFFECTIVE_DATE_UNKNOWN'; END IF;
 PERFORM 1 FROM public.shifts WHERE id=v_src.shift_id AND branch_id=v_branch AND status='open' FOR SHARE;
 IF NOT FOUND OR (SELECT count(*) FROM public.shifts WHERE branch_id=v_branch AND status='open')<>1
 THEN RAISE EXCEPTION 'FISCAL_SHIFT_SCOPE_UNKNOWN'; END IF;
 -- The existing core's initial sale read follows the registry + shift lock.
 PERFORM 1 FROM public.sales WHERE id=p_sale AND branch_id=v_branch AND payment_method='cash' FOR UPDATE;
 IF NOT FOUND OR EXISTS(SELECT 1 FROM public.sale_payments WHERE sale_id=p_sale)
 THEN RAISE EXCEPTION 'FISCAL_REFUND_SCOPE_UNSUPPORTED'; END IF;
 RETURN v_day;
END; $$;
CREATE FUNCTION private.fiscal_refund_stage_touch(p_sale uuid,p_day date,p_total numeric)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_branch uuid; v_org uuid;
BEGIN
 IF p_day IS NULL OR p_total<=0 THEN RETURN; END IF;
 SELECT s.branch_id,b.organization_id INTO v_branch,v_org FROM private.fiscal_sale_source s
 JOIN public.branches b ON b.id=s.branch_id AND b.is_active
 WHERE s.sale_id=p_sale AND s.effective_date=p_day;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_REFUND_SOURCE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,v_branch,p_day);
 UPDATE private.fiscal_period_registry SET evidence_revision=evidence_revision+1
 WHERE branch_id=v_branch AND organization_id=v_org;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_refund_stage_ready(uuid),private.fiscal_refund_stage_enter(uuid),private.fiscal_refund_stage_touch(uuid,date,numeric)
FROM PUBLIC,anon,authenticated,service_role;
DO $stage$
DECLARE d text; w text;
 decl constant text:='v_refund_total numeric(14,2) := 0;';
 first_check constant text:=$m$IF p_sale_id IS NULL THEN
      RETURN jsonb_build_object('success', false, 'error', 'INVALID_SALE');
    END IF;$m$;
 success constant text:=$m$RETURN jsonb_build_object('success', true, 'sale_id', p_sale_id,$m$;
 split_marker constant text:=$m$IF NOT v_has_split THEN
      RETURN public._process_refund_single_core(p_sale_id, p_items, p_reason);
    END IF;$m$;
BEGIN
 d:=pg_get_functiondef('public._process_refund_single_core(uuid,jsonb,text)'::regprocedure);
 w:=pg_get_functiondef('public.process_refund(uuid,jsonb,text)'::regprocedure);
 IF (length(d)-length(replace(d,decl,'')))/length(decl)<>1
 OR (length(d)-length(replace(d,first_check,'')))/length(first_check)<>1
 OR (length(d)-length(replace(d,success,'')))/length(success)<>1
 OR (length(w)-length(replace(w,split_marker,'')))/length(split_marker)<>1
 THEN RAISE EXCEPTION 'fiscal refund binding source drift'; END IF;
 d:=replace(d,decl,decl||chr(10)||'  v_fiscal_refund_day date;');
 d:=replace(d,first_check,first_check||chr(10)||'    v_fiscal_refund_day:=private.fiscal_refund_stage_enter(p_sale_id);');
 d:=replace(d,success,'PERFORM private.fiscal_refund_stage_touch(p_sale_id,v_fiscal_refund_day,v_refund_total);'||chr(10)||'    '||success);
 w:=replace(w,split_marker,split_marker||chr(10)||'    PERFORM private.fiscal_refund_stage_enter(p_sale_id);');
 EXECUTE d; EXECUTE w;
END;$stage$;
COMMIT;
