-- Disabled operational rollover only. A preserved open shift has no counted
-- boundary amount; its packet is explicitly NOT eligible owner seal evidence.
BEGIN;
CREATE FUNCTION private.fiscal_rollover_ready(p_org uuid) RETURNS boolean
 LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$;
CREATE TABLE private.fiscal_rollover_source(
 daily_close_id uuid PRIMARY KEY REFERENCES public.daily_closes(id),
 branch_id uuid NOT NULL REFERENCES public.branches(id),effective_date date NOT NULL,next_date date NOT NULL,
 shift_id uuid NOT NULL REFERENCES public.shifts(id),opening_operation_id uuid NOT NULL REFERENCES public.shift_operations(id),
 cutoff_at timestamptz NOT NULL,closed_at timestamptz NOT NULL,snapshot_digest text NOT NULL,shift_digest text NOT NULL,
 count_verified boolean NOT NULL DEFAULT false CHECK(count_verified=false),
 UNIQUE(branch_id,effective_date),CHECK(next_date=effective_date+1)
);
ALTER TABLE private.fiscal_rollover_source ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_rollover_source FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_rollover_source_immutable BEFORE UPDATE OR DELETE ON private.fiscal_rollover_source
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE FUNCTION private.fiscal_rollover_enter(p_branch uuid)
 RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid; v_registry private.fiscal_period_registry%ROWTYPE; v_state public.business_day_state%ROWTYPE;
 v_shift public.shifts%ROWTYPE; v_open private.fiscal_shift_open_source%ROWTYPE; v_mode text; v_start_time time;
 v_cutoff timestamptz; v_previous timestamptz; v_start timestamptz; v_last date; v_sales jsonb;
BEGIN
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 IF NOT FOUND OR private.fiscal_stage_ready(v_org) IS NOT TRUE OR private.fiscal_rollover_ready(v_org) IS NOT TRUE THEN RETURN NULL; END IF;
 IF auth.uid() IS NULL OR NOT (public.is_pos_admin() OR public.user_may_access_branch(p_branch)) THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 SELECT * INTO v_registry FROM private.fiscal_period_registry WHERE branch_id=p_branch AND organization_id=v_org FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('business_day_state:'||p_branch::text,0));
 SELECT business_day_mode,business_day_start INTO v_mode,v_start_time FROM public.branch_settings WHERE branch_id=p_branch FOR SHARE;
 IF NOT FOUND OR v_mode IS DISTINCT FROM 'fixed_time' OR v_start_time IS NULL THEN RAISE EXCEPTION 'FISCAL_DATE_UNRESOLVED'; END IF;
 SELECT * INTO v_state FROM public.business_day_state WHERE branch_id=p_branch FOR UPDATE;
 IF NOT FOUND OR v_state.business_date IS NULL OR v_state.started_at IS NULL THEN RAISE EXCEPTION 'FISCAL_DAY_STATE_REQUIRED'; END IF;
 SELECT * INTO v_shift FROM public.shifts WHERE branch_id=p_branch AND status='open' ORDER BY opened_at DESC,id DESC LIMIT 1 FOR SHARE;
 IF NOT FOUND THEN RETURN jsonb_build_object('kind','no_shift'); END IF;
 IF (SELECT count(*) FROM public.shifts WHERE branch_id=p_branch AND status='open')<>1 THEN RAISE EXCEPTION 'FISCAL_ROLLOVER_SCOPE_UNSUPPORTED'; END IF;
 v_cutoff:=private.business_day_fixed_cutoff(p_branch,v_state.business_date);
 IF v_cutoff IS NULL THEN RAISE EXCEPTION 'FISCAL_DATE_UNRESOLVED'; END IF;
 -- Preserve original early no-op without allowing _ensure to update state.
 IF now()<v_cutoff THEN RETURN jsonb_build_object('kind','early','business_date',v_state.business_date,'cutoff_at',v_cutoff); END IF;
 PERFORM private.fiscal_assert_open_date(v_org,p_branch,v_state.business_date);
 v_previous:=private.business_day_fixed_cutoff(p_branch,v_state.business_date-1);
 v_start:=(v_state.business_date::timestamp+v_start_time) AT TIME ZONE 'Africa/Cairo';
 IF v_previous IS NULL OR v_state.started_at<v_previous OR v_state.started_at>v_cutoff
 OR private.max_reachable_business_state_date(p_branch,now()) IS DISTINCT FROM v_state.business_date+1
 THEN RAISE EXCEPTION 'FISCAL_DATE_UNRESOLVED'; END IF;
 IF EXISTS(SELECT 1 FROM public.daily_closes WHERE branch_id=p_branch AND business_date IN(v_state.business_date,v_state.business_date+1))
 THEN RAISE EXCEPTION 'FISCAL_DAY_GAP_REVIEW'; END IF;
 SELECT max(business_date) INTO v_last FROM public.daily_closes WHERE branch_id=p_branch AND status='closed';
 IF (v_last IS NULL AND v_registry.first_period_start IS DISTINCT FROM v_state.business_date) OR
 (v_last IS NOT NULL AND v_last+1<>v_state.business_date) THEN RAISE EXCEPTION 'FISCAL_DAY_GAP_REVIEW'; END IF;
 IF v_last IS NOT NULL THEN
  IF NOT EXISTS(SELECT 1 FROM public.daily_closes WHERE branch_id=p_branch AND business_date=v_last AND status='closed'
    AND closed_at>=v_previous AND (report_snapshot->>'window_end')::timestamptz=v_previous)
  THEN RAISE EXCEPTION 'FISCAL_HISTORICAL_CUTOFF_REVIEW'; END IF;
  IF v_previous<=v_start THEN v_start:=v_previous+interval '1 microsecond'; END IF;
 END IF;
 SELECT * INTO v_open FROM private.fiscal_shift_open_source WHERE shift_id=v_shift.id AND branch_id=p_branch AND effective_date=v_state.business_date;
 IF NOT FOUND OR v_shift.opened_at IS DISTINCT FROM v_open.opened_at OR v_shift.cashier_id IS DISTINCT FROM v_open.opened_by
 OR v_shift.opening_amount IS DISTINCT FROM v_open.opening_amount OR v_shift.opened_at<v_start OR v_shift.opened_at>=v_cutoff
 OR NOT EXISTS(SELECT 1 FROM public.shift_operations WHERE id=v_open.opening_operation_id AND shift_id=v_shift.id AND operation_type='opening' AND amount=v_open.opening_amount)
 OR EXISTS(SELECT 1 FROM private.fiscal_shift_close_source WHERE shift_id=v_shift.id)
 THEN RAISE EXCEPTION 'FISCAL_ROLLOVER_SHIFT_SOURCE_UNKNOWN'; END IF;
 -- Narrow slice: exactly one actual report-intersecting shift, held open.
 IF EXISTS(SELECT 1 FROM public.shifts s WHERE s.branch_id=p_branch AND s.id<>v_shift.id AND s.opened_at<=v_cutoff AND COALESCE(s.closed_at,now())>=v_start)
 THEN RAISE EXCEPTION 'FISCAL_ROLLOVER_SCOPE_UNSUPPORTED'; END IF;
 IF EXISTS(SELECT 1 FROM public.sales s WHERE s.branch_id=p_branch AND s.created_at>=v_start AND s.created_at<=v_cutoff
 AND (s.status IS DISTINCT FROM 'completed' OR s.total IS DISTINCT FROM s.paid_amount OR COALESCE(s.refunded_amount,0)<>0 OR NOT(
   (s.payment_method='cash' AND EXISTS(SELECT 1 FROM private.fiscal_sale_source o WHERE o.sale_id=s.id AND o.branch_id=p_branch AND o.shift_id=v_shift.id AND o.effective_date=v_state.business_date))
   OR (s.payment_method='split' AND EXISTS(SELECT 1 FROM private.fiscal_split_sale_source o WHERE o.sale_id=s.id AND o.branch_id=p_branch AND o.shift_id=v_shift.id AND o.effective_date=v_state.business_date)))))
 THEN RAISE EXCEPTION 'FISCAL_ROLLOVER_SALE_SOURCE_UNKNOWN'; END IF;
 IF EXISTS(SELECT 1 FROM public.expenses WHERE branch_id=p_branch AND created_at>=v_start AND created_at<=v_cutoff)
 OR EXISTS(SELECT 1 FROM public.purchases WHERE branch_id=p_branch AND created_at>=v_start AND created_at<=v_cutoff)
 OR EXISTS(SELECT 1 FROM public.treasury_transactions WHERE (branch_id=p_branch OR from_branch_id=p_branch OR to_branch_id=p_branch)
 AND created_at>=v_start AND created_at<=v_cutoff)
 THEN RAISE EXCEPTION 'FISCAL_ROLLOVER_OTHER_ACTIVITY_UNSUPPORTED'; END IF;
 SELECT COALESCE(jsonb_agg(id ORDER BY id),'[]'::jsonb) INTO v_sales FROM public.sales WHERE branch_id=p_branch AND created_at>=v_start AND created_at<=v_cutoff;
 RETURN jsonb_build_object('kind','due','organization_id',v_org,'branch_id',p_branch,'business_date',v_state.business_date,
  'state_digest',md5(to_jsonb(v_state)::text),'shift_id',v_shift.id,'shift_digest',md5(to_jsonb(v_shift)::text),
  'opening_operation_id',v_open.opening_operation_id,'window_start',v_start,'cutoff_at',v_cutoff,'sale_ids',v_sales);
END; $$;
CREATE FUNCTION private.fiscal_rollover_locked_recheck(p_branch uuid,p_context jsonb,p_state jsonb,p_shift jsonb)
 RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF p_context IS NULL THEN RETURN; END IF;
 IF p_context->>'kind' IS DISTINCT FROM 'due' OR (p_context->>'branch_id')::uuid IS DISTINCT FROM p_branch
 OR p_context->>'state_digest' IS DISTINCT FROM md5(p_state::text)
 OR p_context->>'shift_digest' IS DISTINCT FROM md5(p_shift::text)
 THEN RAISE EXCEPTION 'FISCAL_ROLLOVER_SOURCE_UNKNOWN'; END IF;
END; $$;
CREATE FUNCTION private.fiscal_rollover_touch(p_branch uuid,p_day date,p_next date,p_shift uuid,p_id uuid,p_cutoff timestamptz,p_report jsonb,p_context jsonb)
 RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid; v_saved public.daily_closes%ROWTYPE; v_sales jsonb;
BEGIN
 IF p_context IS NULL THEN RETURN; END IF;
 v_org:=(p_context->>'organization_id')::uuid;
 IF p_day IS DISTINCT FROM (p_context->>'business_date')::date OR p_next IS DISTINCT FROM p_day+1 OR p_shift IS DISTINCT FROM (p_context->>'shift_id')::uuid
 OR p_cutoff IS DISTINCT FROM (p_context->>'cutoff_at')::timestamptz
 OR NOT EXISTS(SELECT 1 FROM public.shifts s WHERE s.id=p_shift AND s.branch_id=p_branch AND s.status='open' AND md5(to_jsonb(s)::text)=p_context->>'shift_digest')
 OR NOT EXISTS(SELECT 1 FROM public.business_day_state WHERE branch_id=p_branch AND business_date=p_next AND started_at=p_cutoff)
 THEN RAISE EXCEPTION 'FISCAL_ROLLOVER_SOURCE_UNKNOWN'; END IF;
 SELECT * INTO v_saved FROM public.daily_closes WHERE id=p_id AND branch_id=p_branch AND business_date=p_day;
 IF NOT FOUND OR v_saved.status IS DISTINCT FROM 'closed' OR v_saved.closed_by IS DISTINCT FROM auth.uid()
 OR v_saved.closed_at IS NULL OR v_saved.closed_at<p_cutoff OR v_saved.report_snapshot IS DISTINCT FROM p_report
 OR (p_report->>'window_start')::timestamptz IS DISTINCT FROM (p_context->>'window_start')::timestamptz
 OR (p_report->>'window_end')::timestamptz IS DISTINCT FROM p_cutoff
 OR jsonb_typeof(p_report->'shifts') IS DISTINCT FROM 'array' OR jsonb_array_length(p_report->'shifts')<>1
 OR p_report->'shifts'->0->>'shift_id' IS DISTINCT FROM p_shift::text OR p_report->'shifts'->0->>'status' IS DISTINCT FROM 'open'
 OR p_report->'expense_details' IS DISTINCT FROM '[]'::jsonb OR p_report->'cash_purchase_details' IS DISTINCT FROM '[]'::jsonb
 THEN RAISE EXCEPTION 'FISCAL_ROLLOVER_SOURCE_UNKNOWN'; END IF;
 SELECT COALESCE(jsonb_agg((j->>'sale_id')::uuid ORDER BY (j->>'sale_id')::uuid),'[]'::jsonb) INTO v_sales FROM jsonb_array_elements(p_report->'sales_details') j;
 IF v_sales IS DISTINCT FROM p_context->'sale_ids' THEN RAISE EXCEPTION 'FISCAL_ROLLOVER_SOURCE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,p_branch,p_day);
 INSERT INTO private.fiscal_rollover_source(daily_close_id,branch_id,effective_date,next_date,shift_id,opening_operation_id,cutoff_at,closed_at,snapshot_digest,shift_digest,count_verified)
 VALUES(p_id,p_branch,p_day,p_next,p_shift,(p_context->>'opening_operation_id')::uuid,p_cutoff,v_saved.closed_at,md5(p_report::text),p_context->>'shift_digest',false);
 UPDATE private.fiscal_period_registry SET evidence_revision=evidence_revision+1 WHERE branch_id=p_branch AND organization_id=v_org;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
END; $$;
CREATE FUNCTION private.fiscal_rollover_wrapper_check(p_branch uuid,p_requested date,p_manual_org uuid)
 RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid;
BEGIN
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 IF private.fiscal_stage_ready(v_org) IS TRUE AND private.fiscal_rollover_ready(v_org) IS TRUE THEN
  -- day_close wrapper must already hold its manual common scope. Direct
  -- rollover independently acquires the same scope; revision touches only there.
  IF p_manual_org IS DISTINCT FROM v_org OR p_requested IS NULL OR NOT EXISTS(
   SELECT 1 FROM public.business_day_state WHERE branch_id=p_branch AND business_date=p_requested)
  THEN RAISE EXCEPTION 'FISCAL_ROLLOVER_REQUEST_DATE_UNKNOWN'; END IF;
 ELSIF p_manual_org IS NOT NULL THEN RAISE EXCEPTION 'FISCAL_DAY_OPEN_SHIFT_UNSUPPORTED'; END IF;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_rollover_ready(uuid),private.fiscal_rollover_enter(uuid),
 private.fiscal_rollover_locked_recheck(uuid,jsonb,jsonb,jsonb),private.fiscal_rollover_touch(uuid,date,date,uuid,uuid,timestamptz,jsonb,jsonb),
 private.fiscal_rollover_wrapper_check(uuid,date,uuid) FROM PUBLIC,anon,authenticated,service_role;
DO $bind$
DECLARE d text; w text;
 decl constant text:='v_close_id uuid;';
 lock_marker constant text:=$m$PERFORM pg_advisory_xact_lock(hashtextextended('business_day_state:'||p_branch_id::text,0));$m$;
 shift_marker constant text:='IF v_shift.id IS NULL THEN';
 success constant text:=$m$RETURN jsonb_build_object(
    'success',true,
    'rolled_over',true,$m$;
 wrapper_marker constant text:=$m$IF v_fiscal_day_org IS NOT NULL THEN RAISE EXCEPTION 'FISCAL_DAY_OPEN_SHIFT_UNSUPPORTED'; END IF;$m$;
BEGIN
 d:=pg_get_functiondef('public.rollover_business_day(uuid)'::regprocedure);
 w:=pg_get_functiondef('public.day_close(uuid,date)'::regprocedure);
 IF (length(d)-length(replace(d,decl,'')))/length(decl)<>1
 OR (length(d)-length(replace(d,lock_marker,'')))/length(lock_marker)<>1
 OR (length(d)-length(replace(d,shift_marker,'')))/length(shift_marker)<>1
 OR (length(d)-length(replace(d,success,'')))/length(success)<>1
 OR (length(w)-length(replace(w,wrapper_marker,'')))/length(wrapper_marker)<>1
 THEN RAISE EXCEPTION 'fiscal rollover binding source drift'; END IF;
 d:=replace(d,decl,decl||chr(10)||'  v_fiscal_roll_scope jsonb;');
 d:=replace(d,lock_marker,$m$v_fiscal_roll_scope:=private.fiscal_rollover_enter(p_branch_id);
  IF v_fiscal_roll_scope->>'kind'='no_shift' THEN RETURN jsonb_build_object('success',false,'error','NO_OPEN_SHIFT_FOR_ROLLOVER'); END IF;
  IF v_fiscal_roll_scope->>'kind'='early' THEN RETURN jsonb_build_object('success',false,'error','BUSINESS_DAY_NOT_FINISHED','business_date',v_fiscal_roll_scope->'business_date','cutoff_at',v_fiscal_roll_scope->'cutoff_at'); END IF;$m$||chr(10)||'  '||lock_marker);
 d:=replace(d,shift_marker,'PERFORM private.fiscal_rollover_locked_recheck(p_branch_id,v_fiscal_roll_scope,to_jsonb(v_state),to_jsonb(v_shift));'||chr(10)||'  '||shift_marker);
 d:=replace(d,success,'PERFORM private.fiscal_rollover_touch(p_branch_id,v_state.business_date,v_next_date,v_shift.id,v_close_id,v_cutoff,v_report,v_fiscal_roll_scope);'||chr(10)||'  '||success);
 w:=replace(w,wrapper_marker,'PERFORM private.fiscal_rollover_wrapper_check(p_branch_id,p_business_date,v_fiscal_day_org);');
 EXECUTE d; EXECUTE w;
END $bind$;
COMMIT;
