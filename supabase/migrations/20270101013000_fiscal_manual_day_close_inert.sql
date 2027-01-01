-- Disabled ordinary manual fixed-time day close, no open/spanning shifts.
-- Only a consecutive, actually evidenced shift/cash-sale report slice. No
-- historical normalization, guessed date, scheduled binding or activation.
BEGIN;
CREATE FUNCTION private.fiscal_manual_day_close_ready(p_org uuid) RETURNS boolean
 LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$;
CREATE TABLE private.fiscal_manual_day_close_source(
 daily_close_id uuid PRIMARY KEY REFERENCES public.daily_closes(id),
 branch_id uuid NOT NULL REFERENCES public.branches(id),effective_date date NOT NULL,
 closed_at timestamptz NOT NULL,closed_by uuid NOT NULL,window_start timestamptz NOT NULL,window_end timestamptz NOT NULL,
 snapshot_digest text NOT NULL,UNIQUE(branch_id,effective_date)
);
ALTER TABLE private.fiscal_manual_day_close_source ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_manual_day_close_source FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_manual_day_close_source_immutable BEFORE UPDATE OR DELETE ON private.fiscal_manual_day_close_source
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE FUNCTION private.fiscal_manual_day_close_enter(p_branch uuid)
 RETURNS uuid LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid;
BEGIN
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 IF NOT FOUND OR private.fiscal_stage_ready(v_org) IS NOT TRUE OR private.fiscal_manual_day_close_ready(v_org) IS NOT TRUE THEN RETURN NULL; END IF;
 IF auth.uid() IS NULL OR NOT (public.is_pos_admin() OR public.user_may_access_branch(p_branch))
 THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 PERFORM 1 FROM private.fiscal_period_registry WHERE branch_id=p_branch AND organization_id=v_org FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('business_day_state:'||p_branch::text,0));
 PERFORM 1 FROM public.branch_settings WHERE branch_id=p_branch FOR SHARE;
 PERFORM 1 FROM public.business_day_state WHERE branch_id=p_branch FOR UPDATE;
 RETURN v_org;
END; $$;
CREATE FUNCTION private.fiscal_manual_day_close_validate(p_branch uuid,p_day date,p_org uuid)
 RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid; v_state public.business_day_state%ROWTYPE; v_existing public.daily_closes%ROWTYPE;
 v_registry private.fiscal_period_registry%ROWTYPE; v_mode text; v_start_time time; v_cutoff timestamptz;
 v_previous timestamptz; v_start timestamptz; v_last date; v_shifts jsonb; v_sales jsonb;
BEGIN
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 IF p_org IS NULL THEN
  IF private.fiscal_stage_ready(v_org) IS TRUE AND private.fiscal_manual_day_close_ready(v_org) IS TRUE THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
  RETURN NULL;
 END IF;
 IF p_org IS DISTINCT FROM v_org THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 SELECT * INTO v_existing FROM public.daily_closes WHERE branch_id=p_branch AND business_date=p_day;
 IF FOUND THEN
  IF v_existing.status IS DISTINCT FROM 'closed' OR NOT EXISTS(
   SELECT 1 FROM private.fiscal_manual_day_close_source s WHERE s.daily_close_id=v_existing.id
   AND s.branch_id=p_branch AND s.effective_date=p_day AND s.closed_at=v_existing.closed_at
   AND s.snapshot_digest=md5(v_existing.report_snapshot::text))
  THEN RAISE EXCEPTION 'FISCAL_DAY_CLOSE_SOURCE_UNKNOWN'; END IF;
  RETURN jsonb_build_object('kind','replay','daily_close_id',v_existing.id);
 END IF;
 PERFORM private.fiscal_assert_open_date(p_org,p_branch,p_day);
 SELECT * INTO v_registry FROM private.fiscal_period_registry WHERE branch_id=p_branch AND organization_id=p_org;
 SELECT * INTO v_state FROM public.business_day_state WHERE branch_id=p_branch;
 IF NOT FOUND OR v_state.business_date IS DISTINCT FROM p_day OR v_state.started_at IS NULL
 THEN RAISE EXCEPTION 'FISCAL_DAY_STATE_REQUIRED'; END IF;
 SELECT business_day_mode,business_day_start INTO v_mode,v_start_time FROM public.branch_settings WHERE branch_id=p_branch;
 IF NOT FOUND OR v_mode IS DISTINCT FROM 'fixed_time' OR v_start_time IS NULL THEN RAISE EXCEPTION 'FISCAL_DATE_UNRESOLVED'; END IF;
 v_cutoff:=private.business_day_fixed_cutoff(p_branch,p_day);v_previous:=private.business_day_fixed_cutoff(p_branch,p_day-1);
 v_start:=(p_day::timestamp+v_start_time) AT TIME ZONE 'Africa/Cairo';
 IF v_cutoff IS NULL OR v_previous IS NULL OR now()<v_cutoff
 OR private.max_reachable_business_state_date(p_branch,now()) IS DISTINCT FROM p_day+1
 OR v_state.started_at<v_previous OR v_state.started_at>v_cutoff
 THEN RAISE EXCEPTION 'FISCAL_DATE_UNRESOLVED'; END IF;
 SELECT max(business_date) INTO v_last FROM public.daily_closes WHERE branch_id=p_branch AND status='closed';
 IF (v_last IS NULL AND v_registry.first_period_start IS DISTINCT FROM p_day) OR (v_last IS NOT NULL AND v_last+1<>p_day)
 THEN RAISE EXCEPTION 'FISCAL_DAY_GAP_REVIEW'; END IF;
 IF v_last IS NOT NULL THEN
  IF NOT EXISTS(SELECT 1 FROM public.daily_closes WHERE branch_id=p_branch AND business_date=v_last AND status='closed'
   AND closed_at>=v_previous AND (report_snapshot->>'window_end')::timestamptz=v_previous)
  THEN RAISE EXCEPTION 'FISCAL_HISTORICAL_CUTOFF_REVIEW'; END IF;
  IF v_previous<=v_start THEN v_start:=v_previous+interval '1 microsecond'; END IF;
 END IF;
 -- Every shift intersecting the exact ordinary canonical report window must
 -- be closed from an immutable same-date opening and counted closure proof.
 IF EXISTS(SELECT 1 FROM public.shifts s WHERE s.branch_id=p_branch AND s.status='open')
 OR EXISTS(SELECT 1 FROM public.shifts s WHERE s.branch_id=p_branch AND s.opened_at<=v_cutoff AND COALESCE(s.closed_at,now())>=v_start
  AND NOT EXISTS(SELECT 1 FROM private.fiscal_shift_open_source o JOIN private.fiscal_shift_close_source c ON c.shift_id=o.shift_id
   WHERE o.shift_id=s.id AND o.branch_id=p_branch AND c.branch_id=p_branch AND o.effective_date=p_day AND c.effective_date=p_day
   AND o.opened_at=s.opened_at AND c.opened_at=s.opened_at AND c.closed_at=s.closed_at
   AND c.expected_amount=s.expected_amount AND c.actual_amount=s.actual_amount AND c.difference=s.difference AND s.status='closed'))
 THEN RAISE EXCEPTION 'FISCAL_DAY_SHIFT_SOURCE_UNKNOWN'; END IF;
 SELECT jsonb_agg(s.id ORDER BY s.id) INTO v_shifts FROM public.shifts s
 WHERE s.branch_id=p_branch AND s.opened_at<=v_cutoff AND s.closed_at>=v_start;
 IF v_shifts IS NULL THEN RAISE EXCEPTION 'FISCAL_DAY_SHIFT_SOURCE_UNKNOWN'; END IF;
 -- Bounded report slice: ordinary fully paid direct cash and split sales with
 -- recorded source on one of those shifts. No refunds/corrections or other
 -- financial report activity in this stage.
 IF EXISTS(SELECT 1 FROM public.sales s WHERE s.branch_id=p_branch AND s.created_at>=v_start AND s.created_at<=v_cutoff
 AND (s.status IS DISTINCT FROM 'completed' OR s.total IS DISTINCT FROM s.paid_amount OR COALESCE(s.refunded_amount,0)<>0 OR NOT(
  (s.payment_method='cash' AND EXISTS(SELECT 1 FROM private.fiscal_sale_source o WHERE o.sale_id=s.id AND o.branch_id=p_branch
    AND o.effective_date=p_day AND v_shifts ? o.shift_id::text))
  OR (s.payment_method='split' AND EXISTS(SELECT 1 FROM private.fiscal_split_sale_source o WHERE o.sale_id=s.id AND o.branch_id=p_branch
    AND o.effective_date=p_day AND v_shifts ? o.shift_id::text)))))
 THEN RAISE EXCEPTION 'FISCAL_DAY_SALE_SOURCE_UNKNOWN'; END IF;
 SELECT COALESCE(jsonb_agg(id ORDER BY id),'[]'::jsonb) INTO v_sales FROM public.sales
 WHERE branch_id=p_branch AND created_at>=v_start AND created_at<=v_cutoff;
 IF EXISTS(SELECT 1 FROM public.expenses WHERE branch_id=p_branch AND created_at>=v_start AND created_at<=v_cutoff)
 OR EXISTS(SELECT 1 FROM public.purchases WHERE branch_id=p_branch AND created_at>=v_start AND created_at<=v_cutoff)
 OR EXISTS(SELECT 1 FROM public.treasury_transactions WHERE (branch_id=p_branch OR from_branch_id=p_branch OR to_branch_id=p_branch)
 AND created_at>=v_start AND created_at<=v_cutoff)
 THEN RAISE EXCEPTION 'FISCAL_DAY_OTHER_ACTIVITY_UNSUPPORTED'; END IF;
 RETURN jsonb_build_object('kind','new','window_start',v_start,'window_end',v_cutoff,'shift_ids',v_shifts,'sale_ids',v_sales);
END; $$;
CREATE FUNCTION private.fiscal_manual_day_close_touch(p_branch uuid,p_day date,p_org uuid,p_context jsonb,p_result jsonb)
 RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_row public.daily_closes%ROWTYPE; v_shift_ids jsonb; v_sale_ids jsonb; v_replay boolean;
BEGIN
 IF p_context IS NULL OR COALESCE((p_result->>'success')::boolean,false) IS NOT TRUE THEN RETURN; END IF;
 v_replay:=COALESCE((p_result->>'already_closed')::boolean,false);
 IF p_context->>'kind'='replay' THEN
  IF NOT v_replay OR p_context->>'daily_close_id' IS DISTINCT FROM p_result->>'daily_close_id' THEN RAISE EXCEPTION 'FISCAL_DAY_CLOSE_SOURCE_UNKNOWN'; END IF;
  RETURN;
 END IF;
 IF v_replay THEN RAISE EXCEPTION 'FISCAL_DAY_CLOSE_SOURCE_UNKNOWN'; END IF;
 SELECT * INTO v_row FROM public.daily_closes WHERE id=(p_result->>'daily_close_id')::uuid AND branch_id=p_branch AND business_date=p_day;
 IF NOT FOUND OR v_row.status IS DISTINCT FROM 'closed' OR v_row.closed_by IS DISTINCT FROM auth.uid()
 OR v_row.closed_at IS NULL OR v_row.closed_at<(p_context->>'window_end')::timestamptz
 OR (v_row.report_snapshot->>'window_start')::timestamptz IS DISTINCT FROM (p_context->>'window_start')::timestamptz
 OR (v_row.report_snapshot->>'window_end')::timestamptz IS DISTINCT FROM (p_context->>'window_end')::timestamptz
 OR v_row.report_snapshot IS DISTINCT FROM p_result->'report'
 OR jsonb_typeof(v_row.report_snapshot->'shifts') IS DISTINCT FROM 'array'
 OR jsonb_typeof(v_row.report_snapshot->'sales_details') IS DISTINCT FROM 'array'
 OR v_row.report_snapshot->'expense_details' IS DISTINCT FROM '[]'::jsonb
 OR v_row.report_snapshot->'cash_purchase_details' IS DISTINCT FROM '[]'::jsonb
 THEN RAISE EXCEPTION 'FISCAL_DAY_CLOSE_SOURCE_UNKNOWN'; END IF;
 SELECT COALESCE(jsonb_agg((j->>'shift_id')::uuid ORDER BY (j->>'shift_id')::uuid),'[]'::jsonb) INTO v_shift_ids
 FROM jsonb_array_elements(v_row.report_snapshot->'shifts') j;
 SELECT COALESCE(jsonb_agg((j->>'sale_id')::uuid ORDER BY (j->>'sale_id')::uuid),'[]'::jsonb) INTO v_sale_ids
 FROM jsonb_array_elements(v_row.report_snapshot->'sales_details') j;
 IF v_shift_ids IS DISTINCT FROM p_context->'shift_ids' OR v_sale_ids IS DISTINCT FROM p_context->'sale_ids'
 OR NOT EXISTS(SELECT 1 FROM public.business_day_state WHERE branch_id=p_branch AND business_date=p_day+1)
 THEN RAISE EXCEPTION 'FISCAL_DAY_CLOSE_SOURCE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(p_org,p_branch,p_day);
 INSERT INTO private.fiscal_manual_day_close_source(daily_close_id,branch_id,effective_date,closed_at,closed_by,window_start,window_end,snapshot_digest)
 VALUES(v_row.id,p_branch,p_day,v_row.closed_at,auth.uid(),(p_context->>'window_start')::timestamptz,(p_context->>'window_end')::timestamptz,md5(v_row.report_snapshot::text));
 UPDATE private.fiscal_period_registry SET evidence_revision=evidence_revision+1 WHERE branch_id=p_branch AND organization_id=p_org;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_manual_day_close_ready(uuid),private.fiscal_manual_day_close_enter(uuid),
 private.fiscal_manual_day_close_validate(uuid,date,uuid),private.fiscal_manual_day_close_touch(uuid,date,uuid,jsonb,jsonb)
 FROM PUBLIC,anon,authenticated,service_role;
DO $bind$
DECLARE d text;
 decl constant text:='v_result jsonb;';
 open_marker constant text:=$m$IF EXISTS (
    SELECT 1 FROM public.shifts s
    WHERE s.branch_id=p_branch_id AND s.status='open'
  ) THEN
    RETURN public.rollover_business_day(p_branch_id);$m$;
 finalize_marker constant text:='v_result:=public._finalize_day_close(';
 success constant text:='RETURN v_result;';
BEGIN
 d:=pg_get_functiondef('public.day_close(uuid,date)'::regprocedure);
 IF (length(d)-length(replace(d,decl,'')))/length(decl)<>1
 OR (length(d)-length(replace(d,open_marker,'')))/length(open_marker)<>1
 OR (length(d)-length(replace(d,finalize_marker,'')))/length(finalize_marker)<>1
 OR (length(d)-length(replace(d,success,'')))/length(success)<>1
 THEN RAISE EXCEPTION 'fiscal manual day binding source drift'; END IF;
 d:=replace(d,decl,decl||chr(10)||'  v_fiscal_day_org uuid; v_fiscal_day_context jsonb;');
 d:=replace(d,open_marker,'v_fiscal_day_org:=private.fiscal_manual_day_close_enter(p_branch_id);'||chr(10)||'  '||replace(open_marker,'RETURN public.rollover_business_day(p_branch_id);','IF v_fiscal_day_org IS NOT NULL THEN RAISE EXCEPTION ''FISCAL_DAY_OPEN_SHIFT_UNSUPPORTED''; END IF;'||chr(10)||'    RETURN public.rollover_business_day(p_branch_id);'));
 d:=replace(d,finalize_marker,'v_fiscal_day_context:=private.fiscal_manual_day_close_validate(p_branch_id,v_target_date,v_fiscal_day_org);'||chr(10)||'  '||finalize_marker);
 d:=replace(d,success,'PERFORM private.fiscal_manual_day_close_touch(p_branch_id,v_target_date,v_fiscal_day_org,v_fiscal_day_context,v_result);'||chr(10)||'  '||success);
 EXECUTE d;
END $bind$;
COMMIT;
