-- Explicit selected period and owner preparation, including following periods
-- only after an actual committed predecessor. No receipt or seal is created.
BEGIN;
ALTER TABLE private.fiscal_prospective_capture
 ADD COLUMN candidate_period_start date,
 ADD COLUMN candidate_previous_receipt_id uuid REFERENCES private.fiscal_prospective_receipt(id),
 ADD CONSTRAINT fiscal_capture_candidate_period_shape CHECK((candidate_period_start IS NULL AND candidate_previous_receipt_id IS NULL)
 OR (candidate_period_start IS NOT NULL AND candidate_previous_receipt_id IS NOT NULL AND candidate_period_start<=through_date));
CREATE TABLE private.fiscal_period_capture_selection(
 capture_id uuid PRIMARY KEY REFERENCES private.fiscal_prospective_capture(id),owner_id uuid NOT NULL REFERENCES public.users(id),
 organization_id uuid NOT NULL REFERENCES public.organizations(id),requested_period_start date NOT NULL,through_date date NOT NULL,
 previous_receipt_id uuid REFERENCES private.fiscal_prospective_receipt(id),pin_digest text NOT NULL CHECK(pin_digest~'^[0-9a-f]{32}$'),
 summary jsonb NOT NULL CHECK(jsonb_typeof(summary)='object'),selected_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 CHECK(requested_period_start<=through_date AND through_date-requested_period_start<=365)
);
ALTER TABLE private.fiscal_period_capture_selection ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_period_capture_selection FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_period_capture_selection_immutable BEFORE UPDATE OR DELETE ON private.fiscal_period_capture_selection FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

CREATE FUNCTION private.fiscal_period_preparation_allowed(p_org uuid,p_through date,p_scope uuid[],p_start date DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE latest private.fiscal_prospective_receipt%ROWTYPE;start_at date;n integer;
BEGIN
 IF p_through IS NULL OR p_scope IS NULL OR cardinality(p_scope)=0 OR cardinality(p_scope)>64
 OR p_scope IS DISTINCT FROM(SELECT array_agg(id ORDER BY id) FROM public.branches WHERE organization_id=p_org)
 OR EXISTS(SELECT 1 FROM public.branches WHERE organization_id=p_org AND NOT is_active)
 OR (p_start IS NOT NULL AND (p_start>p_through OR p_through-p_start>365))
 THEN RETURN false; END IF;
 SELECT * INTO latest FROM private.fiscal_period_current_receipt(p_org);
 IF latest.id IS NULL THEN
  RETURN NOT EXISTS(SELECT 1 FROM private.fiscal_period_registry WHERE organization_id=p_org AND sealed_through IS NOT NULL);
 END IF;
 IF latest.period_start IS NULL OR latest.receipt_scope IS DISTINCT FROM p_scope OR p_through<=latest.through_date THEN RETURN false; END IF;
 start_at:=latest.through_date+1;
 IF p_through-start_at>365 OR (p_start IS NOT NULL AND p_start IS DISTINCT FROM start_at) THEN RETURN false; END IF;
 -- A structural/synthetic receipt or a mere reporting proposal cannot open a
 -- following preparation. The prior registry boundary must actually be sealed.
 SELECT count(*) INTO n FROM private.fiscal_period_registry r WHERE r.organization_id=p_org AND r.branch_id=ANY(p_scope)
  AND r.sealed_through=latest.through_date AND r.evidence_revision>=COALESCE((latest.final_revisions->>r.branch_id::text)::bigint,9223372036854775807);
 RETURN n=cardinality(p_scope);
END; $$;

CREATE FUNCTION private.fiscal_capture_current_period_allowed(p_org uuid,p_capture uuid,p_scope uuid[])
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE cap private.fiscal_prospective_capture%ROWTYPE;latest private.fiscal_prospective_receipt%ROWTYPE;
BEGIN
 SELECT * INTO cap FROM private.fiscal_prospective_capture WHERE id=p_capture AND organization_id=p_org AND owner_id=auth.uid();
 IF NOT FOUND OR NOT private.fiscal_period_preparation_allowed(p_org,cap.through_date,p_scope,cap.candidate_period_start)
 OR (SELECT array_agg(k::uuid ORDER BY k::uuid) FROM jsonb_object_keys(cap.boundaries)k) IS DISTINCT FROM p_scope
 THEN RETURN false; END IF;
 SELECT * INTO latest FROM private.fiscal_period_current_receipt(p_org);
 IF latest.id IS NULL THEN RETURN cap.candidate_previous_receipt_id IS NULL AND cap.candidate_period_start IS NULL; END IF;
 RETURN cap.candidate_previous_receipt_id IS NOT DISTINCT FROM latest.id AND cap.candidate_period_start IS NOT DISTINCT FROM latest.through_date+1;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_period_preparation_allowed(uuid,date,uuid[],date),private.fiscal_capture_current_period_allowed(uuid,uuid,uuid[]) FROM PUBLIC,anon,authenticated,service_role;

DO $capture$
DECLARE d text;marker constant text:=E'IF EXISTS(SELECT 1 FROM private.fiscal_period_registry WHERE organization_id=p_org AND sealed_through IS NOT NULL)\n  OR EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=p_org)\n THEN RETURN jsonb_build_object(''success'',false,''error'',''FISCAL_PROSPECTIVE_FIRST_ONLY''); END IF;';
 decl constant text:='capture_id uuid; old private.fiscal_prospective_capture%ROWTYPE;';
 replay_marker constant text:='IF old.owner_id=auth.uid() AND old.through_date=p_through';
 insert_marker constant text:=E'INSERT INTO private.fiscal_prospective_capture(organization_id,request_id,owner_id,through_date,branch_revisions,boundaries)\n VALUES(p_org,p_request,auth.uid(),p_through,revisions,boundaries) RETURNING id INTO capture_id;';
BEGIN
 d:=pg_get_functiondef('private.fiscal_capture_prospective_boundary(uuid,date,uuid)'::regprocedure);
 IF cardinality(string_to_array(d,marker))<>2 OR cardinality(string_to_array(d,decl))<>2 OR cardinality(string_to_array(d,replay_marker))<>2 OR cardinality(string_to_array(d,insert_marker))<>2
 THEN RAISE EXCEPTION 'FISCAL_PERIOD_PRECAPTURE_SOURCE_DRIFT'; END IF;
 d:=replace(d,decl,decl||' latest private.fiscal_prospective_receipt%ROWTYPE;candidate_start date;');
 d:=replace(d,marker,$m$IF NOT private.fiscal_period_preparation_allowed(p_org,p_through,scope,NULL) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PERIOD_PREDECESSOR_NOT_READY'); END IF;
 SELECT * INTO latest FROM private.fiscal_period_current_receipt(p_org);
 IF latest.id IS NOT NULL THEN candidate_start:=latest.through_date+1; END IF;$m$);
 d:=replace(d,replay_marker,replay_marker||' AND old.candidate_previous_receipt_id IS NOT DISTINCT FROM latest.id AND old.candidate_period_start IS NOT DISTINCT FROM candidate_start');
 d:=replace(d,insert_marker,$m$INSERT INTO private.fiscal_prospective_capture(organization_id,request_id,owner_id,through_date,branch_revisions,boundaries,candidate_period_start,candidate_previous_receipt_id)
 VALUES(p_org,p_request,auth.uid(),p_through,revisions,boundaries,candidate_start,latest.id) RETURNING id INTO capture_id;$m$);
 EXECUTE d;
END $capture$;

-- All actual source-plan materializers keep exact capture/current predecessor,
-- registry revisions and actual cutoff. A previous committed period is no
-- longer an automatic refusal to prepare the next.
DO $materializers$
DECLARE x record;d text;marker text;
BEGIN
 marker:=E'OR EXISTS(SELECT 1 FROM private.fiscal_period_registry WHERE organization_id=p_org AND sealed_through IS NOT NULL)\n OR EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=p_org)';
 FOR x IN SELECT * FROM (VALUES
 ('private.fiscal_materialize_prospective_final_day_pin(uuid,uuid,jsonb,jsonb)','v_scope'),
 ('private.fiscal_materialize_selected_obligation_manifest(uuid,uuid,uuid,jsonb,uuid[],uuid[])','v_scope'),
 ('private.fiscal_materialize_recorded_treasury_cutoff_manifest(uuid,uuid,uuid,jsonb,uuid[])','v_scope'),
 ('private.fiscal_materialize_selected_inventory_holding_manifest(uuid,uuid,uuid,jsonb,uuid[],uuid[])','v_scope'),
 ('private.fiscal_preview_bound_opening_plan(uuid,uuid,jsonb,text,jsonb)','v_scope'))q(sig,scope_var) LOOP
  d:=pg_get_functiondef(x.sig::regprocedure);
  IF cardinality(string_to_array(d,marker))<>2 THEN RAISE EXCEPTION 'FISCAL_NEXT_PERIOD_SOURCE_DRIFT: %',x.sig; END IF;
  EXECUTE replace(d,marker,'OR NOT private.fiscal_capture_current_period_allowed(p_org,p_capture,'||x.scope_var||')');
 END LOOP;
 d:=pg_get_functiondef('private.fiscal_materialize_whole_scope_coverage(uuid,date,uuid,uuid,jsonb,text)'::regprocedure);
 marker:=E'IF EXISTS(SELECT 1 FROM private.fiscal_period_registry WHERE organization_id=p_org AND sealed_through IS NOT NULL)\n OR EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=p_org)';
 IF cardinality(string_to_array(d,marker))<>2 THEN RAISE EXCEPTION 'FISCAL_NEXT_PERIOD_COVERAGE_SOURCE_DRIFT'; END IF;
 EXECUTE replace(d,marker,'IF NOT private.fiscal_period_preparation_allowed(p_org,p_through,v_scope,NULL) OR (p_capture IS NOT NULL AND NOT private.fiscal_capture_current_period_allowed(p_org,p_capture,v_scope))');
 d:=pg_get_functiondef('public.advance_fiscal_owner_source_plan(uuid,date,uuid,integer)'::regprocedure);
 marker:=E'OR EXISTS(SELECT 1 FROM private.fiscal_period_registry WHERE organization_id=v_org AND sealed_through IS NOT NULL)\n OR EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=v_org)';
 IF cardinality(string_to_array(d,marker))<>2 THEN RAISE EXCEPTION 'FISCAL_NEXT_PERIOD_SOURCE_PLAN_DRIFT'; END IF;
 EXECUTE replace(d,marker,'OR NOT private.fiscal_capture_current_period_allowed(v_org,cap.id,v_scope)');
END $materializers$;

DO $late_prepare$
DECLARE d text;marker text;item record;
BEGIN
 d:=pg_get_functiondef('public.prepare_fiscal_late_observed_archive(uuid,date,date,uuid)'::regprocedure);
 marker:=E'IF EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=v_org)\n  OR EXISTS(SELECT 1 FROM private.fiscal_period_registry WHERE organization_id=v_org AND sealed_through IS NOT NULL)';
 IF cardinality(string_to_array(d,marker))<>2 THEN RAISE EXCEPTION 'FISCAL_NEXT_LATE_ARCHIVE_SOURCE_DRIFT'; END IF;
 EXECUTE replace(d,marker,'IF NOT private.fiscal_period_preparation_allowed(v_org,p_through_date,v_scope,p_period_start)');
 marker:=E'IF EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=a.organization_id)\n OR EXISTS(SELECT 1 FROM private.fiscal_period_registry WHERE organization_id=a.organization_id AND sealed_through IS NOT NULL)';
 FOR item IN SELECT * FROM (VALUES
 ('public.save_fiscal_late_opening_proposal(uuid,uuid,text,uuid,jsonb)'),
 ('public.capture_fiscal_late_coordinate_review(uuid,uuid,text,uuid)'),
 ('public.save_fiscal_late_coordinate_proposal(uuid,uuid,text,uuid,text,uuid,jsonb)'))q(sig) LOOP
  d:=pg_get_functiondef(item.sig::regprocedure);
  IF cardinality(string_to_array(d,marker))<>2 THEN RAISE EXCEPTION 'FISCAL_NEXT_LATE_PROPOSAL_SOURCE_DRIFT: %',item.sig; END IF;
  EXECUTE replace(d,marker,'IF NOT private.fiscal_period_preparation_allowed(a.organization_id,a.through_date,a.branch_scope,a.period_start)');
 END LOOP;
END $late_prepare$;

CREATE FUNCTION private.fiscal_period_capture_selection_current(p_org uuid,p_capture uuid,p_start date,p_through date,p_scope uuid[])
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE cap private.fiscal_prospective_capture%ROWTYPE;sel private.fiscal_period_capture_selection%ROWTYPE;earliest date;pin_digest text;pin_count bigint;
BEGIN
 SELECT * INTO cap FROM private.fiscal_prospective_capture WHERE id=p_capture AND organization_id=p_org AND owner_id=auth.uid() AND through_date=p_through;
 IF NOT FOUND OR NOT private.fiscal_capture_current_period_allowed(p_org,p_capture,p_scope)
 OR NOT private.fiscal_period_preparation_allowed(p_org,p_through,p_scope,p_start) THEN RETURN false; END IF;
 SELECT * INTO sel FROM private.fiscal_period_capture_selection WHERE capture_id=p_capture AND organization_id=p_org AND owner_id=auth.uid();
 IF FOUND THEN
  SELECT md5(COALESCE(jsonb_agg(jsonb_build_array(p.branch_id,p.business_date,p.daily_close_id,p.source_digest) ORDER BY p.branch_id,p.business_date),'[]'::jsonb)::text),count(*)
   INTO pin_digest,pin_count FROM private.fiscal_prospective_old_daily_close_pin p WHERE p.capture_id=cap.id AND p.business_date<p_through;
  -- The selected capture fixes only earlier dates. The canonical final-day
  -- materializer independently binds terminal-date pins after the real
  -- cutoff; adding those is expected, not mutation of earlier evidence.
  RETURN sel.requested_period_start=p_start AND sel.through_date=p_through AND sel.previous_receipt_id IS NOT DISTINCT FROM cap.candidate_previous_receipt_id
    AND sel.pin_digest=pin_digest AND sel.summary->'pinned_prior_days'=to_jsonb(pin_count)
    AND NOT EXISTS(SELECT 1 FROM private.fiscal_prospective_old_daily_close_pin p WHERE p.capture_id=cap.id
      AND (NOT p.branch_id=ANY(p_scope) OR p.business_date<p_start OR p.business_date>p_through));
 END IF;
 -- A legacy first observation may be reviewed, never certified as the
 -- selected full range. Do not permit this fallback for following periods.
 IF cap.candidate_previous_receipt_id IS NOT NULL THEN RETURN false; END IF;
 SELECT min(first_period_start) INTO earliest FROM private.fiscal_period_registry WHERE organization_id=p_org AND branch_id=ANY(p_scope);
 RETURN earliest IS NOT NULL AND p_start<=earliest;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_period_capture_selection_current(uuid,uuid,date,date,uuid[]) FROM PUBLIC,anon,authenticated,service_role;

-- Actual owner action: capture configured live cutoff BEFORE it occurs,
-- and pin every eligible earlier saved day in the explicitly selected range.
-- Missing/non-operation/conflicting days remain unassessed. No fiscal seal,
-- opening, posting, or operational mutation.
CREATE FUNCTION public.prepare_fiscal_period_capture(p_branch_id uuid,p_period_start date,p_through_date date,p_request_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE org uuid;scope uuid[];latest private.fiscal_prospective_receipt%ROWTYPE;cap private.fiscal_prospective_capture%ROWTYPE;
 selected private.fiscal_period_capture_selection%ROWTYPE;c public.daily_closes%ROWTYPE;pin private.fiscal_prospective_old_daily_close_pin%ROWTYPE;
 capture_result jsonb;observed jsonb;source_row jsonb;branch uuid;earliest date;summary jsonb:='{}'::jsonb;
 pin_digest text;pinned bigint;expected bigint;revision_count integer;
BEGIN
 IF p_request_id IS NULL OR p_period_start IS NULL OR p_through_date IS NULL OR p_period_start>p_through_date OR p_through_date-p_period_start>365
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PERIOD_SELECTION_INVALID'); END IF;
 IF NOT public.can_review_fiscal_period(p_branch_id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED'); END IF;
 SELECT organization_id INTO org FROM public.branches WHERE id=p_branch_id AND is_active;
 IF org IS NULL OR NOT private.fiscal_stage_owner(org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED'); END IF;
 PERFORM 1 FROM public.organizations WHERE id=org AND is_active FOR UPDATE NOWAIT;
 IF NOT FOUND OR NOT private.fiscal_stage_owner(org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED'); END IF;
 SELECT array_agg(id ORDER BY id) INTO scope FROM public.branches WHERE organization_id=org;
 IF scope IS NULL OR EXISTS(SELECT 1 FROM unnest(scope)b(id) WHERE NOT public.can_review_fiscal_period(b.id))
 OR NOT private.fiscal_period_preparation_allowed(org,p_through_date,scope,p_period_start)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PERIOD_PREDECESSOR_NOT_READY'); END IF;
 SELECT * INTO latest FROM private.fiscal_period_current_receipt(org);
 IF latest.id IS NULL THEN
  SELECT count(*) FILTER(WHERE first_period_start IS NOT NULL),min(first_period_start) INTO revision_count,earliest
  FROM private.fiscal_period_registry WHERE organization_id=org AND branch_id=ANY(scope);
  IF revision_count<>cardinality(scope) OR earliest IS NULL OR p_period_start>earliest
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FIRST_PERIOD_START_UNVERIFIED'); END IF;
 END IF;
 -- Reopening the owner screen uses a new client request ID; an existing
 -- immutable capture for this exact range must be reused, never duplicated.
 IF EXISTS(SELECT 1 FROM private.fiscal_prospective_capture WHERE organization_id=org AND request_id=p_request_id AND (owner_id<>auth.uid() OR through_date<>p_through_date))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REQUEST_CONFLICT'); END IF;
 SELECT count(*) INTO revision_count FROM private.fiscal_prospective_capture WHERE organization_id=org AND through_date=p_through_date;
 IF revision_count>1 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PERIOD_SELECTION_CONFLICT'); END IF;
 IF revision_count=1 THEN
  SELECT * INTO cap FROM private.fiscal_prospective_capture WHERE organization_id=org AND through_date=p_through_date AND owner_id=auth.uid();
  IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PERIOD_SELECTION_CONFLICT'); END IF;
 ELSE
  capture_result:=private.fiscal_capture_prospective_boundary(org,p_through_date,p_request_id);
  IF capture_result->>'success' IS DISTINCT FROM 'true'
  THEN RETURN jsonb_build_object('success',false,'error',COALESCE(capture_result->>'error','FISCAL_CAPTURE_UNAVAILABLE')); END IF;
  SELECT * INTO cap FROM private.fiscal_prospective_capture WHERE id=(capture_result->>'capture_id')::uuid AND organization_id=org AND owner_id=auth.uid();
 END IF;
 IF cap.id IS NULL OR NOT private.fiscal_capture_current_period_allowed(org,cap.id,scope) THEN RAISE EXCEPTION 'FISCAL_CAPTURE_SCOPE_CHANGED'; END IF;
 SELECT * INTO selected FROM private.fiscal_period_capture_selection WHERE capture_id=cap.id;
 IF FOUND THEN
  IF selected.owner_id<>auth.uid() OR selected.requested_period_start<>p_period_start OR selected.through_date<>p_through_date
  OR selected.previous_receipt_id IS DISTINCT FROM latest.id THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PERIOD_SELECTION_CONFLICT'); END IF;
 ELSE
  -- A previously created capture cannot be given newly observed historical
  -- pins after its actual cutoff. Only an already immutable selection replays.
  IF EXISTS(SELECT 1 FROM jsonb_each(cap.boundaries)x WHERE NOT COALESCE(pg_input_is_valid(x.value->>'cutoff_at','timestamp with time zone'),false)
     OR (x.value->>'cutoff_at')::timestamptz<=statement_timestamp())
  THEN RAISE EXCEPTION 'FISCAL_LIVE_CUTOFF_REQUIRED'; END IF;
  IF p_period_start<p_through_date THEN
   observed:=private.fiscal_inspect_saved_close_evidence(org,p_through_date-1);
   IF observed->>'success' IS DISTINCT FROM 'true' OR jsonb_typeof(observed->'branches') IS DISTINCT FROM 'object'
   THEN RAISE EXCEPTION 'FISCAL_CAPTURE_PRIOR_SOURCE_UNAVAILABLE'; END IF;
   FOREACH branch IN ARRAY scope LOOP
    IF observed->'branches'->branch::text->'revision' IS DISTINCT FROM cap.branch_revisions->branch::text
     OR jsonb_typeof(observed->'branches'->branch::text->'sources') IS DISTINCT FROM 'array'
    THEN RAISE EXCEPTION 'FISCAL_CAPTURE_PRIOR_SOURCE_CHANGED'; END IF;
    FOR source_row IN SELECT x.value FROM jsonb_array_elements(observed->'branches'->branch::text->'sources')x(value)
     WHERE x.value->>'blocker' IS NULL AND (x.value->>'business_date')::date BETWEEN p_period_start AND p_through_date-1
     AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements_text(COALESCE(observed->'branches'->branch::text->'duplicate_dates','[]'::jsonb)) dup(date_text) WHERE dup.date_text=x.value->>'business_date') LOOP
     SELECT * INTO c FROM public.daily_closes WHERE id=(source_row->>'id')::uuid AND branch_id=branch AND business_date=(source_row->>'business_date')::date AND status='closed' FOR SHARE;
     IF NOT FOUND OR md5(to_jsonb(c)::text) IS DISTINCT FROM source_row->>'digest' THEN RAISE EXCEPTION 'FISCAL_CAPTURE_PRIOR_SOURCE_CHANGED'; END IF;
     IF c.report_snapshot->>'success' IS DISTINCT FROM 'true' THEN CONTINUE; END IF;
     SELECT * INTO pin FROM private.fiscal_prospective_old_daily_close_pin WHERE capture_id=cap.id AND branch_id=branch AND business_date=c.business_date;
     IF FOUND AND (pin.daily_close_id IS DISTINCT FROM c.id OR pin.source_digest IS DISTINCT FROM source_row->>'digest' OR pin.report_snapshot IS DISTINCT FROM c.report_snapshot)
     THEN RAISE EXCEPTION 'FISCAL_CAPTURE_PRIOR_SOURCE_CHANGED'; END IF;
     INSERT INTO private.fiscal_prospective_old_daily_close_pin(capture_id,branch_id,business_date,daily_close_id,source_digest,report_snapshot)
      VALUES(cap.id,branch,c.business_date,c.id,source_row->>'digest',c.report_snapshot) ON CONFLICT(capture_id,branch_id,business_date) DO NOTHING;
    END LOOP;
   END LOOP;
  END IF;
  IF EXISTS(SELECT 1 FROM private.fiscal_prospective_old_daily_close_pin p WHERE p.capture_id=cap.id AND (NOT p.branch_id=ANY(scope) OR p.business_date<p_period_start OR p.business_date>=p_through_date))
  THEN RAISE EXCEPTION 'FISCAL_CAPTURE_PRIOR_SOURCE_CHANGED'; END IF;
  SELECT md5(COALESCE(jsonb_agg(jsonb_build_array(p.branch_id,p.business_date,p.daily_close_id,p.source_digest) ORDER BY p.branch_id,p.business_date),'[]'::jsonb)::text),count(*)
   INTO pin_digest,pinned FROM private.fiscal_prospective_old_daily_close_pin p WHERE p.capture_id=cap.id;
  expected:=cardinality(scope)*(p_through_date-p_period_start);
  IF pinned>expected THEN RAISE EXCEPTION 'FISCAL_CAPTURE_PRIOR_SOURCE_CHANGED'; END IF;
  summary:=jsonb_build_object('branches',cardinality(scope),'expected_prior_days',expected,'pinned_prior_days',pinned,'uncovered_prior_days',expected-pinned,'historical_nonoperation_certified',false);
  INSERT INTO private.fiscal_period_capture_selection(capture_id,owner_id,organization_id,requested_period_start,through_date,previous_receipt_id,pin_digest,summary)
   VALUES(cap.id,auth.uid(),org,p_period_start,p_through_date,latest.id,pin_digest,summary) RETURNING * INTO selected;
 END IF;
 RETURN jsonb_build_object('success',true,'capture_reference',cap.id,'period_start',selected.requested_period_start,'through_date',selected.through_date,
 'captured_at',cap.captured_at,'summary',selected.summary,'pre_cutoff_capture',true,'historically_certified',false,'whole_holdings_assessed',false,
 'ready',false,'owner_confirmation_available',false,'opening_applied',false,'receipt_created',false);
EXCEPTION WHEN lock_not_available THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SOURCE_SCOPE_BUSY');
WHEN OTHERS THEN RAISE LOG 'period preparation SQLSTATE %',SQLSTATE;RETURN jsonb_build_object('success',false,'error',CASE WHEN SQLERRM~'^FISCAL_[A-Z0-9_]{1,100}$' THEN SQLERRM ELSE 'FISCAL_PERIOD_CAPTURE_FAILED' END);
END; $$;

CREATE FUNCTION private.fiscal_owner_period_selection_state(p_branch uuid,p_start date,p_through date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE org uuid;scope uuid[];cap_id uuid;n integer;sel private.fiscal_period_capture_selection%ROWTYPE;selection_digest text;
BEGIN
 IF p_start IS NULL OR p_through IS NULL OR p_start>p_through OR p_through-p_start>365 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PERIOD_SELECTION_INVALID'); END IF;
 IF NOT public.can_review_fiscal_period(p_branch) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED'); END IF;
 SELECT organization_id INTO org FROM public.branches WHERE id=p_branch AND is_active;
 IF org IS NULL OR NOT private.fiscal_stage_owner(org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED'); END IF;
 SELECT array_agg(id ORDER BY id) INTO scope FROM public.branches WHERE organization_id=org;
 IF scope IS NULL OR EXISTS(SELECT 1 FROM unnest(scope)b(id) WHERE NOT public.can_review_fiscal_period(b.id))
 OR NOT private.fiscal_period_preparation_allowed(org,p_through,scope,p_start)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PERIOD_PREDECESSOR_NOT_READY'); END IF;
 SELECT count(*) INTO n FROM private.fiscal_prospective_capture WHERE organization_id=org AND owner_id=auth.uid() AND through_date=p_through;
 IF n<>1 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_CAPTURE_UNAVAILABLE'); END IF;
 SELECT id INTO cap_id FROM private.fiscal_prospective_capture WHERE organization_id=org AND owner_id=auth.uid() AND through_date=p_through;
 IF private.fiscal_period_capture_selection_current(org,cap_id,p_start,p_through,scope) IS NOT TRUE
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PERIOD_SELECTION_MISMATCH'); END IF;
 SELECT * INTO sel FROM private.fiscal_period_capture_selection WHERE capture_id=cap_id;
 selection_digest:=md5(jsonb_build_object('capture',cap_id,'owner',auth.uid(),'scope',scope,'period_start',p_start,'through',p_through,
  'selection_pin_digest',sel.pin_digest,'previous_receipt',sel.previous_receipt_id,'selection_bound',sel.capture_id IS NOT NULL)::text);
 RETURN jsonb_build_object('success',true,'capture_id',cap_id,'selection_digest',selection_digest,'selected_start_bound',sel.capture_id IS NOT NULL);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_owner_period_selection_state(uuid,date,date) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.advance_fiscal_owner_period_source_plan(p_branch_id uuid,p_period_start date,p_through_date date,p_request_id uuid,p_limit integer DEFAULT 10)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE selection jsonb;r jsonb;
BEGIN
 selection:=private.fiscal_owner_period_selection_state(p_branch_id,p_period_start,p_through_date);
 IF selection->>'success' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error',selection->>'error'); END IF;
 r:=public.advance_fiscal_owner_source_plan(p_branch_id,p_through_date,p_request_id,p_limit);
 RETURN r||jsonb_build_object('requested_period_start',p_period_start,'selected_start_bound',selection->'selected_start_bound','historical_range_certified',false);
END; $$;
CREATE FUNCTION public.preview_fiscal_owner_period_opening(p_branch_id uuid,p_period_start date,p_through_date date,p_expected_digest text,p_choices jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE selection jsonb;rechecked jsonb;r jsonb;baseline jsonb;bound_digest text;original_digest text;proposal_digest text;
BEGIN
 IF jsonb_typeof(p_choices) IS DISTINCT FROM 'object' OR octet_length(p_choices::text)>16384
 OR (p_expected_digest IS NULL AND p_choices<>'{}'::jsonb)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_PLAN_INVALID'); END IF;
 selection:=private.fiscal_owner_period_selection_state(p_branch_id,p_period_start,p_through_date);
 IF selection->>'success' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error',selection->>'error'); END IF;
 baseline:=public.preview_fiscal_owner_opening(p_branch_id,p_through_date,NULL,'{}');
 IF baseline->>'success' IS DISTINCT FROM 'true' THEN RETURN baseline; END IF;
 -- The underlying canonical review locks the exact organization and obtains
 -- authoritative revisions. Recheck explicit selected start and predecessor,
 -- bind those and immutable pin digest to the source returned to the owner.
 rechecked:=private.fiscal_owner_period_selection_state(p_branch_id,p_period_start,p_through_date);
 IF rechecked IS DISTINCT FROM selection OR baseline->>'source_digest' IS NULL
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PERIOD_SELECTION_MISMATCH'); END IF;
 original_digest:=baseline->>'source_digest';
 bound_digest:=md5(jsonb_build_object('source',original_digest,'selection',selection->>'selection_digest')::text);
 IF p_expected_digest IS NOT NULL AND p_expected_digest IS DISTINCT FROM bound_digest
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_PLAN_SOURCE_CHANGED'); END IF;
 IF p_expected_digest IS NULL THEN r:=baseline;
 ELSE r:=public.preview_fiscal_owner_opening(p_branch_id,p_through_date,original_digest,p_choices); END IF;
 IF r->>'success' IS DISTINCT FROM 'true' THEN RETURN r; END IF;
 IF r->>'source_digest' IS DISTINCT FROM original_digest THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_PLAN_SOURCE_CHANGED'); END IF;
 IF r->>'proposal_digest' IS NOT NULL THEN
  proposal_digest:=md5(jsonb_build_object('proposal',r->>'proposal_digest','source',bound_digest,'selection',selection->>'selection_digest')::text);
  r:=r||jsonb_build_object('proposal_digest',proposal_digest);
 END IF;
 RETURN r||jsonb_build_object('source_digest',bound_digest,'requested_period_start',p_period_start,'selected_start_bound',selection->'selected_start_bound','historical_range_certified',false);
END; $$;
REVOKE ALL ON FUNCTION public.prepare_fiscal_period_capture(uuid,date,date,uuid),public.advance_fiscal_owner_period_source_plan(uuid,date,date,uuid,integer),public.preview_fiscal_owner_period_opening(uuid,date,date,text,jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.prepare_fiscal_period_capture(uuid,date,date,uuid),public.advance_fiscal_owner_period_source_plan(uuid,date,date,uuid,integer),public.preview_fiscal_owner_period_opening(uuid,date,date,text,jsonb) TO authenticated;
COMMIT;
