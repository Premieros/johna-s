-- Disabled first complete same-day split refund. Partial/repeated tender
-- corrections have no proven cumulative drawer contract and are excluded.
BEGIN;
CREATE FUNCTION private.fiscal_split_refund_stage_ready(p_org uuid) RETURNS boolean
 LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$;
-- Private, transaction-bound admission context only between outer and inner
-- canonical functions. No client setting or grant supplies this proof.
CREATE TABLE private.fiscal_split_refund_context(
 tx xid8 NOT NULL, sale_id uuid NOT NULL, actor_id uuid NOT NULL,
 branch_id uuid NOT NULL, shift_id uuid NOT NULL,effective_date date NOT NULL,
 PRIMARY KEY(tx,sale_id)
);
ALTER TABLE private.fiscal_split_refund_context ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_split_refund_context FROM PUBLIC,anon,authenticated,service_role;
CREATE TABLE private.fiscal_split_refund_source(
 sale_id uuid PRIMARY KEY REFERENCES public.sales(id),
 branch_id uuid NOT NULL REFERENCES public.branches(id),shift_id uuid NOT NULL REFERENCES public.shifts(id),
 effective_date date NOT NULL,refund_journal_id uuid NOT NULL REFERENCES public.journal_entries(id),
 tender_snapshot jsonb NOT NULL
);
ALTER TABLE private.fiscal_split_refund_source ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_split_refund_source FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_split_refund_source_immutable BEFORE UPDATE OR DELETE ON private.fiscal_split_refund_source
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE FUNCTION private.fiscal_split_refund_stage_enter(p_sale uuid,p_items jsonb)
 RETURNS date LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_branch uuid; v_org uuid; v_src private.fiscal_split_sale_source%ROWTYPE;
 v_day date; v_sale record; v_actual jsonb;
BEGIN
 SELECT s.branch_id,b.organization_id INTO v_branch,v_org FROM public.sales s
 JOIN public.branches b ON b.id=s.branch_id AND b.is_active WHERE s.id=p_sale;
 IF NOT FOUND OR private.fiscal_stage_ready(v_org) IS NOT TRUE OR private.fiscal_split_refund_stage_ready(v_org) IS NOT TRUE
 THEN PERFORM private.fiscal_refund_stage_enter(p_sale); RETURN NULL; END IF;
 IF auth.uid() IS NULL OR NOT public.user_may_access_branch(v_branch) THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 IF NOT public.is_pos_admin() AND NOT public.can_permission('refunds.approve')
 AND NOT public.can_permission('sales.refund.create') THEN RETURN NULL; END IF;
 PERFORM 1 FROM private.fiscal_period_registry WHERE branch_id=v_branch AND organization_id=v_org FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 PERFORM 1 FROM public.branch_settings WHERE branch_id=v_branch FOR SHARE;
 PERFORM 1 FROM public.business_day_state WHERE branch_id=v_branch FOR SHARE;
 SELECT * INTO v_src FROM private.fiscal_split_sale_source WHERE sale_id=p_sale AND branch_id=v_branch;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SPLIT_REFUND_SOURCE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,v_branch,v_src.effective_date);
 v_day:=private.fiscal_stage_current_fixed_date(v_org,v_branch);
 IF v_day IS NULL OR v_day IS DISTINCT FROM v_src.effective_date THEN RAISE EXCEPTION 'FISCAL_EFFECTIVE_DATE_UNKNOWN'; END IF;
 PERFORM 1 FROM public.shifts WHERE id=v_src.shift_id AND branch_id=v_branch AND status='open' FOR SHARE;
 IF NOT FOUND OR (SELECT count(*) FROM public.shifts WHERE branch_id=v_branch AND status='open')<>1
 THEN RAISE EXCEPTION 'FISCAL_SHIFT_SCOPE_UNKNOWN'; END IF;
 SELECT id,status,payment_method,invoice_number,total,paid_amount,refunded_amount INTO v_sale FROM public.sales
 WHERE id=p_sale AND branch_id=v_branch FOR UPDATE;
 IF NOT FOUND OR v_sale.payment_method IS DISTINCT FROM 'split' OR v_sale.total IS DISTINCT FROM v_sale.paid_amount
 THEN RAISE EXCEPTION 'FISCAL_SPLIT_REFUND_SOURCE_UNKNOWN'; END IF;
 PERFORM 1 FROM public.sale_payments WHERE sale_id=p_sale AND branch_id=v_branch ORDER BY id FOR UPDATE;
 SELECT jsonb_agg(jsonb_build_object('id',id,'payment_method',payment_method,'amount',amount) ORDER BY id) INTO v_actual
 FROM public.sale_payments WHERE sale_id=p_sale AND branch_id=v_branch;
 IF v_actual IS DISTINCT FROM v_src.tender_snapshot OR EXISTS(SELECT 1 FROM public.sale_payments WHERE sale_id=p_sale AND branch_id<>v_branch)
 THEN RAISE EXCEPTION 'FISCAL_SPLIT_REFUND_SOURCE_UNKNOWN'; END IF;
 -- Already completed full refund must reach the canonical replay refusal,
 -- not write a second event. All other pre-existing refund states are excluded.
 IF v_sale.status='returned' THEN
  IF NOT EXISTS(SELECT 1 FROM private.fiscal_split_refund_source WHERE sale_id=p_sale AND branch_id=v_branch AND effective_date=v_day)
  THEN RAISE EXCEPTION 'FISCAL_SPLIT_REFUND_SCOPE_UNSUPPORTED'; END IF;
 ELSE
  IF v_sale.status IS DISTINCT FROM 'completed' OR COALESCE(v_sale.refunded_amount,0)<>0
  OR EXISTS(SELECT 1 FROM public.sale_payments WHERE sale_id=p_sale AND refunded_amount<>0)
  OR EXISTS(SELECT 1 FROM public.sale_items WHERE sale_id=p_sale AND COALESCE(refunded_quantity,0)<>0)
  OR EXISTS(SELECT 1 FROM public.shift_operations WHERE reference_type='refund' AND reference_id=p_sale)
  OR EXISTS(SELECT 1 FROM public.journal_entries WHERE branch_id=v_branch AND reference_type='refund' AND reference_number=v_sale.invoice_number)
  THEN RAISE EXCEPTION 'FISCAL_SPLIT_REFUND_SCOPE_UNSUPPORTED'; END IF;
  IF p_items IS NOT NULL AND jsonb_typeof(p_items)<>'array' THEN RAISE EXCEPTION 'FISCAL_SPLIT_REFUND_SCOPE_UNSUPPORTED'; END IF;
  IF p_items IS NOT NULL AND jsonb_array_length(p_items)>0 THEN
   IF jsonb_array_length(p_items)<>(SELECT count(*) FROM public.sale_items WHERE sale_id=p_sale)
   OR EXISTS(SELECT 1 FROM public.sale_items i WHERE i.sale_id=p_sale AND
    (SELECT count(*) FROM jsonb_array_elements(p_items) j WHERE (j->>'sale_item_id')::uuid=i.id AND (j->>'quantity')::numeric=i.quantity)<>1)
   THEN RAISE EXCEPTION 'FISCAL_SPLIT_REFUND_SCOPE_UNSUPPORTED'; END IF;
  END IF;
 END IF;
 INSERT INTO private.fiscal_split_refund_context(tx,sale_id,actor_id,branch_id,shift_id,effective_date)
 VALUES(pg_current_xact_id(),p_sale,auth.uid(),v_branch,v_src.shift_id,v_day);
 RETURN v_day;
END; $$;
CREATE FUNCTION private.fiscal_split_refund_stage_clear(p_sale uuid,p_day date)
 RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF p_day IS NOT NULL THEN
  DELETE FROM private.fiscal_split_refund_context WHERE tx=pg_current_xact_id() AND sale_id=p_sale AND actor_id=auth.uid() AND effective_date=p_day;
  IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SPLIT_REFUND_CONTEXT_UNKNOWN'; END IF;
 END IF;
END; $$;
CREATE FUNCTION private.fiscal_split_refund_stage_touch(p_sale uuid,p_day date,p_total numeric)
 RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_src private.fiscal_split_sale_source%ROWTYPE; v_org uuid; v_p jsonb; v_drawer jsonb; v_journal uuid; v_sale record;
BEGIN
 IF p_day IS NULL THEN RETURN; END IF;
 SELECT * INTO v_src FROM private.fiscal_split_sale_source WHERE sale_id=p_sale AND effective_date=p_day;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SPLIT_REFUND_SOURCE_UNKNOWN'; END IF;
 SELECT organization_id INTO v_org FROM public.branches WHERE id=v_src.branch_id AND is_active;
 SELECT total,refunded_amount,invoice_number,status INTO v_sale FROM public.sales WHERE id=p_sale AND branch_id=v_src.branch_id;
 IF NOT FOUND OR v_sale.status IS DISTINCT FROM 'returned' OR v_sale.total IS DISTINCT FROM p_total
 OR v_sale.refunded_amount IS DISTINCT FROM p_total OR p_total<=0
 OR EXISTS(SELECT 1 FROM public.sale_items WHERE sale_id=p_sale AND COALESCE(refunded_quantity,0)<>quantity)
 OR EXISTS(SELECT 1 FROM public.sale_payments WHERE sale_id=p_sale AND refunded_amount<>amount)
 THEN RAISE EXCEPTION 'FISCAL_SPLIT_REFUND_SOURCE_UNKNOWN'; END IF;
 SELECT jsonb_object_agg(payment_method,amount) INTO v_p FROM (SELECT payment_method,sum(refunded_amount) amount
 FROM public.sale_payments WHERE sale_id=p_sale AND branch_id=v_src.branch_id GROUP BY payment_method) q;
 SELECT jsonb_object_agg(payment_method,amount) INTO v_drawer FROM (SELECT payment_method,sum(amount) amount
 FROM public.shift_operations WHERE reference_id=p_sale AND reference_type='refund' AND operation_type='refund' AND shift_id=v_src.shift_id GROUP BY payment_method) q;
 IF v_p IS NULL OR v_p IS DISTINCT FROM v_drawer THEN RAISE EXCEPTION 'FISCAL_SPLIT_REFUND_SOURCE_UNKNOWN'; END IF;
 SELECT id INTO STRICT v_journal FROM public.journal_entries WHERE branch_id=v_src.branch_id AND reference_type='refund' AND reference_number=v_sale.invoice_number;
 PERFORM private.fiscal_assert_open_date(v_org,v_src.branch_id,p_day);
 INSERT INTO private.fiscal_split_refund_source(sale_id,branch_id,shift_id,effective_date,refund_journal_id,tender_snapshot)
 VALUES(p_sale,v_src.branch_id,v_src.shift_id,p_day,v_journal,v_src.tender_snapshot);
 UPDATE private.fiscal_period_registry SET evidence_revision=evidence_revision+1
 WHERE branch_id=v_src.branch_id AND organization_id=v_org;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_split_refund_stage_ready(uuid),private.fiscal_split_refund_stage_enter(uuid,jsonb),private.fiscal_split_refund_stage_clear(uuid,date),private.fiscal_split_refund_stage_touch(uuid,date,numeric)
 FROM PUBLIC,anon,authenticated,service_role;
DO $bind$
DECLARE d text; w text;
 early constant text:=$m$IF NOT FOUND OR private.fiscal_refund_stage_ready(v_org) IS NOT TRUE
 OR private.fiscal_stage_ready(v_org) IS NOT TRUE THEN RETURN NULL; END IF;$m$;
 guarded constant text:=$m$IF NOT FOUND THEN RETURN NULL; END IF;
 IF private.fiscal_stage_ready(v_org) IS TRUE AND private.fiscal_split_refund_stage_ready(v_org) IS TRUE
 AND EXISTS(SELECT 1 FROM public.sale_payments WHERE sale_id=p_sale) THEN
  IF auth.uid() IS NULL OR NOT public.user_may_access_branch(v_branch) THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
  IF NOT public.is_pos_admin() AND NOT public.can_permission('refunds.approve')
   AND NOT public.can_permission('sales.refund.create') THEN RETURN NULL; END IF;
  IF NOT EXISTS(SELECT 1 FROM private.fiscal_split_refund_context WHERE tx=pg_current_xact_id()
    AND sale_id=p_sale AND actor_id=auth.uid() AND branch_id=v_branch)
  THEN RAISE EXCEPTION 'FISCAL_SPLIT_REFUND_CONTEXT_UNKNOWN'; END IF;
  RETURN NULL;
 END IF;
 IF private.fiscal_refund_stage_ready(v_org) IS NOT TRUE
 OR private.fiscal_stage_ready(v_org) IS NOT TRUE THEN RETURN NULL; END IF;$m$;
 enter_marker constant text:='PERFORM private.fiscal_refund_stage_enter(p_sale_id);';
 decl constant text:='v_has_split boolean := false;';
 core_marker constant text:='v_result := private._split_refund_core_identity(p_sale_id, p_items, p_reason);';
 success constant text:=$m$RETURN v_result || jsonb_build_object('split_refund', true);$m$;
 zero_marker constant text:=$m$IF v_refund_total <= 0 THEN
      RETURN v_result;
    END IF;$m$;
BEGIN
 d:=pg_get_functiondef('private.fiscal_refund_stage_enter(uuid)'::regprocedure);
 w:=pg_get_functiondef('public.process_refund(uuid,jsonb,text)'::regprocedure);
 IF (length(d)-length(replace(d,early,'')))/length(early)<>1
 OR (length(w)-length(replace(w,enter_marker,'')))/length(enter_marker)<>1
 OR (length(w)-length(replace(w,decl,'')))/length(decl)<>1
 OR (length(w)-length(replace(w,core_marker,'')))/length(core_marker)<>1
 OR (length(w)-length(replace(w,success,'')))/length(success)<>1
 OR (length(w)-length(replace(w,zero_marker,'')))/length(zero_marker)<>1
 THEN RAISE EXCEPTION 'fiscal split refund binding source drift'; END IF;
 d:=replace(d,early,guarded);
 w:=replace(w,decl,decl||chr(10)||'  v_fiscal_split_refund_day date;');
 w:=replace(w,enter_marker,'v_fiscal_split_refund_day:=private.fiscal_split_refund_stage_enter(p_sale_id,p_items);');
 w:=replace(w,core_marker,core_marker||chr(10)||'    PERFORM private.fiscal_split_refund_stage_clear(p_sale_id,v_fiscal_split_refund_day);');
 w:=replace(w,zero_marker,$m$IF v_refund_total <= 0 THEN
      IF v_fiscal_split_refund_day IS NOT NULL THEN RAISE EXCEPTION 'FISCAL_SPLIT_REFUND_SOURCE_UNKNOWN'; END IF;
      RETURN v_result;
    END IF;$m$);
 w:=replace(w,success,'PERFORM private.fiscal_split_refund_stage_touch(p_sale_id,v_fiscal_split_refund_day,v_refund_total);'||chr(10)||'    '||success);
 EXECUTE d; EXECUTE w;
END $bind$;
COMMIT;
