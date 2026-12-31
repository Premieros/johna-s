-- Inert, read-only source slice. Never creates a verified packet, proposal,
-- receipt, opening, movement, or readiness evidence. No application grants.
BEGIN;
CREATE FUNCTION private.fiscal_inspect_saved_close_evidence(p_org uuid,p_end date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE
 scope uuid[]; b uuid; r private.fiscal_period_registry%ROWTYPE; start_date date;
 result jsonb; branch_results jsonb:='{}'::jsonb;
BEGIN
 IF NOT private.fiscal_stage_owner(p_org) THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED');
 END IF;
 IF p_end IS NULL OR p_end >= (statement_timestamp() AT TIME ZONE 'Africa/Cairo')::date THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_END_NOT_ELAPSED');
 END IF;
 IF EXISTS(SELECT 1 FROM public.branches WHERE organization_id=p_org AND is_active IS DISTINCT FROM true) THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_HISTORICAL_SCOPE_REQUIRED');
 END IF;
 SELECT array_agg(id ORDER BY id) INTO scope FROM public.branches WHERE organization_id=p_org;
 IF scope IS NULL OR EXISTS(SELECT 1 FROM unnest(scope) x(id) WHERE NOT public.user_may_access_branch(x.id)) THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN');
 END IF;
 FOREACH b IN ARRAY scope LOOP
   SELECT * INTO r FROM private.fiscal_period_registry WHERE organization_id=p_org AND branch_id=b;
   IF NOT FOUND THEN
     branch_results:=branch_results||jsonb_build_object(b::text,jsonb_build_object(
       'ready',false,'blockers',jsonb_build_array('FISCAL_REGISTRY_REQUIRED'),'sources','[]'::jsonb));
     CONTINUE;
   END IF;
   start_date:=CASE WHEN r.sealed_through IS NULL THEN r.first_period_start ELSE r.sealed_through+1 END;
   IF start_date IS NULL OR start_date>p_end OR p_end-start_date>365 THEN
     branch_results:=branch_results||jsonb_build_object(b::text,jsonb_build_object(
       'ready',false,'candidate_start',start_date,'revision',r.evidence_revision,
       'blockers',jsonb_build_array('FISCAL_BOUNDARY_UNVERIFIED'),'sources','[]'::jsonb));
     CONTINUE;
   END IF;
   WITH expected AS (
     SELECT start_date+offset_days work_date FROM generate_series(0,p_end-start_date) offset_days
   ), sources AS (
     SELECT c.id,c.business_date,c.created_at,c.closed_at,c.report_snapshot snap,md5(to_jsonb(c)::text) digest
     FROM public.daily_closes c WHERE c.branch_id=b AND c.status='closed'
       AND c.business_date BETWEEN start_date AND p_end
   ), windows AS (
     SELECT s.*,
       CASE WHEN jsonb_typeof(s.snap->'window_start')='string'
         AND (s.snap->>'window_start') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$'
         AND pg_input_is_valid(s.snap->>'window_start','timestamp with time zone')
         THEN (s.snap->>'window_start')::timestamptz END ws,
       CASE WHEN jsonb_typeof(s.snap->'window_end')='string'
         AND (s.snap->>'window_end') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$'
         AND pg_input_is_valid(s.snap->>'window_end','timestamp with time zone')
         THEN (s.snap->>'window_end')::timestamptz END we
     FROM sources s
   ), checked AS (
     SELECT w.*,
       CASE WHEN w.ws IS NULL OR w.we IS NULL THEN 'SAVED_WINDOW_UNKNOWN'
         WHEN w.snap->>'business_day_mode' IS DISTINCT FROM 'fixed_time' THEN 'SAVED_MODE_UNVERIFIED'
         WHEN (w.ws AT TIME ZONE 'Africa/Cairo')::date<>w.business_date OR w.we<=w.ws
           OR (w.we AT TIME ZONE 'Africa/Cairo')::date>w.business_date+1 THEN 'SAVED_WINDOW_CONTRADICTION'
         WHEN LEAST(w.closed_at,w.created_at)<w.we THEN 'SAVED_CLOSE_BEFORE_WINDOW_END'
         WHEN w.closed_at>statement_timestamp() OR w.we>statement_timestamp() THEN 'SAVED_CLOSE_IN_FUTURE'
         WHEN EXISTS(SELECT 1 FROM windows t WHERE t.business_date<w.business_date AND t.we>w.ws) THEN 'SAVED_WINDOW_OVERLAP'
         WHEN jsonb_typeof(w.snap->'cash_after_outflows') IS DISTINCT FROM 'number'
           OR jsonb_typeof(w.snap->'payment_methods') IS DISTINCT FROM 'array' THEN 'SAVED_AMOUNT_EVIDENCE_UNKNOWN'
         WHEN EXISTS(SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(w.snap->'payment_methods')='array' THEN w.snap->'payment_methods' ELSE '[]'::jsonb END) x
                      WHERE x->>'method'='card' AND jsonb_typeof(x->'sales_total') IS DISTINCT FROM 'number') THEN 'SAVED_AMOUNT_EVIDENCE_UNKNOWN'
       END blocker
     FROM windows w
   ), dates AS (
     SELECT e.work_date,count(c.id) n, bool_or(c.blocker IS NOT NULL) invalid
     FROM expected e LEFT JOIN checked c ON c.business_date=e.work_date GROUP BY e.work_date
   )
   SELECT jsonb_build_object('ready',false,'candidate_start',start_date,'revision',r.evidence_revision,
     'blockers',jsonb_build_array('FISCAL_OPERATING_START_UNVERIFIED','FISCAL_OPENING_UNVERIFIED',
      'FISCAL_HISTORICAL_SETTINGS_UNVERIFIED','FISCAL_COMMITTED_FENCE_NOT_READY'),
     'missing_dates',COALESCE((SELECT jsonb_agg(work_date ORDER BY work_date) FROM dates WHERE n=0),'[]'::jsonb),
     'duplicate_dates',COALESCE((SELECT jsonb_agg(work_date ORDER BY work_date) FROM dates WHERE n>1),'[]'::jsonb),
     'invalid_dates',COALESCE((SELECT jsonb_agg(work_date ORDER BY work_date) FROM dates WHERE invalid),'[]'::jsonb),
     'nonoperation_certified',false,
     'sources',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',id,'business_date',business_date,'digest',digest,
       'window_start',ws,'window_end',we,'closed_at',closed_at,'blocker',blocker) ORDER BY business_date,id) FROM checked),'[]'::jsonb))
   INTO result;
   branch_results:=branch_results||jsonb_build_object(b::text,result);
 END LOOP;
 RETURN jsonb_build_object('success',true,'ready',false,'observed_only',true,'period_end',p_end,
   'branches',branch_results,'blocker','FISCAL_EVIDENCE_CERTIFIER_NOT_READY');
END;
$$;
REVOKE ALL ON FUNCTION private.fiscal_inspect_saved_close_evidence(uuid,date) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
