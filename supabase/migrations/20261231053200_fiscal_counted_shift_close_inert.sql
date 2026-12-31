-- Disabled ordinary counted manual closure for a shift whose actual staged
-- opening source belongs to the same verified work date. No old date inference.
BEGIN;
CREATE FUNCTION private.fiscal_shift_close_stage_ready(p_org uuid) RETURNS boolean
 LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$;
CREATE TABLE private.fiscal_shift_close_source(
 shift_id uuid PRIMARY KEY REFERENCES public.shifts(id),branch_id uuid NOT NULL REFERENCES public.branches(id),
 effective_date date NOT NULL,opened_at timestamptz NOT NULL,closed_at timestamptz NOT NULL,
 opening_operation_id uuid NOT NULL REFERENCES public.shift_operations(id),closed_by uuid NOT NULL,
 expected_amount numeric NOT NULL,actual_amount numeric NOT NULL,difference numeric NOT NULL
);
ALTER TABLE private.fiscal_shift_close_source ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_shift_close_source FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_shift_close_source_immutable BEFORE UPDATE OR DELETE ON private.fiscal_shift_close_source
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE FUNCTION private.fiscal_shift_close_stage_enter(p_shift uuid)
 RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_branch uuid; v_org uuid; v_day date;
BEGIN
 SELECT s.branch_id,b.organization_id INTO v_branch,v_org FROM public.shifts s
 JOIN public.branches b ON b.id=s.branch_id AND b.is_active WHERE s.id=p_shift;
 IF NOT FOUND OR private.fiscal_stage_ready(v_org) IS NOT TRUE OR private.fiscal_shift_close_stage_ready(v_org) IS NOT TRUE THEN RETURN NULL; END IF;
 -- Canonical locked read still enforces original actor/branch/permission.
 IF auth.uid() IS NULL OR NOT (public.is_pos_admin() OR public.user_may_access_branch(v_branch)) THEN RETURN NULL; END IF;
 PERFORM 1 FROM private.fiscal_period_registry WHERE branch_id=v_branch AND organization_id=v_org FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 PERFORM 1 FROM public.branch_settings WHERE branch_id=v_branch FOR SHARE;
 PERFORM 1 FROM public.business_day_state WHERE branch_id=v_branch FOR SHARE;
 v_day:=private.fiscal_stage_current_fixed_date(v_org,v_branch);
 RETURN jsonb_build_object('organization_id',v_org,'branch_id',v_branch,'effective_date',v_day);
END; $$;
CREATE FUNCTION private.fiscal_shift_close_stage_validate(p_shift uuid,p_branch uuid,p_scope jsonb,p_actual numeric)
 RETURNS date LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid; v_day date; v_src private.fiscal_shift_open_source%ROWTYPE;
BEGIN
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 IF p_scope IS NULL THEN
  IF private.fiscal_stage_ready(v_org) IS TRUE AND private.fiscal_shift_close_stage_ready(v_org) IS TRUE
  THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
  RETURN NULL;
 END IF;
 IF (p_scope->>'branch_id')::uuid IS DISTINCT FROM p_branch OR (p_scope->>'organization_id')::uuid IS DISTINCT FROM v_org
 THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 SELECT * INTO v_src FROM private.fiscal_shift_open_source WHERE shift_id=p_shift AND branch_id=p_branch;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SHIFT_OPEN_SOURCE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,p_branch,v_src.effective_date);
 v_day:=(p_scope->>'effective_date')::date;
 IF v_day IS NULL OR v_day IS DISTINCT FROM v_src.effective_date OR private.fiscal_stage_current_fixed_date(v_org,p_branch) IS DISTINCT FROM v_day
 THEN RAISE EXCEPTION 'FISCAL_EFFECTIVE_DATE_UNKNOWN'; END IF;
 IF p_actual IS NULL OR p_actual::text IN ('NaN','Infinity','-Infinity')
 THEN RAISE EXCEPTION 'FISCAL_SHIFT_COUNT_REQUIRED'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.shifts WHERE id=p_shift AND branch_id=p_branch AND status='open'
  AND opened_at=v_src.opened_at AND cashier_id=v_src.opened_by AND opening_amount=v_src.opening_amount)
 OR (SELECT count(*) FROM public.shifts WHERE branch_id=p_branch AND status='open')<>1
 OR NOT EXISTS(SELECT 1 FROM public.shift_operations WHERE id=v_src.opening_operation_id AND shift_id=p_shift
 AND operation_type='opening' AND reference_type='shift_opening' AND payment_method='cash' AND amount=v_src.opening_amount AND created_by=v_src.opened_by)
 THEN RAISE EXCEPTION 'FISCAL_SHIFT_OPEN_SOURCE_UNKNOWN'; END IF;
 RETURN v_day;
END; $$;
CREATE FUNCTION private.fiscal_shift_close_stage_touch(p_shift uuid,p_branch uuid,p_day date,p_expected numeric,p_actual numeric)
 RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid; v_src private.fiscal_shift_open_source%ROWTYPE; v_shift public.shifts%ROWTYPE; v_cutoff timestamptz; v_started timestamptz;
BEGIN
 IF p_day IS NULL THEN RETURN; END IF;
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 SELECT started_at INTO v_started FROM public.business_day_state WHERE branch_id=p_branch AND business_date=p_day;
 v_cutoff:=private.business_day_fixed_cutoff(p_branch,p_day);
 SELECT * INTO v_src FROM private.fiscal_shift_open_source WHERE shift_id=p_shift AND branch_id=p_branch AND effective_date=p_day;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SHIFT_OPEN_SOURCE_UNKNOWN'; END IF;
 SELECT * INTO v_shift FROM public.shifts WHERE id=p_shift AND branch_id=p_branch AND status='closed';
 IF NOT FOUND OR v_shift.opened_at IS DISTINCT FROM v_src.opened_at OR v_shift.cashier_id IS DISTINCT FROM v_src.opened_by
 OR v_shift.opening_amount IS DISTINCT FROM v_src.opening_amount OR v_shift.closed_at IS NULL
 OR v_started IS NULL OR v_cutoff IS NULL OR v_shift.opened_at<v_started OR v_shift.closed_at<v_shift.opened_at OR v_shift.closed_at>=v_cutoff
 OR v_shift.expected_amount IS DISTINCT FROM p_expected OR v_shift.actual_amount IS DISTINCT FROM round(p_actual,2)
 OR v_shift.difference IS DISTINCT FROM round(v_shift.actual_amount-v_shift.expected_amount,2)
 OR private.fiscal_stage_current_fixed_date(v_org,p_branch) IS DISTINCT FROM p_day
 THEN RAISE EXCEPTION 'FISCAL_SHIFT_CLOSE_SOURCE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,p_branch,p_day);
 INSERT INTO private.fiscal_shift_close_source(shift_id,branch_id,effective_date,opened_at,closed_at,opening_operation_id,closed_by,expected_amount,actual_amount,difference)
 VALUES(p_shift,p_branch,p_day,v_shift.opened_at,v_shift.closed_at,v_src.opening_operation_id,auth.uid(),v_shift.expected_amount,v_shift.actual_amount,v_shift.difference);
 UPDATE private.fiscal_period_registry SET evidence_revision=evidence_revision+1 WHERE branch_id=p_branch AND organization_id=v_org;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_shift_close_stage_ready(uuid),private.fiscal_shift_close_stage_enter(uuid),
 private.fiscal_shift_close_stage_validate(uuid,uuid,jsonb,numeric),private.fiscal_shift_close_stage_touch(uuid,uuid,date,numeric,numeric)
 FROM PUBLIC,anon,authenticated,service_role;
DO $bind$
DECLARE d text;
 decl constant text:='DECLARE'||chr(10);
 lock_marker constant text:=$m$SELECT * INTO v_shift FROM public.shifts s
  WHERE s.id=p_shift_id AND (public.is_pos_admin() OR public.user_may_access_branch(s.branch_id)) FOR UPDATE;$m$;
 check_marker constant text:='SELECT count(*)::int,count(DISTINCT o.table_id) FILTER(WHERE o.table_id IS NOT NULL)::int';
 success constant text:=$m$RETURN jsonb_build_object('success',true,'shift_id',p_shift_id,'expected',v_expected,$m$;
BEGIN
 d:=pg_get_functiondef('public.close_shift(uuid,numeric,text)'::regprocedure);
 IF (length(d)-length(replace(d,decl,'')))/length(decl)<>1
 OR (length(d)-length(replace(d,lock_marker,'')))/length(lock_marker)<>1
 OR (length(d)-length(replace(d,check_marker,'')))/length(check_marker)<>1
 OR (length(d)-length(replace(d,success,'')))/length(success)<>1
 THEN RAISE EXCEPTION 'fiscal shift closure binding source drift'; END IF;
 d:=replace(d,decl,decl||'  v_fiscal_close_scope jsonb; v_fiscal_close_day date;'||chr(10));
 d:=replace(d,lock_marker,'v_fiscal_close_scope:=private.fiscal_shift_close_stage_enter(p_shift_id);'||chr(10)||'  '||lock_marker);
 d:=replace(d,check_marker,'v_fiscal_close_day:=private.fiscal_shift_close_stage_validate(p_shift_id,v_shift.branch_id,v_fiscal_close_scope,p_actual_amount);'||chr(10)||'  '||check_marker);
 d:=replace(d,success,'PERFORM private.fiscal_shift_close_stage_touch(p_shift_id,v_shift.branch_id,v_fiscal_close_day,v_expected,p_actual_amount);'||chr(10)||'  '||success);
 EXECUTE d;
END $bind$;
COMMIT;
