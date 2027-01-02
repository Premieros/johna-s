-- Owner-only late observation of original saved closings. This is NOT a
-- pre-cutoff capture, a fiscal seal, a historical physical holding
-- assessment, or a substitute for the committed all-writer boundary.
BEGIN;
CREATE TABLE private.fiscal_late_observed_archive(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 organization_id uuid NOT NULL REFERENCES public.organizations(id),
 owner_id uuid NOT NULL REFERENCES public.users(id),
 request_id uuid NOT NULL,
 period_start date NOT NULL,through_date date NOT NULL,
 observed_at timestamptz NOT NULL,
 branch_scope uuid[] NOT NULL,
 source_digest text NOT NULL CHECK(source_digest~'^[0-9a-f]{32}$'),
 summary jsonb NOT NULL CHECK(jsonb_typeof(summary)='object'),
 CHECK(through_date>=period_start AND through_date-period_start<=365),
 UNIQUE(organization_id,request_id)
);
CREATE TABLE private.fiscal_late_observed_close(
 archive_id uuid NOT NULL REFERENCES private.fiscal_late_observed_archive(id),
 branch_id uuid NOT NULL REFERENCES public.branches(id),
 business_date date NOT NULL,
 source_status text NOT NULL CHECK(source_status IN('missing','saved_unverified','saved_conflicting','recorded_consistent')),
 source_id uuid,source_digest text,original_row jsonb,
 CHECK((source_status='missing' AND source_id IS NULL AND source_digest IS NULL AND original_row IS NULL)
 OR (source_status<>'missing' AND source_id IS NOT NULL AND source_digest~'^[0-9a-f]{32}$' AND jsonb_typeof(original_row)='object')),
 PRIMARY KEY(archive_id,branch_id,business_date)
);
ALTER TABLE private.fiscal_late_observed_archive ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.fiscal_late_observed_close ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_late_observed_archive,private.fiscal_late_observed_close FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_late_archive_immutable BEFORE UPDATE OR DELETE ON private.fiscal_late_observed_archive FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE TRIGGER fiscal_late_close_immutable BEFORE UPDATE OR DELETE ON private.fiscal_late_observed_close FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

CREATE FUNCTION public.prepare_fiscal_late_observed_archive(p_branch_id uuid,p_period_start date,p_through_date date,p_request_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE v_org uuid;v_scope uuid[];v_now timestamptz:=statement_timestamp();a private.fiscal_late_observed_archive%ROWTYPE;n integer;
BEGIN
 IF NOT public.can_review_fiscal_period(p_branch_id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED'); END IF;
 IF p_period_start IS NULL OR p_through_date IS NULL OR p_request_id IS NULL OR p_through_date<p_period_start
 OR p_through_date-p_period_start>365 OR p_through_date>=(v_now AT TIME ZONE 'Africa/Cairo')::date
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_ARCHIVE_PERIOD_INVALID'); END IF;
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch_id AND is_active;
 IF v_org IS NULL OR NOT private.fiscal_stage_owner(v_org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED'); END IF;
 PERFORM 1 FROM public.organizations WHERE id=v_org AND is_active FOR UPDATE NOWAIT;
 IF NOT FOUND OR NOT public.can_review_fiscal_period(p_branch_id) OR NOT private.fiscal_stage_owner(v_org)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED'); END IF;
 SELECT array_agg(b.id ORDER BY b.id) INTO v_scope FROM public.branches b WHERE b.organization_id=v_org;
 IF v_scope IS NULL OR cardinality(v_scope)>32 OR NOT p_branch_id=ANY(v_scope)
 OR EXISTS(SELECT 1 FROM public.branches b WHERE b.organization_id=v_org AND (NOT b.is_active OR NOT public.can_review_fiscal_period(b.id)))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN'); END IF;
 SELECT * INTO a FROM private.fiscal_late_observed_archive WHERE organization_id=v_org AND request_id=p_request_id;
 IF FOUND THEN
  IF a.owner_id<>auth.uid() OR a.period_start<>p_period_start OR a.through_date<>p_through_date OR a.branch_scope<>v_scope
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REQUEST_CONFLICT'); END IF;
 ELSE
  IF EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=v_org)
  OR EXISTS(SELECT 1 FROM private.fiscal_period_registry WHERE organization_id=v_org AND sealed_through IS NOT NULL)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PERIOD_ALREADY_BOUND'); END IF;
  IF EXISTS(SELECT 1 FROM private.fiscal_prospective_capture WHERE organization_id=v_org AND through_date=p_through_date)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_USE_PRE_CUTOFF_CAPTURE'); END IF;
  -- One consistent statement snapshot. Every existing source row is
  -- locked against mutation while its original row and digest are copied.
  -- A missing row means no saved report observed at this time, never zero.
  WITH saved AS MATERIALIZED (
   SELECT c.id,c.branch_id,c.business_date,c.status,c.created_at,c.closed_at,c.report_snapshot,to_jsonb(c) original_row
   FROM public.daily_closes c WHERE c.branch_id=ANY(v_scope) AND c.business_date BETWEEN p_period_start AND p_through_date
   FOR SHARE NOWAIT
  ), dates AS (SELECT p_period_start+x.n AS business_date FROM generate_series(0,p_through_date-p_period_start) x(n)),
  coords AS (
   SELECT b.id branch_id,d.business_date,s.id source_id,s.status,s.created_at,s.closed_at,s.original_row,
    CASE WHEN pg_input_is_valid(s.report_snapshot->>'window_start','timestamp with time zone') THEN (s.report_snapshot->>'window_start')::timestamptz END ws,
    CASE WHEN pg_input_is_valid(s.report_snapshot->>'window_end','timestamp with time zone') THEN (s.report_snapshot->>'window_end')::timestamptz END we
   FROM unnest(v_scope) b(id) CROSS JOIN dates d LEFT JOIN saved s ON s.branch_id=b.id AND s.business_date=d.business_date
  ), classified AS MATERIALIZED (
   SELECT c.branch_id,c.business_date,c.source_id,c.original_row,md5(c.original_row::text) source_digest,
    CASE WHEN c.source_id IS NULL THEN 'missing'
     WHEN c.status IS DISTINCT FROM 'closed' OR c.ws IS NULL OR c.we IS NULL OR c.closed_at IS NULL OR c.created_at IS NULL THEN 'saved_unverified'
     WHEN c.ws>=c.we OR (c.ws AT TIME ZONE 'Africa/Cairo')::date<>c.business_date OR c.we>v_now OR c.closed_at<c.we OR c.created_at<c.we
       OR c.closed_at>v_now OR c.created_at>v_now THEN 'saved_conflicting'
     ELSE 'recorded_consistent' END source_status
   FROM coords c
  ), manifest AS (
   SELECT md5(jsonb_agg(jsonb_build_array(c.branch_id,c.business_date,c.source_id,c.source_digest,c.source_status) ORDER BY c.branch_id,c.business_date)::text) digest,
   jsonb_build_object('branch_count',cardinality(v_scope),'expected_days',count(*),
    'recorded_consistent',count(*) FILTER(WHERE c.source_status='recorded_consistent'),
    'saved_unverified',count(*) FILTER(WHERE c.source_status='saved_unverified'),
    'saved_conflicting',count(*) FILTER(WHERE c.source_status='saved_conflicting'),
    'missing_saved_close',count(*) FILTER(WHERE c.source_status='missing'),
    'terminal_consistent_branches',count(*) FILTER(WHERE c.source_status='recorded_consistent' AND c.business_date=p_through_date)) stats
   FROM classified c
  ), inserted_archive AS (
   INSERT INTO private.fiscal_late_observed_archive(organization_id,owner_id,request_id,period_start,through_date,observed_at,branch_scope,source_digest,summary)
   SELECT v_org,auth.uid(),p_request_id,p_period_start,p_through_date,v_now,v_scope,m.digest,m.stats FROM manifest m RETURNING *
  ), inserted_pins AS (
   INSERT INTO private.fiscal_late_observed_close(archive_id,branch_id,business_date,source_status,source_id,source_digest,original_row)
   SELECT h.id,c.branch_id,c.business_date,c.source_status,c.source_id,c.source_digest,c.original_row FROM inserted_archive h CROSS JOIN classified c RETURNING archive_id
  )
  SELECT count(*)::int INTO n FROM inserted_pins;
  IF n<>cardinality(v_scope)*(p_through_date-p_period_start+1) THEN RAISE EXCEPTION 'FISCAL_LATE_ARCHIVE_SCOPE_CHANGED'; END IF;
  SELECT * INTO a FROM private.fiscal_late_observed_archive WHERE organization_id=v_org AND request_id=p_request_id;
 END IF;
 -- Deliberate whitelist: no original rows, source IDs, amounts or account
 -- identities leave the private archive through this endpoint.
 RETURN jsonb_build_object('success',true,'archive_class','late_observed_saved_closes','archive_reference',a.id,
  'period_start',a.period_start,'through_date',a.through_date,'observed_at',a.observed_at,'source_digest',a.source_digest,'summary',a.summary,
  'ready',false,'pre_cutoff_capture',false,'historically_certified',false,'archive_complete_certified',false,'whole_holdings_assessed',false,
  'owner_confirmation_available',false,'opening_applied',false,'receipt_created',false);
EXCEPTION WHEN lock_not_available THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SOURCE_SCOPE_BUSY');
WHEN OTHERS THEN
 RAISE LOG 'late observed archive failure SQLSTATE %',SQLSTATE;
 RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_ARCHIVE_FAILED','diagnostic_code',SQLSTATE);
END; $$;
REVOKE ALL ON FUNCTION public.prepare_fiscal_late_observed_archive(uuid,date,date,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.prepare_fiscal_late_observed_archive(uuid,date,date,uuid) TO authenticated;
COMMIT;
