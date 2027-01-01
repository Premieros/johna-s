-- QA-only private prospective reporting boundary. Distinct from certified
-- historical fiscal seal. No writer/read integration, no production grants.
BEGIN;
CREATE FUNCTION private.fiscal_prospective_ready(p_org uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$;

CREATE TABLE private.fiscal_prospective_capture (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 organization_id uuid NOT NULL REFERENCES public.organizations(id),
 request_id uuid NOT NULL,
 owner_id uuid NOT NULL,
 through_date date NOT NULL,
 branch_revisions jsonb NOT NULL CHECK(jsonb_typeof(branch_revisions)='object'),
 boundaries jsonb NOT NULL CHECK(jsonb_typeof(boundaries)='object'),
 captured_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 UNIQUE(organization_id,request_id)
);
CREATE TABLE private.fiscal_prospective_opening_evidence (
 capture_id uuid NOT NULL REFERENCES private.fiscal_prospective_capture(id),
 branch_id uuid NOT NULL REFERENCES public.branches(id),
 category text NOT NULL CHECK(category IN ('cash','card','bank')),
 evidence_revision bigint NOT NULL CHECK(evidence_revision>=0),
 historical_amount numeric(18,2),
 source_reference text,
 CHECK((historical_amount IS NULL AND source_reference IS NULL)
   OR (historical_amount IS NOT NULL AND NULLIF(btrim(source_reference),'') IS NOT NULL)),
 PRIMARY KEY(capture_id,branch_id,category,evidence_revision)
);
CREATE TABLE private.fiscal_prospective_receipt (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 organization_id uuid NOT NULL REFERENCES public.organizations(id),
 capture_id uuid NOT NULL UNIQUE REFERENCES private.fiscal_prospective_capture(id),
 request_id uuid NOT NULL, owner_id uuid NOT NULL,
 through_date date NOT NULL,
 final_revisions jsonb NOT NULL CHECK(jsonb_typeof(final_revisions)='object'),
 final_boundaries jsonb NOT NULL CHECK(jsonb_typeof(final_boundaries)='object'),
 choices jsonb NOT NULL CHECK(jsonb_typeof(choices)='object'),
 reporting_openings jsonb NOT NULL CHECK(jsonb_typeof(reporting_openings)='object'),
 confirmed_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 UNIQUE(organization_id), UNIQUE(organization_id,request_id)
);
ALTER TABLE private.fiscal_prospective_capture ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.fiscal_prospective_opening_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.fiscal_prospective_receipt ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_prospective_capture,private.fiscal_prospective_opening_evidence,private.fiscal_prospective_receipt
 FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_prospective_capture_immutable BEFORE UPDATE OR DELETE ON private.fiscal_prospective_capture
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE TRIGGER fiscal_prospective_evidence_immutable BEFORE UPDATE OR DELETE ON private.fiscal_prospective_opening_evidence
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE TRIGGER fiscal_prospective_receipt_immutable BEFORE UPDATE OR DELETE ON private.fiscal_prospective_receipt
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

-- Called privately before cutoff (in test only). Capture live settings/state,
-- never invent historical config from a later settings row.
CREATE FUNCTION private.fiscal_capture_prospective_boundary(p_org uuid,p_through date,p_request uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE scope uuid[]; revisions jsonb; boundaries jsonb:='{}'::jsonb; b uuid;
 cfg jsonb; cutoff timestamptz; state_date date; start_at timestamptz;
 capture_id uuid; old private.fiscal_prospective_capture%ROWTYPE;
BEGIN
 IF NOT private.fiscal_stage_owner(p_org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED'); END IF;
 IF p_through IS NULL OR p_request IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_BOUNDARY_UNKNOWN'); END IF;
 PERFORM 1 FROM public.organizations WHERE id=p_org AND is_active FOR UPDATE;
 IF NOT FOUND OR NOT private.fiscal_stage_owner(p_org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED'); END IF;
 SELECT array_agg(id ORDER BY id) INTO scope FROM public.branches WHERE organization_id=p_org;
 IF scope IS NULL OR EXISTS(SELECT 1 FROM public.branches WHERE organization_id=p_org AND is_active IS DISTINCT FROM true)
  OR EXISTS(SELECT 1 FROM unnest(scope) s(id) WHERE NOT public.user_may_access_branch(s.id))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN'); END IF;
 revisions:=private.fiscal_scope_revisions(p_org,scope);
 IF revisions IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REGISTRY_REQUIRED'); END IF;
 IF EXISTS(SELECT 1 FROM private.fiscal_period_registry WHERE organization_id=p_org AND sealed_through IS NOT NULL)
  OR EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=p_org)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_FIRST_ONLY'); END IF;
 SELECT * INTO old FROM private.fiscal_prospective_capture WHERE organization_id=p_org AND request_id=p_request;
 IF FOUND THEN
  IF old.owner_id=auth.uid() AND old.through_date=p_through
   AND (SELECT array_agg(key::uuid ORDER BY key::uuid) FROM jsonb_object_keys(old.boundaries) t(key))=scope
  THEN RETURN jsonb_build_object('success',true,'capture_id',old.id,'replay',true); END IF;
  RETURN jsonb_build_object('success',false,'error','FISCAL_REQUEST_CONFLICT');
 END IF;
 FOREACH b IN ARRAY scope LOOP
  SELECT jsonb_build_object('mode',bs.business_day_mode,'start',bs.business_day_start,'end',bs.business_day_end)
   INTO cfg FROM public.branch_settings bs WHERE bs.branch_id=b FOR SHARE;
  SELECT s.business_date,s.started_at INTO state_date,start_at FROM public.business_day_state s WHERE s.branch_id=b FOR SHARE;
  cutoff:=private.business_day_fixed_cutoff(b,p_through);
  IF cfg->>'mode' IS DISTINCT FROM 'fixed_time' OR cfg->>'start' IS NULL OR cfg->>'end' IS NULL
   OR state_date IS DISTINCT FROM p_through OR start_at IS NULL OR start_at>statement_timestamp()
   OR cutoff IS NULL OR cutoff<=statement_timestamp() OR start_at>=cutoff
   OR EXISTS(SELECT 1 FROM public.daily_closes WHERE branch_id=b AND business_date=p_through)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LIVE_CUTOFF_REQUIRED'); END IF;
  boundaries:=boundaries||jsonb_build_object(b::text,jsonb_build_object(
   'config',cfg,'cutoff_at',cutoff,'observed_state_start',start_at));
 END LOOP;
 INSERT INTO private.fiscal_prospective_capture(organization_id,request_id,owner_id,through_date,branch_revisions,boundaries)
 VALUES(p_org,p_request,auth.uid(),p_through,revisions,boundaries) RETURNING id INTO capture_id;
 RETURN jsonb_build_object('success',true,'capture_id',capture_id,'replay',false,'ready',false);
END; $$;

-- Future trusted evidence materializer (absent) must populate assessed source
-- rows. Missing row is not zero. Explicit NULL historical evidence can be
-- owner-selected zero for a NEW reporting opening only, never real holdings.
CREATE FUNCTION private.fiscal_confirm_prospective_boundary(p_org uuid,p_capture uuid,p_request uuid,p_revisions jsonb,p_choices jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE cap private.fiscal_prospective_capture%ROWTYPE; prior private.fiscal_prospective_receipt%ROWTYPE;
 scope uuid[]; revisions jsonb; b uuid; cfg jsonb; cutoff timestamptz;
 close_row public.daily_closes%ROWTYPE; ws timestamptz; we timestamptz;
 kind text; decision jsonb; mode text; reason text; amount numeric;
 ev private.fiscal_prospective_opening_evidence%ROWTYPE;
 branch_openings jsonb; openings jsonb:='{}'::jsonb; final_boundaries jsonb:='{}'::jsonb;
 receipt_id uuid;
BEGIN
 IF NOT private.fiscal_stage_owner(p_org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED'); END IF;
 IF NOT private.fiscal_prospective_ready(p_org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_NOT_READY'); END IF;
 IF p_request IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REQUEST_UNKNOWN'); END IF;
 PERFORM 1 FROM public.organizations WHERE id=p_org AND is_active FOR UPDATE;
 IF NOT FOUND OR NOT private.fiscal_stage_owner(p_org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED'); END IF;
 SELECT * INTO cap FROM private.fiscal_prospective_capture WHERE id=p_capture AND organization_id=p_org AND owner_id=auth.uid();
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_CAPTURE_UNKNOWN'); END IF;
 SELECT array_agg(id ORDER BY id) INTO scope FROM public.branches WHERE organization_id=p_org;
 IF scope IS NULL OR EXISTS(SELECT 1 FROM public.branches WHERE organization_id=p_org AND is_active IS DISTINCT FROM true)
  OR EXISTS(SELECT 1 FROM unnest(scope) s(id) WHERE NOT public.user_may_access_branch(s.id))
  OR (SELECT array_agg(key::uuid ORDER BY key::uuid) FROM jsonb_object_keys(cap.boundaries) t(key)) IS DISTINCT FROM scope
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN'); END IF;
 revisions:=private.fiscal_scope_revisions(p_org,scope);
 IF revisions IS NULL OR NOT private.fiscal_stage_owner(p_org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN'); END IF;
 SELECT * INTO prior FROM private.fiscal_prospective_receipt WHERE organization_id=p_org;
 IF FOUND THEN
  IF prior.capture_id=p_capture AND prior.request_id=p_request AND prior.owner_id=auth.uid()
     AND prior.final_revisions=p_revisions AND prior.choices=p_choices
  THEN RETURN jsonb_build_object('success',true,'receipt_id',prior.id,'replay',true); END IF;
  RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_FIRST_ONLY');
 END IF;
 IF revisions IS DISTINCT FROM p_revisions
  OR EXISTS(SELECT 1 FROM private.fiscal_period_registry WHERE organization_id=p_org AND sealed_through IS NOT NULL)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_STALE_PROPOSAL'); END IF;
 IF jsonb_typeof(p_choices) IS DISTINCT FROM 'object' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_SCOPE_UNKNOWN'); END IF;
 IF (SELECT array_agg(key ORDER BY key) FROM jsonb_object_keys(p_choices) t(key))
     IS DISTINCT FROM (SELECT array_agg(id::text ORDER BY id::text) FROM unnest(scope) s(id))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_SCOPE_UNKNOWN'); END IF;
 FOREACH b IN ARRAY scope LOOP
  IF (revisions->>b::text)::bigint<=(cap.branch_revisions->>b::text)::bigint
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_REVISION_REQUIRED'); END IF;
  cutoff:=(cap.boundaries->b::text->>'cutoff_at')::timestamptz;
  SELECT jsonb_build_object('mode',bs.business_day_mode,'start',bs.business_day_start,'end',bs.business_day_end)
   INTO cfg FROM public.branch_settings bs WHERE bs.branch_id=b FOR SHARE;
  IF cfg IS DISTINCT FROM cap.boundaries->b::text->'config'
   OR private.business_day_fixed_cutoff(b,cap.through_date) IS DISTINCT FROM cutoff
   OR cutoff<=cap.captured_at OR statement_timestamp()<cutoff
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REAL_CUTOFF_REQUIRED'); END IF;
  PERFORM 1 FROM public.business_day_state WHERE branch_id=b AND business_date=cap.through_date+1 AND started_at=cutoff FOR SHARE;
  IF NOT FOUND OR EXISTS(SELECT 1 FROM public.shifts WHERE branch_id=b AND status='open')
   OR EXISTS(SELECT 1 FROM public.orders WHERE branch_id=b AND status IN ('open','held'))
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPEN_WORK_OR_STATE_REQUIRED'); END IF;
  SELECT * INTO close_row FROM public.daily_closes WHERE branch_id=b AND business_date=cap.through_date FOR SHARE;
  IF NOT FOUND OR close_row.status IS DISTINCT FROM 'closed' OR close_row.closed_at IS NULL
   OR close_row.created_at<cutoff OR close_row.closed_at<cutoff OR close_row.closed_at>statement_timestamp()
   OR close_row.report_snapshot->>'business_day_mode' IS DISTINCT FROM 'fixed_time'
   OR NOT COALESCE((close_row.report_snapshot->>'window_start') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$',false)
   OR NOT COALESCE((close_row.report_snapshot->>'window_end') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$',false)
   OR NOT COALESCE(pg_input_is_valid(close_row.report_snapshot->>'window_start','timestamp with time zone'),false)
   OR NOT COALESCE(pg_input_is_valid(close_row.report_snapshot->>'window_end','timestamp with time zone'),false)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_CLOSE_REQUIRED'); END IF;
  ws:=(close_row.report_snapshot->>'window_start')::timestamptz;
  we:=(close_row.report_snapshot->>'window_end')::timestamptz;
  IF we IS DISTINCT FROM cutoff OR ws>=we OR (ws AT TIME ZONE 'Africa/Cairo')::date<>cap.through_date
   OR (SELECT count(*) FROM public.daily_closes WHERE branch_id=b AND business_date=cap.through_date)<>1
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_WINDOW_CONFLICT'); END IF;
  final_boundaries:=final_boundaries||jsonb_build_object(b::text,jsonb_build_object(
   'daily_close_id',close_row.id,'digest',md5(to_jsonb(close_row)::text),'window_start',ws,'window_end',we,'confirmed_new_start',cap.through_date+1));
  IF jsonb_typeof(p_choices->b::text) IS DISTINCT FROM 'object'
   OR (SELECT array_agg(key ORDER BY key) FROM jsonb_object_keys(p_choices->b::text) t(key)) IS DISTINCT FROM ARRAY['bank','card','cash']::text[]
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_SCOPE_UNKNOWN'); END IF;
  branch_openings:='{}'::jsonb;
  FOREACH kind IN ARRAY ARRAY['cash','card','bank']::text[] LOOP
   decision:=p_choices->b::text->kind;mode:=decision->>'mode';reason:=NULLIF(btrim(decision->>'reason'),'');
   IF jsonb_typeof(decision) IS DISTINCT FROM 'object' OR jsonb_typeof(decision->'amount') IS DISTINCT FROM 'number'
    OR (SELECT array_agg(key ORDER BY key) FROM jsonb_object_keys(decision) t(key)) IS DISTINCT FROM ARRAY['amount','mode','reason']::text[]
   THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_CHOICE_INVALID'); END IF;
   amount:=(decision->>'amount')::numeric;
   IF abs(amount)>=10000000000000000 OR amount<>round(amount,2) OR mode IS NULL OR reason IS NULL
   THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_CHOICE_INVALID'); END IF;
   SELECT * INTO ev FROM private.fiscal_prospective_opening_evidence WHERE capture_id=p_capture AND branch_id=b
     AND category=kind AND evidence_revision=(revisions->>b::text)::bigint;
   IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_ASSESSMENT_REQUIRED'); END IF;
   IF NOT (
    (mode='carried_known' AND ev.historical_amount IS NOT NULL AND amount=ev.historical_amount)
    OR (mode='owner_adjusted' AND ev.historical_amount IS NOT NULL AND ev.source_reference IS NOT NULL AND amount<>ev.historical_amount)
    OR (mode='default_zero_unverified' AND ev.historical_amount IS NULL AND amount=0)
   ) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_CHOICE_CONFLICT'); END IF;
   branch_openings:=branch_openings||jsonb_build_object(kind,jsonb_build_object(
    'historical_amount',ev.historical_amount,'historical_source',ev.source_reference,
    'new_reporting_opening',amount,'mode',mode,'reason',reason,'operational_balance_changed',false));
  END LOOP;
  openings:=openings||jsonb_build_object(b::text,branch_openings);
 END LOOP;
 IF NOT private.fiscal_stage_owner(p_org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED'); END IF;
 INSERT INTO private.fiscal_prospective_receipt(organization_id,capture_id,request_id,owner_id,through_date,final_revisions,final_boundaries,choices,reporting_openings)
 VALUES(p_org,p_capture,p_request,auth.uid(),cap.through_date,revisions,final_boundaries,p_choices,openings) RETURNING id INTO receipt_id;
 UPDATE private.fiscal_period_registry SET evidence_revision=evidence_revision+1 WHERE organization_id=p_org AND branch_id=ANY(scope);
 RETURN jsonb_build_object('success',true,'receipt_id',receipt_id,'replay',false,'historically_certified',false);
END; $$;

-- Prospective helper only; no canonical writer currently invokes it.
-- Historical certified sealed_through remains untouched and separately enforced.
CREATE FUNCTION private.fiscal_prospective_assert_open_date(p_org uuid,p_branch uuid,p_date date)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 PERFORM private.fiscal_assert_open_date(p_org,p_branch,p_date);
 IF EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt r WHERE r.organization_id=p_org
   AND r.final_boundaries ? p_branch::text AND p_date<=r.through_date)
 THEN RAISE EXCEPTION 'FISCAL_PROSPECTIVE_PERIOD_FROZEN'; END IF;
END; $$;

-- Pure first-day reporting boundary projection; not a treasury/stock balance.
-- For other dates returns NULL, never adds earlier periods or guesses running balances.
CREATE FUNCTION private.fiscal_prospective_first_opening(p_org uuid,p_branch uuid,p_start date,p_category text)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT reporting_openings->p_branch::text->p_category
 FROM private.fiscal_prospective_receipt WHERE organization_id=p_org
 AND through_date+1=p_start AND private.fiscal_stage_owner(p_org)
 AND public.user_may_access_branch(p_branch)
$$;
REVOKE ALL ON FUNCTION private.fiscal_prospective_ready(uuid),
 private.fiscal_capture_prospective_boundary(uuid,date,uuid),
 private.fiscal_confirm_prospective_boundary(uuid,uuid,uuid,jsonb,jsonb),
 private.fiscal_prospective_assert_open_date(uuid,uuid,date),
 private.fiscal_prospective_first_opening(uuid,uuid,date,text)
 FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
