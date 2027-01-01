-- Same-calendar workdate may have genuinely finished before midnight.
-- Require the exact existing final pin and actual configured cutoff of every
-- branch; future workdates and any incomplete scope still refuse.
BEGIN;
CREATE FUNCTION private.fiscal_same_day_terminal_scope_elapsed(p_org uuid,p_end date)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT COALESCE(private.fiscal_stage_owner(p_org),false) AND p_end=(statement_timestamp() AT TIME ZONE 'Africa/Cairo')::date
 AND EXISTS(SELECT 1 FROM public.branches WHERE organization_id=p_org AND is_active)
 AND NOT EXISTS(SELECT 1 FROM public.branches b WHERE b.organization_id=p_org AND (NOT b.is_active OR NOT public.user_may_access_branch(b.id)))
 AND (SELECT count(*) FROM private.fiscal_prospective_capture cap
 WHERE cap.organization_id=p_org AND cap.owner_id=auth.uid() AND cap.through_date=p_end
 AND (SELECT array_agg(key::uuid ORDER BY key::uuid) FROM jsonb_object_keys(cap.boundaries) t(key))
   =(SELECT array_agg(id ORDER BY id) FROM public.branches WHERE organization_id=p_org)
 AND NOT EXISTS(SELECT 1 FROM public.branches b WHERE b.organization_id=p_org AND NOT EXISTS(
   SELECT 1 FROM private.fiscal_prospective_old_daily_close_pin pin
   JOIN public.daily_closes c ON c.id=pin.daily_close_id AND c.branch_id=b.id AND c.business_date=p_end AND c.status='closed'
   JOIN private.fiscal_manual_day_close_source src ON src.daily_close_id=c.id AND src.branch_id=b.id AND src.effective_date=p_end
   JOIN public.business_day_state st ON st.branch_id=b.id AND st.business_date=p_end+1 AND st.started_at=src.window_end
   WHERE pin.capture_id=cap.id AND pin.branch_id=b.id AND pin.business_date=p_end
   AND pin.source_digest=md5(to_jsonb(c)::text) AND pin.report_snapshot=c.report_snapshot
   AND src.snapshot_digest=md5(c.report_snapshot::text) AND src.window_end=private.business_day_fixed_cutoff(b.id,p_end)
   AND src.window_end>cap.captured_at AND src.window_end<=statement_timestamp()
   AND c.closed_at>=src.window_end AND c.created_at>=src.window_end
   AND c.closed_at<=statement_timestamp() AND c.created_at<=statement_timestamp()
   AND NOT EXISTS(SELECT 1 FROM public.shifts s WHERE s.branch_id=b.id AND s.status='open')
   AND NOT EXISTS(SELECT 1 FROM public.orders o WHERE o.branch_id=b.id AND o.status IN('open','held'))
  )))=1
$$;
REVOKE ALL ON FUNCTION private.fiscal_same_day_terminal_scope_elapsed(uuid,date) FROM PUBLIC,anon,authenticated,service_role;
DO $bind$
DECLARE d text; anchor constant text:='IF p_end IS NULL OR p_end >= (statement_timestamp() AT TIME ZONE ''Africa/Cairo'')::date THEN';
BEGIN
 d:=pg_get_functiondef('private.fiscal_inspect_saved_close_evidence(uuid,date)'::regprocedure);
 IF cardinality(string_to_array(d,anchor))<>2 THEN RAISE EXCEPTION 'FISCAL_ELAPSED_SOURCE_DRIFT'; END IF;
 EXECUTE replace(d,anchor,'IF p_end IS NULL OR p_end > (statement_timestamp() AT TIME ZONE ''Africa/Cairo'')::date OR
 (p_end=(statement_timestamp() AT TIME ZONE ''Africa/Cairo'')::date AND NOT COALESCE(private.fiscal_same_day_terminal_scope_elapsed(p_org,p_end),false)) THEN');
END $bind$;
COMMIT;
