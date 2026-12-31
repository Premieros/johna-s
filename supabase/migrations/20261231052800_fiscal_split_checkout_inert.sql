-- Disabled ordinary direct split-tender checkout; source is the exact persisted
-- tender rows after canonical checkout finalizes, never the intermediate cash core.
BEGIN;
CREATE FUNCTION private.fiscal_split_sale_stage_ready(p_org uuid) RETURNS boolean
 LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$;
CREATE TABLE private.fiscal_split_sale_source(
 sale_id uuid PRIMARY KEY REFERENCES public.sales(id),
 branch_id uuid NOT NULL REFERENCES public.branches(id),
 shift_id uuid NOT NULL REFERENCES public.shifts(id),
 effective_date date NOT NULL,
 tender_snapshot jsonb NOT NULL
);
ALTER TABLE private.fiscal_split_sale_source ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_split_sale_source FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_split_sale_source_immutable BEFORE UPDATE OR DELETE ON private.fiscal_split_sale_source
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE FUNCTION private.fiscal_split_sale_stage_enter(p_branch uuid,p_shift uuid,p_order uuid,p_status text)
 RETURNS date LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid; v_day date;
BEGIN
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 IF private.fiscal_split_sale_stage_ready(v_org) IS NOT TRUE OR private.fiscal_stage_ready(v_org) IS NOT TRUE THEN RETURN NULL; END IF;
 -- Admission uses the exact existing direct checkout branch/shift/date fence.
 -- The literal cash selector only selects that existing admission contract;
 -- split tender evidence is recorded separately after canonical settlement.
 v_day:=private.fiscal_sale_stage_enter(p_branch,p_shift,'cash',p_order,p_status);
 IF v_day IS NULL THEN RAISE EXCEPTION 'FISCAL_EFFECTIVE_DATE_UNKNOWN'; END IF;
 RETURN v_day;
END; $$;
CREATE FUNCTION private.fiscal_split_sale_stage_touch(p_branch uuid,p_shift uuid,p_day date,p_sale uuid)
 RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid; v_payment jsonb; v_drawer jsonb; v_snapshot jsonb; v_total numeric; v_paid numeric;
BEGIN
 IF p_day IS NULL THEN RETURN; END IF;
 SELECT paid_amount INTO v_paid FROM public.sales WHERE id=p_sale AND branch_id=p_branch
 AND payment_method='split' AND status='completed' AND total=paid_amount;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SPLIT_SOURCE_UNRESOLVED'; END IF;
 SELECT jsonb_agg(jsonb_build_object('id',id,'payment_method',payment_method,'amount',amount) ORDER BY id),
 sum(amount) INTO v_snapshot,v_total FROM public.sale_payments WHERE sale_id=p_sale AND branch_id=p_branch;
 SELECT jsonb_object_agg(payment_method,amount) INTO v_payment FROM (
  SELECT payment_method,sum(amount) amount FROM public.sale_payments WHERE sale_id=p_sale AND branch_id=p_branch GROUP BY payment_method
 ) q;
 SELECT jsonb_object_agg(payment_method,amount) INTO v_drawer FROM (
  SELECT payment_method,sum(amount) amount FROM public.shift_operations WHERE reference_type='sale' AND reference_id=p_sale
  AND shift_id=p_shift AND operation_type='sale' GROUP BY payment_method
 ) q;
 IF v_snapshot IS NULL OR jsonb_array_length(v_snapshot)<2 OR v_total IS DISTINCT FROM v_paid OR v_payment IS DISTINCT FROM v_drawer
 OR EXISTS(SELECT 1 FROM public.sale_payments WHERE sale_id=p_sale AND branch_id<>p_branch)
 THEN RAISE EXCEPTION 'FISCAL_SPLIT_SOURCE_UNRESOLVED'; END IF;
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 PERFORM private.fiscal_assert_open_date(v_org,p_branch,p_day);
 INSERT INTO private.fiscal_split_sale_source(sale_id,branch_id,shift_id,effective_date,tender_snapshot)
 VALUES(p_sale,p_branch,p_shift,p_day,v_snapshot);
 UPDATE private.fiscal_period_registry SET evidence_revision=evidence_revision+1 WHERE branch_id=p_branch AND organization_id=v_org;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_split_sale_stage_ready(uuid),private.fiscal_split_sale_stage_enter(uuid,uuid,uuid,text),private.fiscal_split_sale_stage_touch(uuid,uuid,date,uuid)
 FROM PUBLIC,anon,authenticated,service_role;
DO $split_binding$
DECLARE d text; w text;
 decl constant text:='v_core jsonb;';
 auth_marker constant text:=$m$IF NOT public.user_may_access_branch(p_branch_id) THEN
      RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH');
    END IF;$m$;
 success constant text:=$m$RETURN v_core || jsonb_build_object(
      'split', true,$m$;
 wrapper_lock constant text:=$m$PERFORM pg_advisory_xact_lock(
    hashtextextended('pos-sale:'||p_branch_id::text||':'||v_key,0)
  );$m$;
BEGIN
 d:=pg_get_functiondef('public.process_sale_split(text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,jsonb,text,jsonb,uuid,text,uuid,uuid,integer)'::regprocedure);
 w:=pg_get_functiondef('public.process_sale_split_idempotent(text,text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,jsonb,text,jsonb,uuid,text,uuid,uuid,integer)'::regprocedure);
 IF (length(d)-length(replace(d,decl,'')))/length(decl)<>1
 OR (length(d)-length(replace(d,auth_marker,'')))/length(auth_marker)<>1
 OR (length(d)-length(replace(d,success,'')))/length(success)<>1
 OR (length(w)-length(replace(w,wrapper_lock,'')))/length(wrapper_lock)<>1
 THEN RAISE EXCEPTION 'fiscal split binding source drift'; END IF;
 d:=replace(d,decl,decl||chr(10)||'  v_fiscal_split_day date;');
 d:=replace(d,auth_marker,auth_marker||chr(10)||'    BEGIN v_fiscal_split_day:=private.fiscal_split_sale_stage_enter(p_branch_id,p_shift_id,p_order_id,p_status); EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object(''success'',false,''error'',''FISCAL_SPLIT_ADMISSION_FAILED'',''detail'',SQLERRM); END;');
 d:=replace(d,success,'PERFORM private.fiscal_split_sale_stage_touch(p_branch_id,p_shift_id,v_fiscal_split_day,v_sale_id);'||chr(10)||'    '||success);
 w:=replace(w,wrapper_lock,'BEGIN PERFORM private.fiscal_split_sale_stage_enter(p_branch_id,p_shift_id,p_order_id,p_status); EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object(''success'',false,''error'',''FISCAL_SPLIT_ADMISSION_FAILED'',''detail'',SQLERRM); END;'||chr(10)||'  '||wrapper_lock);
 EXECUTE d; EXECUTE w;
END $split_binding$;
COMMIT;
