-- Private inert period-aware saved daily/treasury report selector; no public route, grants or writer activation.
BEGIN;
CREATE TABLE private.fiscal_prospective_old_daily_close_pin(
 capture_id uuid NOT NULL REFERENCES private.fiscal_prospective_capture(id),
 branch_id uuid NOT NULL REFERENCES public.branches(id),
 business_date date NOT NULL,
 daily_close_id uuid NOT NULL REFERENCES public.daily_closes(id),
 source_digest text NOT NULL,
 report_snapshot jsonb NOT NULL CHECK(jsonb_typeof(report_snapshot)='object'),
 captured_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 PRIMARY KEY(capture_id,branch_id,business_date),
 UNIQUE(capture_id,branch_id,daily_close_id)
);
ALTER TABLE private.fiscal_prospective_old_daily_close_pin ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_prospective_old_daily_close_pin FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_prospective_old_daily_close_pin_immutable BEFORE UPDATE OR DELETE ON private.fiscal_prospective_old_daily_close_pin
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

-- Explicit receipt and exact owner/scope required. Earlier historical sources are
-- unavailable unless pinned by the future trusted cutoff materializer. Never
-- query current operational transaction lists to reconstruct old report values.
CREATE FUNCTION private.fiscal_prospective_period_treasury_read(p_org uuid,p_branch uuid,p_receipt uuid,p_from date,p_to date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE; cap private.fiscal_prospective_capture%ROWTYPE;
 c public.daily_closes%ROWTYPE; pin private.fiscal_prospective_old_daily_close_pin%ROWTYPE; scope uuid[];
 old_bound jsonb; old_cutoff timestamptz; ws timestamptz; we timestamptz; prev_end timestamptz;
 d date; expected_id uuid; expected_digest text; origin text; rows jsonb:='[]'::jsonb; projected jsonb;
BEGIN
 IF NOT private.fiscal_stage_owner(p_org) OR NOT public.can_permission('accounting.treasury.transfer')
 OR NOT public.user_may_access_branch(p_branch)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TREASURY_ACCESS_REQUIRED'); END IF;
 SELECT * INTO r FROM private.fiscal_prospective_receipt WHERE id=p_receipt AND organization_id=p_org AND final_boundaries ? p_branch::text;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_RECEIPT_REQUIRED'); END IF;
 SELECT * INTO cap FROM private.fiscal_prospective_capture WHERE id=r.capture_id AND organization_id=p_org
  AND owner_id=r.owner_id AND through_date=r.through_date AND captured_at<=r.confirmed_at;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_CAPTURE_UNVERIFIED'); END IF;
 SELECT array_agg(id ORDER BY id) INTO scope FROM public.branches WHERE organization_id=p_org;
 IF scope IS NULL OR EXISTS(SELECT 1 FROM public.branches WHERE organization_id=p_org AND is_active IS DISTINCT FROM true)
 OR EXISTS(SELECT 1 FROM unnest(scope) s(id) WHERE NOT public.user_may_access_branch(s.id))
 OR (SELECT array_agg(key::uuid ORDER BY key::uuid) FROM jsonb_object_keys(r.final_boundaries) t(key)) IS DISTINCT FROM scope
 OR (SELECT array_agg(key::uuid ORDER BY key::uuid) FROM jsonb_object_keys(cap.boundaries) t(key)) IS DISTINCT FROM scope
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN'); END IF;
 IF p_from IS NULL OR p_to IS NULL OR p_from>p_to OR p_to-p_from>30
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_RANGE_UNSUPPORTED'); END IF;
 IF p_from<=r.through_date AND p_to>r.through_date
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PERIOD_CROSS_CUTOFF','receipt_id',r.id,'through_date',r.through_date,'next_start',r.through_date+1); END IF;
 old_bound:=r.final_boundaries->p_branch::text;
 IF NOT COALESCE(pg_input_is_valid(old_bound->>'window_end','timestamp with time zone'),false)
 OR NOT COALESCE(pg_input_is_valid(old_bound->>'daily_close_id','uuid'),false)
 OR NOT COALESCE(pg_input_is_valid(old_bound->>'confirmed_new_start','date'),false)
 OR (old_bound->>'confirmed_new_start')::date IS DISTINCT FROM r.through_date+1
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ORIGINAL_BOUNDARY_CHANGED'); END IF;
 old_cutoff:=(old_bound->>'window_end')::timestamptz;
 SELECT * INTO c FROM public.daily_closes WHERE id=(old_bound->>'daily_close_id')::uuid AND branch_id=p_branch AND business_date=r.through_date AND status='closed';
 IF NOT FOUND OR (SELECT count(*) FROM public.daily_closes WHERE branch_id=p_branch AND business_date=r.through_date)<>1
 OR md5(to_jsonb(c)::text) IS DISTINCT FROM old_bound->>'digest'
 OR NOT COALESCE(pg_input_is_valid(c.report_snapshot->>'window_end','timestamp with time zone'),false)
 OR (c.report_snapshot->>'window_end')::timestamptz IS DISTINCT FROM old_cutoff
 OR c.closed_at IS NULL OR c.created_at IS NULL OR old_cutoff>r.confirmed_at
 OR c.closed_at<old_cutoff OR c.created_at<old_cutoff OR c.closed_at>r.confirmed_at
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ORIGINAL_BOUNDARY_CHANGED'); END IF;
 IF p_from>r.through_date THEN
  -- Prefix is mandatory: no ad-hoc starting balance from current history.
  IF p_from IS DISTINCT FROM r.through_date+1 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_NEW_PERIOD_OPENING_PREFIX_REQUIRED','next_start',r.through_date+1); END IF;
  projected:=private.fiscal_prospective_treasury_projection(p_org,p_branch,p_to);
  IF projected->>'success' IS DISTINCT FROM 'true' THEN RETURN projected; END IF;
  IF projected->>'receipt_id' IS DISTINCT FROM r.id::text
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_RECEIPT_REQUIRED'); END IF;
  RETURN projected||jsonb_build_object('period_side','new','source_kind','receipt_opening_and_current_period_posted_sources','operational_listing',false);
 END IF;
 d:=p_from;
 WHILE d<=p_to LOOP
  IF d=r.through_date THEN expected_id:=(old_bound->>'daily_close_id')::uuid;expected_digest:=old_bound->>'digest';origin:='terminal_receipt';
  ELSE
   SELECT * INTO pin FROM private.fiscal_prospective_old_daily_close_pin WHERE capture_id=r.capture_id AND branch_id=p_branch AND business_date=d;
   IF NOT FOUND OR pin.captured_at<cap.captured_at OR pin.captured_at>r.confirmed_at
   THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OLD_DAILY_CLOSE_UNPINNED','receipt_id',r.id,'business_date',d,'recorded_report',NULL); END IF;
   expected_id:=pin.daily_close_id;expected_digest:=pin.source_digest;origin:='capture_source_pin';
  END IF;
  SELECT * INTO c FROM public.daily_closes WHERE id=expected_id AND branch_id=p_branch AND business_date=d AND status='closed';
  IF NOT FOUND OR (SELECT count(*) FROM public.daily_closes WHERE branch_id=p_branch AND business_date=d)<>1
  OR md5(to_jsonb(c)::text) IS DISTINCT FROM expected_digest
  OR (origin='capture_source_pin' AND (c.report_snapshot IS DISTINCT FROM pin.report_snapshot OR c.closed_at>pin.captured_at))
  OR c.closed_at IS NULL OR c.created_at IS NULL OR c.report_snapshot->>'business_day_mode' IS DISTINCT FROM 'fixed_time'
  OR NOT COALESCE(pg_input_is_valid(c.report_snapshot->>'window_start','timestamp with time zone'),false)
  OR NOT COALESCE(pg_input_is_valid(c.report_snapshot->>'window_end','timestamp with time zone'),false)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OLD_DAILY_CLOSE_SOURCE_CHANGED','receipt_id',r.id,'business_date',d,'recorded_report',NULL); END IF;
  ws:=(c.report_snapshot->>'window_start')::timestamptz;we:=(c.report_snapshot->>'window_end')::timestamptz;
  IF we<=ws OR (ws AT TIME ZONE 'Africa/Cairo')::date<>d OR (we AT TIME ZONE 'Africa/Cairo')::date>d+1
  OR c.closed_at<we OR c.created_at<we OR c.closed_at>r.confirmed_at OR we>old_cutoff OR (prev_end IS NOT NULL AND ws<prev_end)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OLD_DAILY_CLOSE_WINDOW_UNVERIFIED','receipt_id',r.id,'business_date',d,'recorded_report',NULL); END IF;
  rows:=rows||jsonb_build_array(jsonb_build_object('id',c.id,'business_date',d,'source_origin',origin,'source_digest',expected_digest,'recorded_report',c.report_snapshot));
  prev_end:=we;d:=d+1;
 END LOOP;
 RETURN jsonb_build_object('success',true,'ready',false,'receipt_id',r.id,'period_side','old','source_kind','immutable_saved_daily_close_source',
 'historically_certified',false,'operational_listing',false,'period_start',p_from,'period_end',p_to,'rows',rows,
 'opening',NULL,'movement_totals',NULL,'reporting_ending',NULL);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_prospective_period_treasury_read(uuid,uuid,uuid,date,date) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
