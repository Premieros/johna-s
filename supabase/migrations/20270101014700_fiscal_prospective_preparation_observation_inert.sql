-- Private prospective preparation observation only. No read grant, capture,
-- proposal, receipt, writer activation, balance change or public endpoint.
BEGIN;
CREATE FUNCTION private.fiscal_observe_prospective_preparation(p_org uuid,p_through date,p_capture uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE scope uuid[]; b uuid; cap private.fiscal_prospective_capture%ROWTYPE;
 cfg jsonb; prov text; cutoff timestamptz; state_date date; source public.daily_closes%ROWTYPE;
 has_final boolean; ws timestamptz; we timestamptz; row_count bigint;
 rev bigint; v_category text; ev private.fiscal_prospective_opening_evidence%ROWTYPE;
 assessments jsonb; branches jsonb:='{}'::jsonb; shift_open boolean; order_open boolean;
BEGIN
 IF NOT private.fiscal_stage_owner(p_org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED'); END IF;
 IF p_through IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_BOUNDARY_UNKNOWN'); END IF;
 SELECT array_agg(id ORDER BY id) INTO scope FROM public.branches WHERE organization_id=p_org;
 IF scope IS NULL OR cardinality(scope)>64
   OR EXISTS(SELECT 1 FROM public.branches WHERE organization_id=p_org AND is_active IS DISTINCT FROM true)
   OR EXISTS(SELECT 1 FROM unnest(scope) s(id) WHERE NOT public.user_may_access_branch(s.id))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN'); END IF;
 IF p_capture IS NOT NULL THEN
  SELECT * INTO cap FROM private.fiscal_prospective_capture WHERE id=p_capture AND organization_id=p_org
    AND owner_id=auth.uid() AND through_date=p_through;
  IF NOT FOUND OR (SELECT array_agg(key::uuid ORDER BY key::uuid) FROM jsonb_object_keys(cap.boundaries) t(key)) IS DISTINCT FROM scope
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_CAPTURE_UNKNOWN'); END IF;
 END IF;
 FOREACH b IN ARRAY scope LOOP
  SELECT jsonb_build_object('mode',bs.business_day_mode,'start',bs.business_day_start,'end',bs.business_day_end)
  INTO cfg FROM public.branch_settings bs WHERE bs.branch_id=b;
  cutoff:=NULL;prov:='unavailable';
  IF cfg->>'mode'='fixed_time' AND cfg->>'start' IS NOT NULL AND cfg->>'end' IS NOT NULL THEN
   cutoff:=private.business_day_fixed_cutoff(b,p_through);prov:='current_configuration_only';
   IF p_capture IS NOT NULL AND cap.boundaries->b::text->'config'=cfg
    AND COALESCE(pg_input_is_valid(cap.boundaries->b::text->>'cutoff_at','timestamp with time zone'),false)
    AND (cap.boundaries->b::text->>'cutoff_at')::timestamptz=cutoff AND cap.captured_at<cutoff
   THEN prov:='captured_live_configuration'; END IF;
  END IF;
  SELECT s.business_date INTO state_date FROM public.business_day_state s WHERE s.branch_id=b;
  SELECT count(*) INTO row_count FROM public.daily_closes WHERE branch_id=b AND business_date=p_through;
  SELECT * INTO source FROM public.daily_closes WHERE branch_id=b AND business_date=p_through AND status='closed';
  has_final:=false;ws:=NULL;we:=NULL;
  IF row_count=1 AND source.id IS NOT NULL AND source.closed_at IS NOT NULL
    AND COALESCE((source.report_snapshot->>'window_start') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$',false)
    AND COALESCE((source.report_snapshot->>'window_end') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$',false)
    AND COALESCE(pg_input_is_valid(source.report_snapshot->>'window_start','timestamp with time zone'),false)
    AND COALESCE(pg_input_is_valid(source.report_snapshot->>'window_end','timestamp with time zone'),false)
  THEN
   ws:=(source.report_snapshot->>'window_start')::timestamptz;we:=(source.report_snapshot->>'window_end')::timestamptz;
   has_final:=COALESCE(source.report_snapshot->>'business_day_mode'='fixed_time'
    AND ws<we AND (ws AT TIME ZONE 'Africa/Cairo')::date=p_through
    AND we=cutoff AND source.created_at>=we AND source.closed_at>=we
    AND source.closed_at<=statement_timestamp() AND we<=statement_timestamp(),false);
  END IF;
  shift_open:=NULL;order_open:=NULL;
  IF public.can_permission('shifts.view') THEN SELECT EXISTS(SELECT 1 FROM public.shifts WHERE branch_id=b AND status='open') INTO shift_open; END IF;
  IF public.can_permission('pos.view') THEN SELECT EXISTS(SELECT 1 FROM public.orders WHERE branch_id=b AND status IN ('open','held')) INTO order_open; END IF;
  SELECT evidence_revision INTO rev FROM private.fiscal_period_registry WHERE organization_id=p_org AND branch_id=b;
  assessments:='{}'::jsonb;
  FOREACH v_category IN ARRAY ARRAY['cash','card','bank']::text[] LOOP
   SELECT * INTO ev FROM private.fiscal_prospective_opening_evidence e
    WHERE e.capture_id=p_capture AND e.branch_id=b AND e.category=v_category AND e.evidence_revision=rev;
   assessments:=assessments||jsonb_build_object(v_category,CASE WHEN NOT FOUND THEN
     jsonb_build_object('status','not_assessed','historical_amount',NULL,'source_reference',NULL)
    ELSE jsonb_build_object('status',CASE WHEN ev.historical_amount IS NULL THEN 'assessed_missing' ELSE 'assessed_known' END,
     'historical_amount',ev.historical_amount,'source_reference',ev.source_reference) END);
  END LOOP;
  branches:=branches||jsonb_build_object(b::text,jsonb_build_object('branch_id',b,'current_configured_cutoff',cutoff,
   'configuration_provenance',prov,'current_business_date',state_date,'prepared_capture_id',p_capture,'evidence_revision',rev,
   'cutoff_elapsed',CASE WHEN cutoff IS NOT NULL THEN statement_timestamp()>=cutoff END,
   'saved_final_close_observed',has_final,'captured_boundary_matches',has_final AND prov='captured_live_configuration',
   'final_close_id',CASE WHEN has_final THEN source.id END,'final_close_digest',CASE WHEN has_final THEN md5(to_jsonb(source)::text) END,
   'current_open_shift_observed',shift_open,'current_open_order_observed',order_open,'opening_assessments',assessments));
 END LOOP;
 RETURN jsonb_build_object('success',true,'ready',false,'confirmation','disabled','observed_only',true,
  'historically_certified',false,'old_period_changed',false,'operational_holdings_changed',false,
  'organization_id',p_org,'through_date',p_through,'server_observed_at',statement_timestamp(),'branches',branches,
  'blockers',jsonb_build_array('FISCAL_FULL_WRITER_AND_SCHEDULER_FENCE_NOT_READY','FISCAL_TRUSTED_OPENING_MATERIALIZER_NOT_READY',
   'FISCAL_ALL_PENDING_OBLIGATIONS_AND_HOLDINGS_NOT_CERTIFIED','FISCAL_OLD_NEW_REPORT_READ_MODELS_NOT_READY'));
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_observe_prospective_preparation(uuid,date,uuid) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
