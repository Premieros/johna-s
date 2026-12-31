-- Disabled private single-branch scheduling and date-source vertical slice.
-- No caller grants, cron binding, activation, registry initialization or live
-- period/financial change. Existing scheduler and writers remain untouched.
BEGIN;
CREATE FUNCTION private.fiscal_scheduler_stage_ready(p_org uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$;

-- Read-only current fixed-time admission evidence. Server time only; no
-- client-selected posting date or mutation of day state. Missing or shift-span
-- source, unfinished rollover and contradictory gap all return unresolved.
CREATE FUNCTION private.fiscal_stage_current_fixed_date(p_org uuid,p_branch uuid)
RETURNS date LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE
 v_day date; v_started timestamptz; v_mode text; v_start time; v_end time;
 v_nominal timestamptz; v_cutoff timestamptz; v_previous timestamptz;
BEGIN
 SELECT s.business_date,s.started_at,bs.business_day_mode,bs.business_day_start,bs.business_day_end
 INTO v_day,v_started,v_mode,v_start,v_end
 FROM public.business_day_state s JOIN public.branches b ON b.id=s.branch_id
 JOIN public.branch_settings bs ON bs.branch_id=b.id
 WHERE b.id=p_branch AND b.organization_id=p_org AND b.is_active;
 IF NOT FOUND OR v_mode IS DISTINCT FROM 'fixed_time' OR v_start IS NULL OR v_end IS NULL
  OR v_day IS NULL OR v_started IS NULL THEN RETURN NULL; END IF;
 v_cutoff:=private.business_day_fixed_cutoff(p_branch,v_day);
 v_nominal:=(v_day::timestamp+v_start) AT TIME ZONE 'Africa/Cairo';
 IF v_cutoff IS NULL OR now()>=v_cutoff OR now()<v_started
  OR v_day IS DISTINCT FROM private.max_reachable_business_state_date(p_branch,now()) THEN RETURN NULL; END IF;
 IF now()<v_nominal THEN
  v_previous:=private.business_day_fixed_cutoff(p_branch,v_day-1);
  IF v_previous IS NULL OR v_started<v_previous OR NOT EXISTS(
    SELECT 1 FROM public.daily_closes c WHERE c.branch_id=p_branch
      AND c.business_date=v_day-1 AND c.status='closed'
      AND c.closed_at>=v_previous AND (c.report_snapshot->>'window_end')::timestamptz=v_previous
  ) THEN RETURN NULL; END IF;
 END IF;
 RETURN v_day;
EXCEPTION WHEN OTHERS THEN RETURN NULL;
END;
$$;

-- Bound the historical source lookup to exact branch/sale and three nearby
-- business dates. A longer/ambiguous/missing recorded window is not inferred.
-- Original snapshot identity and timestamp must agree with the current linked
-- source. Future correction/refund writers must separately authorize and guard
-- all affected historical and new movements before mutation.
CREATE FUNCTION private.fiscal_stage_saved_sale_date(p_org uuid,p_branch uuid,p_sale uuid)
RETURNS date LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE
 v_created timestamptz; v_local date; v_count integer; v_day date;
BEGIN
 SELECT s.created_at INTO v_created FROM public.sales s JOIN public.branches b ON b.id=s.branch_id
 WHERE s.id=p_sale AND s.branch_id=p_branch AND b.organization_id=p_org;
 IF NOT FOUND OR v_created IS NULL THEN RETURN NULL; END IF;
 v_local:=(v_created AT TIME ZONE 'Africa/Cairo')::date;
 SELECT count(*),min(c.business_date) INTO v_count,v_day
 FROM public.daily_closes c WHERE c.branch_id=p_branch AND c.status='closed'
 AND c.business_date BETWEEN v_local-1 AND v_local+1
 AND c.report_snapshot ?& ARRAY['window_start','window_end','sales_details']
 AND v_created>=(c.report_snapshot->>'window_start')::timestamptz
 AND v_created<=(c.report_snapshot->>'window_end')::timestamptz
 AND EXISTS(SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(c.report_snapshot->'sales_details')='array'
   THEN c.report_snapshot->'sales_details' ELSE '[]'::jsonb END) AS line
   WHERE line->>'sale_id'=p_sale::text AND (line->>'created_at')::timestamptz=v_created);
 IF v_count<>1 THEN RETURN NULL; END IF;
 RETURN v_day;
EXCEPTION WHEN OTHERS THEN RETURN NULL;
END;
$$;

-- Exactly one branch and one work date in one caller transaction. The future
-- trusted runner must enumerate bounded candidates out of transaction, open
-- independent transactions and report only committed results. No runtime calls.
CREATE FUNCTION private.fiscal_scheduler_stage_close(p_branch uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE
 v_org uuid; v_org_check uuid; v_registry private.fiscal_period_registry%ROWTYPE;
 v_state public.business_day_state%ROWTYPE; v_mode text; v_start time; v_end time;
 v_cutoff timestamptz; v_previous_cutoff timestamptz; v_last date; v_existing public.daily_closes%ROWTYPE;
 v_report jsonb; v_close uuid; v_kind text;
BEGIN
 SELECT b.organization_id INTO v_org FROM public.branches b
 JOIN public.organizations o ON o.id=b.organization_id
 WHERE b.id=p_branch AND b.is_active AND o.is_active;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN'); END IF;
 IF NOT private.fiscal_stage_ready(v_org) OR NOT private.fiscal_scheduler_stage_ready(v_org) THEN
  RETURN jsonb_build_object('success',false,'error','FISCAL_SCHEDULER_NOT_READY');
 END IF;
 -- Registry lock first, before existing scheduler and business-day locks.
 SELECT * INTO v_registry FROM private.fiscal_period_registry r
 WHERE r.branch_id=p_branch AND r.organization_id=v_org FOR UPDATE;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN'); END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('auto_business_day_close:'||p_branch::text,0));
 PERFORM pg_advisory_xact_lock(hashtextextended('business_day_state:'||p_branch::text,0));
 SELECT b.organization_id,bs.business_day_mode,bs.business_day_start,bs.business_day_end
 INTO v_org_check,v_mode,v_start,v_end
 FROM public.branches b JOIN public.organizations o ON o.id=b.organization_id
 JOIN public.branch_settings bs ON bs.branch_id=b.id
 WHERE b.id=p_branch AND b.is_active AND o.is_active FOR SHARE OF bs;
 IF NOT FOUND OR v_org_check IS DISTINCT FROM v_org OR v_mode IS DISTINCT FROM 'fixed_time'
  OR v_start IS NULL OR v_end IS NULL THEN
  RETURN jsonb_build_object('success',false,'error','FISCAL_DATE_UNRESOLVED');
 END IF;
 SELECT * INTO v_state FROM public.business_day_state WHERE branch_id=p_branch FOR UPDATE;
 IF NOT FOUND OR v_state.business_date IS NULL OR v_state.started_at IS NULL THEN
  RETURN jsonb_build_object('success',false,'error','FISCAL_DAY_STATE_REQUIRED');
 END IF;
 -- Do not initialize or skip stale/missing historical state in this slice.
 IF v_registry.sealed_through IS NOT NULL AND v_state.business_date<=v_registry.sealed_through THEN
  RETURN jsonb_build_object('success',false,'error','FISCAL_SEALED_STATE_REVIEW');
 END IF;
 PERFORM private.fiscal_assert_open_date(v_org,p_branch,v_state.business_date);
 v_cutoff:=private.business_day_fixed_cutoff(p_branch,v_state.business_date);
 v_previous_cutoff:=private.business_day_fixed_cutoff(p_branch,v_state.business_date-1);
 IF v_previous_cutoff IS NULL OR v_state.started_at<v_previous_cutoff OR v_state.started_at>v_cutoff THEN
  RETURN jsonb_build_object('success',false,'error','FISCAL_DATE_UNRESOLVED');
 END IF;
 IF v_cutoff IS NULL OR now()<v_cutoff
  OR v_state.business_date>=private.max_reachable_business_state_date(p_branch,now()) THEN
  RETURN jsonb_build_object('success',false,'error','FISCAL_DAY_NOT_DUE');
 END IF;
 SELECT * INTO v_existing FROM public.daily_closes WHERE branch_id=p_branch AND business_date=v_state.business_date;
 IF FOUND THEN
  -- Only one already-recorded state may be advanced; original report stays
  -- immutable; premature/contradictory historical windows are not normalized.
  IF v_existing.status IS DISTINCT FROM 'closed' OR v_existing.closed_at IS NULL
   OR v_existing.closed_at<v_cutoff
   OR (v_existing.report_snapshot->>'window_end')::timestamptz IS DISTINCT FROM v_cutoff THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_RECORDED_STATE_REVIEW');
  END IF;
  v_close:=v_existing.id;v_kind:='state_recovery';
 ELSE
  SELECT max(c.business_date) INTO v_last FROM public.daily_closes c WHERE c.branch_id=p_branch AND c.status='closed';
  IF (v_last IS NULL AND v_registry.first_period_start IS DISTINCT FROM v_state.business_date)
   OR (v_last IS NOT NULL AND v_last+1<>v_state.business_date) THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_DAY_GAP_REVIEW');
  END IF;
  IF v_last IS NOT NULL AND NOT EXISTS(
   SELECT 1 FROM public.daily_closes c WHERE c.branch_id=p_branch AND c.business_date=v_last
    AND c.status='closed' AND c.closed_at>=v_previous_cutoff
    AND (c.report_snapshot->>'window_end')::timestamptz=v_previous_cutoff
  ) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_HISTORICAL_CUTOFF_REVIEW'); END IF;
  v_kind:='snapshot';
 END IF;
 -- Existing worker advances active state before canonical report builder.
 -- This is exactly one date, never skips a future/missing date. Atomic rollback
 -- restores both state and snapshot if revision/insert/report fails.
 UPDATE public.business_day_state SET business_date=v_state.business_date+1,
   started_at=v_cutoff,updated_at=now() WHERE branch_id=p_branch;
 IF v_kind='snapshot' THEN
  v_report:=private.normalize_day_close_cash(public._build_day_closing_report(p_branch,v_state.business_date),p_branch);
  INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,closed_by,report_snapshot)
  VALUES(p_branch,v_state.business_date,'closed',v_cutoff,NULL,v_report)
  ON CONFLICT DO NOTHING RETURNING id INTO v_close;
  IF v_close IS NULL THEN RAISE EXCEPTION 'FISCAL_DAY_INSERT_CONFLICT'; END IF;
 END IF;
 UPDATE private.fiscal_period_registry SET evidence_revision=evidence_revision+1
 WHERE branch_id=p_branch AND organization_id=v_org AND evidence_revision=v_registry.evidence_revision;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_REVISION_CHANGED'; END IF;
 RETURN jsonb_build_object('success',true,'kind',v_kind,'branch_id',p_branch,
  'business_date',v_state.business_date,'daily_close_id',v_close,'closed_at',v_cutoff);
EXCEPTION WHEN OTHERS THEN
 RETURN jsonb_build_object('success',false,'error','FISCAL_SCHEDULER_WRITE_FAILED');
END;
$$;
REVOKE ALL ON FUNCTION private.fiscal_scheduler_stage_ready(uuid),
 private.fiscal_stage_current_fixed_date(uuid,uuid),
 private.fiscal_stage_saved_sale_date(uuid,uuid,uuid),
 private.fiscal_scheduler_stage_close(uuid)
 FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
