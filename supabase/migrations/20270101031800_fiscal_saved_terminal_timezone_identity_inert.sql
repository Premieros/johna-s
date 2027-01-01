-- Compare the original typed row in the same UTC serialization; preserve original archive hash.
BEGIN;
CREATE OR REPLACE FUNCTION private.fiscal_late_existing_windows(a private.fiscal_late_observed_archive,p_observed timestamptz)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE b uuid;t private.fiscal_late_observed_close%ROWTYPE;c public.daily_closes%ROWTYPE;
 cfg public.branch_settings%ROWTYPE;st public.business_day_state%ROWTYPE;ws timestamptz;we timestamptz;
 cutoff timestamptz;prior_end timestamptz;digest text;windows jsonb;result jsonb:='[]';bad int;terminal_valid boolean;
 iso constant text:='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$';
BEGIN
 FOREACH b IN ARRAY a.branch_scope LOOP
  cutoff:=NULL;prior_end:=NULL;windows:='[]';bad:=0;terminal_valid:=false;
  SELECT * INTO t FROM private.fiscal_late_observed_close WHERE archive_id=a.id AND branch_id=b AND business_date=a.through_date;
  IF FOUND AND t.source_status='recorded_consistent' AND t.original_row->'report_snapshot'->>'business_day_mode'='fixed_time' AND t.source_digest=md5(t.original_row::text)
   AND COALESCE((t.original_row->'report_snapshot'->>'window_end')~iso,false)
   AND pg_input_is_valid(t.original_row->'report_snapshot'->>'window_end','timestamp with time zone')
   AND EXISTS(SELECT 1 FROM public.daily_closes d WHERE d.id=t.source_id AND d.branch_id=b AND d.business_date=a.through_date AND to_jsonb(d)=to_jsonb(jsonb_populate_record(NULL::public.daily_closes,t.original_row)))
  THEN cutoff:=(t.original_row->'report_snapshot'->>'window_end')::timestamptz;prior_end:=cutoff;terminal_valid:=true; END IF;
  FOR c IN SELECT * FROM public.daily_closes d WHERE d.branch_id=b AND d.business_date>a.through_date AND d.business_date<=(p_observed AT TIME ZONE 'Africa/Cairo')::date ORDER BY d.business_date,d.id LOOP
   IF c.status IS DISTINCT FROM 'closed' OR c.report_snapshot->>'business_day_mode' IS DISTINCT FROM 'fixed_time'
    OR NOT COALESCE((c.report_snapshot->>'window_start')~iso,false) OR NOT COALESCE((c.report_snapshot->>'window_end')~iso,false)
    OR NOT pg_input_is_valid(c.report_snapshot->>'window_start','timestamp with time zone') OR NOT pg_input_is_valid(c.report_snapshot->>'window_end','timestamp with time zone')
    OR c.closed_at IS NULL OR c.created_at IS NULL OR (SELECT count(*) FROM public.daily_closes d WHERE d.branch_id=b AND d.business_date=c.business_date)<>1
   THEN bad:=bad+1;CONTINUE; END IF;
   ws:=(c.report_snapshot->>'window_start')::timestamptz;we:=(c.report_snapshot->>'window_end')::timestamptz;
   IF ws>=we OR (ws AT TIME ZONE 'Africa/Cairo')::date IS DISTINCT FROM c.business_date OR (we AT TIME ZONE 'Africa/Cairo')::date>c.business_date+1
    OR c.closed_at<we OR c.created_at<we OR c.closed_at>p_observed OR we>p_observed OR (prior_end IS NOT NULL AND ws<prior_end)
   THEN bad:=bad+1;CONTINUE; END IF;
   digest:=md5(jsonb_build_array(c.id,md5(to_jsonb(c)::text),ws,we,c.business_date)::text);
   windows:=windows||jsonb_build_array(jsonb_build_object('date',c.business_date,'start',ws,'end',we,'source','saved_daily_close','source_id',c.id,'digest',digest));
   prior_end:=we;
  END LOOP;
  SELECT * INTO st FROM public.business_day_state WHERE branch_id=b;
  SELECT * INTO cfg FROM public.branch_settings WHERE branch_id=b;
  IF st.business_date>a.through_date AND st.started_at IS NOT NULL AND st.started_at<=p_observed
   AND cfg.business_day_mode='fixed_time' AND cfg.updated_at IS NOT NULL AND cfg.updated_at<=st.started_at
   AND st.updated_at<=p_observed AND NOT EXISTS(SELECT 1 FROM public.daily_closes d WHERE d.branch_id=b AND d.business_date=st.business_date AND d.status='closed')
  THEN
   ws:=st.started_at;we:=private.business_day_fixed_cutoff(b,st.business_date);
   IF we IS NOT NULL AND ws<we AND (ws AT TIME ZONE 'Africa/Cairo')::date=st.business_date AND (prior_end IS NULL OR ws>=prior_end)
   THEN
    digest:=md5(jsonb_build_array(to_jsonb(st),md5(to_jsonb(cfg)::text),ws,we)::text);
    windows:=windows||jsonb_build_array(jsonb_build_object('date',st.business_date,'start',ws,'end',we,'source','current_business_day_state','digest',digest));
   ELSE bad:=bad+1; END IF;
  END IF;
  result:=result||jsonb_build_array(jsonb_build_object('branch',b,'terminal_valid',terminal_valid,'cutoff',cutoff,'terminal_digest',CASE WHEN terminal_valid THEN t.source_digest END,
   'invalid_windows',bad,'windows',windows));
 END LOOP;
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_existing_windows(private.fiscal_late_observed_archive,timestamptz) FROM PUBLIC,anon,authenticated,service_role;

COMMIT;
