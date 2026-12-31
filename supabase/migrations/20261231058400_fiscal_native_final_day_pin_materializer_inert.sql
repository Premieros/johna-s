-- Inactive private materializer for actual final daily-close source only.
-- This does not assess treasury holdings, create reporting openings or close a period.
BEGIN;
CREATE FUNCTION private.fiscal_materialize_prospective_final_day_pin(p_org uuid,p_capture uuid,p_revisions jsonb,p_zero_choices jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE cap private.fiscal_prospective_capture%ROWTYPE; c public.daily_closes%ROWTYPE;
 src private.fiscal_manual_day_close_source%ROWTYPE; pin private.fiscal_prospective_old_daily_close_pin%ROWTYPE;
 v_scope uuid[]; v_branch uuid; revisions jsonb; cfg jsonb; cutoff timestamptz; ws timestamptz; we timestamptz;
 manifest jsonb:='{}'::jsonb; choices jsonb; v_kind text; decision jsonb; v_reason text; proposals jsonb;
 shift_ids jsonb; counted jsonb; v_count bigint; v_source_digest text; archived jsonb; new_pins integer:=0;
BEGIN
 IF NOT private.fiscal_stage_owner(p_org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED'); END IF;
 IF p_revisions IS NULL OR jsonb_typeof(p_zero_choices) IS DISTINCT FROM 'object'
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_PIN_SCOPE_UNKNOWN'); END IF;
 PERFORM 1 FROM public.organizations WHERE id=p_org AND is_active FOR UPDATE;
 IF NOT FOUND OR NOT private.fiscal_stage_owner(p_org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED'); END IF;
 SELECT * INTO cap FROM private.fiscal_prospective_capture WHERE id=p_capture AND organization_id=p_org AND owner_id=auth.uid();
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_CAPTURE_UNKNOWN'); END IF;
 SELECT array_agg(id ORDER BY id) INTO v_scope FROM public.branches WHERE organization_id=p_org;
 IF v_scope IS NULL OR EXISTS(SELECT 1 FROM public.branches WHERE organization_id=p_org AND is_active IS DISTINCT FROM true)
 OR EXISTS(SELECT 1 FROM unnest(v_scope) b(id) WHERE NOT public.user_may_access_branch(b.id))
 OR (SELECT array_agg(key::uuid ORDER BY key::uuid) FROM jsonb_object_keys(cap.boundaries) t(key)) IS DISTINCT FROM v_scope
 OR EXISTS(SELECT 1 FROM jsonb_object_keys(p_zero_choices) t(key) WHERE NOT key=ANY(ARRAY(SELECT id::text FROM unnest(v_scope) b(id))))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN'); END IF;
 revisions:=private.fiscal_scope_revisions(p_org,v_scope);
 IF revisions IS NULL OR revisions IS DISTINCT FROM p_revisions
 OR EXISTS(SELECT 1 FROM private.fiscal_period_registry WHERE organization_id=p_org AND sealed_through IS NOT NULL)
 OR EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=p_org)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_PIN_STALE_OR_ALREADY_CONFIRMED'); END IF;
 -- Validate all branches under the common registry/order before writing any pin.
 FOREACH v_branch IN ARRAY v_scope LOOP
  IF (revisions->>v_branch::text)::bigint<=(cap.branch_revisions->>v_branch::text)::bigint
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_REVISION_REQUIRED'); END IF;
  cutoff:=(cap.boundaries->v_branch::text->>'cutoff_at')::timestamptz;
  SELECT jsonb_build_object('mode',bs.business_day_mode,'start',bs.business_day_start,'end',bs.business_day_end)
  INTO cfg FROM public.branch_settings bs WHERE bs.branch_id=v_branch FOR SHARE;
  IF cfg IS DISTINCT FROM cap.boundaries->v_branch::text->'config'
  OR private.business_day_fixed_cutoff(v_branch,cap.through_date) IS DISTINCT FROM cutoff
  OR cutoff<=cap.captured_at OR statement_timestamp()<cutoff
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REAL_CUTOFF_REQUIRED'); END IF;
  PERFORM 1 FROM public.business_day_state WHERE branch_id=v_branch AND business_date=cap.through_date+1 AND started_at=cutoff FOR SHARE;
  IF NOT FOUND OR EXISTS(SELECT 1 FROM public.shifts WHERE branch_id=v_branch AND status='open')
  OR EXISTS(SELECT 1 FROM public.orders WHERE branch_id=v_branch AND status IN('open','held'))
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPEN_WORK_OR_STATE_REQUIRED'); END IF;
  SELECT * INTO c FROM public.daily_closes WHERE branch_id=v_branch AND business_date=cap.through_date FOR SHARE;
  IF NOT FOUND OR c.status IS DISTINCT FROM 'closed' OR c.closed_at IS NULL OR c.created_at<cutoff OR c.closed_at<cutoff
  OR c.closed_at>statement_timestamp() OR c.report_snapshot->>'business_day_mode' IS DISTINCT FROM 'fixed_time'
  OR NOT COALESCE(pg_input_is_valid(c.report_snapshot->>'window_start','timestamp with time zone'),false)
  OR NOT COALESCE(pg_input_is_valid(c.report_snapshot->>'window_end','timestamp with time zone'),false)
  OR (SELECT count(*) FROM public.daily_closes WHERE branch_id=v_branch AND business_date=cap.through_date)<>1
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_CLOSE_REQUIRED'); END IF;
  ws:=(c.report_snapshot->>'window_start')::timestamptz; we:=(c.report_snapshot->>'window_end')::timestamptz;
  IF we IS DISTINCT FROM cutoff OR ws>=we OR (ws AT TIME ZONE 'Africa/Cairo')::date<>cap.through_date
  OR (cap.boundaries->v_branch::text->>'observed_state_start')::timestamptz>ws
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_WINDOW_CONFLICT'); END IF;
  SELECT * INTO src FROM private.fiscal_manual_day_close_source WHERE daily_close_id=c.id AND branch_id=v_branch AND effective_date=cap.through_date;
  IF NOT FOUND OR src.closed_at IS DISTINCT FROM c.closed_at OR src.closed_by IS DISTINCT FROM c.closed_by
  OR src.window_start IS DISTINCT FROM ws OR src.window_end IS DISTINCT FROM we
  OR src.snapshot_digest IS DISTINCT FROM md5(c.report_snapshot::text)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_NATIVE_SOURCE_REQUIRED'); END IF;
  v_source_digest:=md5(to_jsonb(c)::text);
  -- Actual drawer counts and daily cash flows are not physical branch treasury
  -- holdings; card gross movement is not merchant settlement or bank balance.
  IF jsonb_typeof(c.report_snapshot->'shifts') IS DISTINCT FROM 'array'
  OR jsonb_typeof(c.report_snapshot->'cash_after_outflows') IS DISTINCT FROM 'number'
  OR jsonb_typeof(c.report_snapshot->'payment_methods') IS DISTINCT FROM 'array'
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_NATIVE_SOURCE_REQUIRED'); END IF;
  SELECT jsonb_agg(x->>'shift_id' ORDER BY x->>'shift_id') INTO shift_ids FROM jsonb_array_elements(c.report_snapshot->'shifts') x;
  SELECT count(*),jsonb_agg(jsonb_build_object('shift_id',s.shift_id,'source_digest',md5(to_jsonb(s)::text),
   'counted_drawer_cash',s.actual_amount,'expected_drawer_cash',s.expected_amount,'difference',s.difference) ORDER BY s.shift_id)
  INTO v_count,counted FROM private.fiscal_shift_close_source s
  JOIN jsonb_array_elements(c.report_snapshot->'shifts') x ON x->>'shift_id'=s.shift_id::text
  WHERE s.branch_id=v_branch AND s.effective_date=cap.through_date
   AND s.actual_amount=(x->>'actual_amount')::numeric AND s.expected_amount=(x->>'expected_amount')::numeric
   AND s.difference=(x->>'difference')::numeric;
  IF v_count=0 OR v_count<>jsonb_array_length(shift_ids)
   OR (SELECT count(DISTINCT x->>'shift_id') FROM jsonb_array_elements(c.report_snapshot->'shifts') x)<>v_count
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_COUNTED_DRAWER_SOURCE_REQUIRED'); END IF;
  SELECT * INTO pin FROM private.fiscal_prospective_old_daily_close_pin WHERE capture_id=p_capture AND branch_id=v_branch AND business_date=cap.through_date;
  IF FOUND AND (pin.daily_close_id IS DISTINCT FROM c.id OR pin.source_digest IS DISTINCT FROM v_source_digest OR pin.report_snapshot IS DISTINCT FROM c.report_snapshot)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_PIN_CONFLICT'); END IF;
  choices:=COALESCE(p_zero_choices->v_branch::text,'{}'::jsonb);
  IF jsonb_typeof(choices) IS DISTINCT FROM 'object' OR EXISTS(SELECT 1 FROM jsonb_object_keys(choices) k(key) WHERE key NOT IN('cash','card','bank'))
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_CHOICE_INVALID'); END IF;
  proposals:='{}'::jsonb;
  FOREACH v_kind IN ARRAY ARRAY['cash','card','bank']::text[] LOOP
   decision:=choices->v_kind;
   IF decision IS NOT NULL THEN
    v_reason:=NULLIF(btrim(decision->>'reason'),'');
    IF jsonb_typeof(decision) IS DISTINCT FROM 'object'
    OR (SELECT array_agg(key ORDER BY key) FROM jsonb_object_keys(decision) t(key)) IS DISTINCT FROM ARRAY['amount','mode','reason']::text[]
    OR decision->>'mode' IS DISTINCT FROM 'default_zero_unverified'
    OR decision->'amount' IS DISTINCT FROM to_jsonb(0::numeric) OR v_reason IS NULL
    OR EXISTS(SELECT 1 FROM private.fiscal_prospective_opening_evidence e WHERE e.capture_id=p_capture AND e.branch_id=v_branch
       AND e.category=v_kind AND e.historical_amount IS NOT NULL)
    THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_CHOICE_CONFLICT'); END IF;
   END IF;
   -- Explicit owner proposal only; no assessment row is created from absence.
   proposals:=proposals||jsonb_build_object(v_kind,jsonb_build_object('historical_amount',NULL,'assessment_status','not_materialized',
    'proposed_reporting_opening',CASE WHEN decision IS NOT NULL THEN 0::numeric END,
    'proposal_mode',CASE WHEN decision IS NOT NULL THEN 'default_zero_unverified' END,
    'reason',CASE WHEN decision IS NOT NULL THEN v_reason END,'applied',false));
  END LOOP;
  manifest:=manifest||jsonb_build_object(v_branch::text,jsonb_build_object('daily_close_id',c.id,'source_digest',v_source_digest,
   'native_close_source_digest',md5(to_jsonb(src)::text),'business_date',cap.through_date,'window_start',ws,'window_end',we,
   'cash_after_outflows_movement',c.report_snapshot->'cash_after_outflows','counted_drawers',counted,
   'payment_method_movements',c.report_snapshot->'payment_methods','opening_assessments_created',false,
   'opening_proposals',proposals));
 END LOOP;
 IF NOT private.fiscal_stage_owner(p_org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED'); END IF;
 -- Only actual final saved daily report is materialized; no receipt, seal,
 -- opening, payment, inventory, treasury or other holding change.
 FOR v_branch,archived IN SELECT key::uuid,value FROM jsonb_each(manifest) ORDER BY key LOOP
  SELECT * INTO c FROM public.daily_closes WHERE id=(archived->>'daily_close_id')::uuid AND branch_id=v_branch;
  INSERT INTO private.fiscal_prospective_old_daily_close_pin(capture_id,branch_id,business_date,daily_close_id,source_digest,report_snapshot)
  VALUES(p_capture,v_branch,cap.through_date,c.id,archived->>'source_digest',c.report_snapshot)
  ON CONFLICT(capture_id,branch_id,business_date) DO NOTHING;
  IF FOUND THEN new_pins:=new_pins+1; END IF;
 END LOOP;
 RETURN jsonb_build_object('success',true,'ready',false,'historically_certified',false,'partial_materializer',true,
 'capture_id',p_capture,'new_pins',new_pins,'branches',manifest,'owner_confirmation_available',false,
 'opening_assessments_created',false,'receipt_created',false,'operational_holdings_changed',false,
 'blockers',jsonb_build_array('FISCAL_TRUSTED_OPENING_HOLDINGS_MATERIALIZER_NOT_READY','FISCAL_FULL_WRITER_AND_SCHEDULER_FENCE_NOT_READY',
  'FISCAL_ALL_PENDING_OBLIGATIONS_AND_HOLDINGS_NOT_CERTIFIED','FISCAL_HISTORICAL_REPORT_ARCHIVE_INCOMPLETE'));
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_materialize_prospective_final_day_pin(uuid,uuid,jsonb,jsonb) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
