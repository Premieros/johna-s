-- Disabled ordinary manual shift opening. No historical shift date inference,
-- no period/shift closure, no scheduler binding and no activation.
BEGIN;
CREATE FUNCTION private.fiscal_shift_open_stage_ready(p_org uuid) RETURNS boolean
 LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$;
CREATE TABLE private.fiscal_shift_open_source(
 shift_id uuid PRIMARY KEY REFERENCES public.shifts(id),branch_id uuid NOT NULL REFERENCES public.branches(id),
 effective_date date NOT NULL,opened_at timestamptz NOT NULL,opened_by uuid NOT NULL,
 opening_operation_id uuid NOT NULL REFERENCES public.shift_operations(id),
 opening_amount numeric NOT NULL CHECK(opening_amount=0)
);
ALTER TABLE private.fiscal_shift_open_source ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_shift_open_source FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_shift_open_source_immutable BEFORE UPDATE OR DELETE ON private.fiscal_shift_open_source
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE FUNCTION private.fiscal_shift_open_stage_enter(p_branch uuid)
 RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid; v_day date;
BEGIN
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 IF NOT FOUND OR private.fiscal_shift_open_stage_ready(v_org) IS NOT TRUE OR private.fiscal_stage_ready(v_org) IS NOT TRUE THEN RETURN NULL; END IF;
 IF auth.uid() IS NULL OR NOT public.user_may_access_branch(p_branch) OR NOT public.can_permission('shifts.open')
 THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 PERFORM 1 FROM private.fiscal_period_registry WHERE branch_id=p_branch AND organization_id=v_org FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 PERFORM 1 FROM public.branch_settings WHERE branch_id=p_branch FOR SHARE;
 PERFORM 1 FROM public.business_day_state WHERE branch_id=p_branch FOR SHARE;
 v_day:=private.fiscal_stage_current_fixed_date(v_org,p_branch);
 -- Existing already-open response is a read/no-op. A new insertion must
 -- resolve this date and pass the period guard after the native branch lock.
 RETURN jsonb_build_object('organization_id',v_org,'branch_id',p_branch,'effective_date',v_day);
END; $$;
CREATE FUNCTION private.fiscal_shift_open_stage_validate(p_branch uuid,p_scope jsonb)
 RETURNS date LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid; v_day date;
BEGIN
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 IF p_scope IS NULL THEN
  IF private.fiscal_stage_ready(v_org) IS TRUE AND private.fiscal_shift_open_stage_ready(v_org) IS TRUE
  THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
  RETURN NULL;
 END IF;
 IF (p_scope->>'branch_id')::uuid IS DISTINCT FROM p_branch OR (p_scope->>'organization_id')::uuid IS DISTINCT FROM v_org
 THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 v_day:=(p_scope->>'effective_date')::date;
 IF v_day IS NULL OR private.fiscal_stage_current_fixed_date(v_org,p_branch) IS DISTINCT FROM v_day
 THEN RAISE EXCEPTION 'FISCAL_EFFECTIVE_DATE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,p_branch,v_day);
 RETURN v_day;
END; $$;
CREATE FUNCTION private.fiscal_shift_open_stage_touch(p_branch uuid,p_shift uuid,p_day date)
 RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid; v_opened timestamptz; v_actor uuid; v_operation uuid; v_started timestamptz; v_cutoff timestamptz;
BEGIN
 IF p_day IS NULL THEN RETURN; END IF;
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 SELECT started_at INTO v_started FROM public.business_day_state WHERE branch_id=p_branch AND business_date=p_day;
 v_cutoff:=private.business_day_fixed_cutoff(p_branch,p_day);
 SELECT opened_at,cashier_id INTO v_opened,v_actor FROM public.shifts
 WHERE id=p_shift AND branch_id=p_branch AND status='open' AND opening_amount=0;
 IF NOT FOUND OR v_opened IS NULL OR v_actor IS DISTINCT FROM auth.uid() OR v_started IS NULL OR v_cutoff IS NULL
 OR v_opened<v_started OR v_opened>=v_cutoff OR private.fiscal_stage_current_fixed_date(v_org,p_branch) IS DISTINCT FROM p_day
 THEN RAISE EXCEPTION 'FISCAL_SHIFT_OPEN_SOURCE_UNKNOWN'; END IF;
 SELECT id INTO STRICT v_operation FROM public.shift_operations WHERE shift_id=p_shift
 AND operation_type='opening' AND reference_type='shift_opening' AND amount=0 AND payment_method='cash' AND created_by=v_actor;
 IF (SELECT count(*) FROM public.shifts WHERE branch_id=p_branch AND status='open')<>1
 OR (SELECT count(*) FROM public.shift_operations WHERE shift_id=p_shift)<>1
 THEN RAISE EXCEPTION 'FISCAL_SHIFT_OPEN_SOURCE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,p_branch,p_day);
 INSERT INTO private.fiscal_shift_open_source(shift_id,branch_id,effective_date,opened_at,opened_by,opening_operation_id,opening_amount)
 VALUES(p_shift,p_branch,p_day,v_opened,v_actor,v_operation,0);
 UPDATE private.fiscal_period_registry SET evidence_revision=evidence_revision+1 WHERE branch_id=p_branch AND organization_id=v_org;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_shift_open_stage_ready(uuid),private.fiscal_shift_open_stage_enter(uuid),
 private.fiscal_shift_open_stage_validate(uuid,jsonb),private.fiscal_shift_open_stage_touch(uuid,uuid,date)
 FROM PUBLIC,anon,authenticated,service_role;
DO $bind$
DECLARE d text;
 decl constant text:='v_shift_id uuid;';
 lock_marker constant text:='PERFORM pg_advisory_xact_lock(hashtext(p_branch_id::text)::bigint);';
 insert_marker constant text:='INSERT INTO public.shifts (branch_id, cashier_id, opening_amount, notes)';
 success constant text:=$m$RETURN jsonb_build_object(
    'success', true,
    'shift_id', v_shift_id,$m$;
BEGIN
 d:=pg_get_functiondef('public.open_shift(uuid,numeric,text)'::regprocedure);
 IF (length(d)-length(replace(d,decl,'')))/length(decl)<>1
 OR (length(d)-length(replace(d,lock_marker,'')))/length(lock_marker)<>1
 OR (length(d)-length(replace(d,insert_marker,'')))/length(insert_marker)<>1
 OR (length(d)-length(replace(d,success,'')))/length(success)<>1
 THEN RAISE EXCEPTION 'fiscal shift opening binding source drift'; END IF;
 d:=replace(d,decl,decl||chr(10)||'  v_fiscal_open_scope jsonb;'||chr(10)||'  v_fiscal_open_day date;');
 d:=replace(d,lock_marker,'v_fiscal_open_scope:=private.fiscal_shift_open_stage_enter(p_branch_id);'||chr(10)||'  '||lock_marker);
 d:=replace(d,insert_marker,'v_fiscal_open_day:=private.fiscal_shift_open_stage_validate(p_branch_id,v_fiscal_open_scope);'||chr(10)||'  '||insert_marker);
 d:=replace(d,success,'PERFORM private.fiscal_shift_open_stage_touch(p_branch_id,v_shift_id,v_fiscal_open_day);'||chr(10)||'  '||success);
 EXECUTE d;
END $bind$;
COMMIT;
