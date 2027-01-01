-- Owner-only actual saved period-close review; no writer, fiscal seal or opening.
BEGIN;
CREATE FUNCTION public.get_fiscal_owner_saved_period_review(p_branch_id uuid,p_from_date date,p_to_date date)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE org uuid;scope uuid[];today date:=(statement_timestamp() AT TIME ZONE 'Africa/Cairo')::date;v_branch_count integer;inactive_count integer;
 branches_json jsonb;result_rows jsonb;summary jsonb;
BEGIN
 IF NOT public.can_review_fiscal_period(p_branch_id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REVIEW_OWNER_REQUIRED'); END IF;
 IF p_from_date IS NULL OR p_to_date IS NULL OR p_from_date>today OR p_to_date<p_from_date OR p_to_date-p_from_date>365
 OR NOT ((p_from_date=date_trunc('month',p_from_date)::date AND p_to_date=(p_from_date+interval '1 month'-interval '1 day')::date)
   OR (p_from_date=date_trunc('year',p_from_date)::date AND p_to_date=(p_from_date+interval '1 year'-interval '1 day')::date))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REVIEW_PERIOD_INVALID'); END IF;
 SELECT organization_id INTO org FROM public.branches WHERE id=p_branch_id AND is_active;
 IF org IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REVIEW_SCOPE_UNKNOWN'); END IF;
 SELECT array_agg(id ORDER BY id),count(*)::int INTO scope,v_branch_count FROM public.branches WHERE organization_id=org AND is_active;
 IF scope IS NULL OR EXISTS(SELECT 1 FROM unnest(scope) id WHERE NOT public.can_review_fiscal_period(id))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REVIEW_ACTIVE_BRANCH_SCOPE_INCOMPLETE'); END IF;
 IF v_branch_count*(p_to_date-p_from_date+1)>20000 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REVIEW_RANGE_TOO_LARGE'); END IF;
 SELECT count(*)::int INTO inactive_count FROM public.branches WHERE organization_id=org AND is_active IS DISTINCT FROM true;
 SELECT jsonb_agg(jsonb_build_object('branch_id',b.id,'name',b.name) ORDER BY b.name,b.id) INTO branches_json FROM public.branches b WHERE b.id=ANY(scope);
 -- All original rows in exact chosen range. Never infer missing days from a
 -- limited recent event feed, a reconstructed ledger, or current settings.
 WITH source AS MATERIALIZED (
 SELECT c.id,c.branch_id,c.business_date,c.status,c.created_at,c.closed_at,c.report_snapshot AS snapshot,
  CASE WHEN jsonb_typeof(c.report_snapshot->'window_start')='string' AND (c.report_snapshot->>'window_start') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})(pg_input_is_valid(c.report_snapshot->>'window_start','timestamp with time zone'),false)
   THEN (c.report_snapshot->>'window_start')::timestamptz END AS ws,
  CASE WHEN jsonb_typeof(c.report_snapshot->'window_end')='string' AND (c.report_snapshot->>'window_end') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})(pg_input_is_valid(c.report_snapshot->>'window_end','timestamp with time zone'),false)
   THEN (c.report_snapshot->>'window_end')::timestamptz END AS we
 FROM public.daily_closes c WHERE c.branch_id=ANY(scope) AND c.business_date BETWEEN p_from_date AND p_to_date
 ), counted AS (
  SELECT branch_id,business_date,count(*) n,count(*) FILTER(WHERE status='closed') final_n FROM source GROUP BY branch_id,business_date
 ), calendar AS (
  SELECT b.branch_id,(p_from_date+d)::date business_date FROM unnest(scope)b(branch_id) CROSS JOIN generate_series(0,p_to_date-p_from_date)d
 ), evidence AS (
  SELECT cal.branch_id,cal.business_date,COALESCE(ct.n,0) source_rows,
   CASE WHEN ct.n IS NULL AND cal.business_date>=today THEN 'not_elapsed_or_not_saved'
    WHEN ct.n IS NULL THEN 'missing_saved_close'
    WHEN ct.n>1 THEN 'duplicate_saved_close'
    WHEN ct.final_n<>1 THEN 'not_final'
    WHEN s.closed_at IS NULL OR s.snapshot->>'business_day_mode' IS DISTINCT FROM 'fixed_time' OR s.ws IS NULL OR s.we IS NULL THEN 'saved_window_unverified'
    WHEN s.we<=s.ws OR (s.ws AT TIME ZONE 'Africa/Cairo')::date<>cal.business_date
      OR s.closed_at<s.we OR s.created_at<s.ws OR s.closed_at>statement_timestamp() THEN 'saved_window_conflicting'
    ELSE 'recorded_consistent' END source_status,
   CASE WHEN ct.n=1 AND ct.final_n=1 AND jsonb_typeof(s.snapshot->'cash_after_outflows')='number'
     THEN round((s.snapshot->>'cash_after_outflows')::numeric,2) END recorded_cash,
   CASE WHEN ct.n=1 AND ct.final_n=1 AND jsonb_typeof(s.snapshot->'payment_methods')='array' THEN
    (SELECT CASE WHEN count(*) FILTER(WHERE jsonb_typeof(v->'sales_total') IS DISTINCT FROM 'number')>0 THEN NULL
      ELSE round(COALESCE(sum(CASE WHEN jsonb_typeof(v->'sales_total')='number' THEN (v->>'sales_total')::numeric END),0),2) END
      FROM jsonb_array_elements(s.snapshot->'payment_methods') v WHERE v->>'method'='card')
   END recorded_card,
   CASE WHEN ct.n=1 AND ct.final_n=1 AND (s.snapshot->>'currency')~'^[A-Z]{3} cal LEFT JOIN counted ct ON ct.branch_id=cal.branch_id AND ct.business_date=cal.business_date
  LEFT JOIN source s ON s.branch_id=cal.branch_id AND s.business_date=cal.business_date AND ct.n=1
 )
 SELECT COALESCE(jsonb_agg(jsonb_build_object('branch_id',e.branch_id,'business_date',e.business_date,'source_status',e.source_status,'source_rows',e.source_rows,
  'recorded_cash',e.recorded_cash,'recorded_card',e.recorded_card,'recorded_currency',e.recorded_currency) ORDER BY e.business_date DESC,e.branch_id),'[]'::jsonb),
  jsonb_build_object('expected_dates',count(*),'recorded_consistent',count(*) FILTER(WHERE source_status='recorded_consistent'),
   'missing_saved_close',count(*) FILTER(WHERE source_status='missing_saved_close'),
   'not_elapsed_or_not_saved',count(*) FILTER(WHERE source_status='not_elapsed_or_not_saved'),
   'unresolved_saved_dates',count(*) FILTER(WHERE source_status IN('duplicate_saved_close','not_final','saved_window_unverified','saved_window_conflicting')),
   'inactive_branch_count',inactive_count)
 INTO result_rows,summary FROM evidence e;
 RETURN jsonb_build_object('success',true,'period_start',p_from_date,'through_date',p_to_date,'source_class','original_saved_daily_closes',
 'review_only',true,'period_sealed',false,'opening_applied',false,'historically_certified',false,'owner_confirmation_available',false,
 'branches',branches_json,'rows',result_rows,'summary',summary);
END; $$;
REVOKE ALL ON FUNCTION public.get_fiscal_owner_saved_period_review(uuid,date,date) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_fiscal_owner_saved_period_review(uuid,date,date) TO authenticated;
COMMIT;
 AND COALESCE(pg_input_is_valid(c.report_snapshot->>'window_start','timestamp with time zone'),false)
   THEN (c.report_snapshot->>'window_start')::timestamptz END AS ws,
  CASE WHEN jsonb_typeof(c.report_snapshot->'window_end')='string' AND COALESCE(pg_input_is_valid(c.report_snapshot->>'window_end','timestamp with time zone'),false)
   THEN (c.report_snapshot->>'window_end')::timestamptz END AS we
 FROM public.daily_closes c WHERE c.branch_id=ANY(scope) AND c.business_date BETWEEN p_from_date AND p_to_date
 ), counted AS (
  SELECT branch_id,business_date,count(*) n,count(*) FILTER(WHERE status='closed') final_n FROM source GROUP BY branch_id,business_date
 ), calendar AS (
  SELECT b.branch_id,(p_from_date+d)::date business_date FROM unnest(scope)b(branch_id) CROSS JOIN generate_series(0,p_to_date-p_from_date)d
 ), evidence AS (
  SELECT cal.branch_id,cal.business_date,COALESCE(ct.n,0) source_rows,
   CASE WHEN ct.n IS NULL AND cal.business_date>=today THEN 'not_elapsed_or_not_saved'
    WHEN ct.n IS NULL THEN 'missing_saved_close'
    WHEN ct.n>1 THEN 'duplicate_saved_close'
    WHEN ct.final_n<>1 THEN 'not_final'
    WHEN s.closed_at IS NULL OR s.snapshot->>'business_day_mode' IS DISTINCT FROM 'fixed_time' OR s.ws IS NULL OR s.we IS NULL THEN 'saved_window_unverified'
    WHEN s.we<=s.ws OR (s.ws AT TIME ZONE 'Africa/Cairo')::date<>cal.business_date
      OR s.closed_at<s.we OR s.created_at<s.ws OR s.closed_at>statement_timestamp() THEN 'saved_window_conflicting'
    ELSE 'recorded_consistent' END source_status,
   CASE WHEN ct.n=1 AND ct.final_n=1 AND jsonb_typeof(s.snapshot->'cash_after_outflows')='number'
     THEN round((s.snapshot->>'cash_after_outflows')::numeric,2) END recorded_cash,
   CASE WHEN ct.n=1 AND ct.final_n=1 AND jsonb_typeof(s.snapshot->'payment_methods')='array' THEN
    (SELECT CASE WHEN count(*) FILTER(WHERE jsonb_typeof(v->'sales_total') IS DISTINCT FROM 'number')>0 THEN NULL
      ELSE round(COALESCE(sum(CASE WHEN jsonb_typeof(v->'sales_total')='number' THEN (v->>'sales_total')::numeric END),0),2) END
      FROM jsonb_array_elements(s.snapshot->'payment_methods') v WHERE v->>'method'='card')
   END recorded_card
  FROM calendar cal LEFT JOIN counted ct ON ct.branch_id=cal.branch_id AND ct.business_date=cal.business_date
  LEFT JOIN source s ON s.branch_id=cal.branch_id AND s.business_date=cal.business_date AND ct.n=1
 )
 SELECT COALESCE(jsonb_agg(jsonb_build_object('branch_id',e.branch_id,'business_date',e.business_date,'source_status',e.source_status,'source_rows',e.source_rows,
  'recorded_cash',e.recorded_cash,'recorded_card',e.recorded_card) ORDER BY e.business_date DESC,e.branch_id),'[]'::jsonb),
  jsonb_build_object('expected_dates',count(*),'recorded_consistent',count(*) FILTER(WHERE source_status='recorded_consistent'),
   'missing_saved_close',count(*) FILTER(WHERE source_status='missing_saved_close'),
   'not_elapsed_or_not_saved',count(*) FILTER(WHERE source_status='not_elapsed_or_not_saved'),
   'unresolved_saved_dates',count(*) FILTER(WHERE source_status IN('duplicate_saved_close','not_final','saved_window_unverified','saved_window_conflicting')),
   'inactive_branch_count',inactive_count)
 INTO result_rows,summary FROM evidence e;
 RETURN jsonb_build_object('success',true,'period_start',p_from_date,'through_date',p_to_date,'source_class','original_saved_daily_closes',
 'review_only',true,'period_sealed',false,'opening_applied',false,'historically_certified',false,'owner_confirmation_available',false,
 'branches',branches_json,'rows',result_rows,'summary',summary);
END; $$;
REVOKE ALL ON FUNCTION public.get_fiscal_owner_saved_period_review(uuid,date,date) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_fiscal_owner_saved_period_review(uuid,date,date) TO authenticated;
COMMIT;
 AND COALESCE(pg_input_is_valid(c.report_snapshot->>'window_end','timestamp with time zone'),false)
   THEN (c.report_snapshot->>'window_end')::timestamptz END AS we
 FROM public.daily_closes c WHERE c.branch_id=ANY(scope) AND c.business_date BETWEEN p_from_date AND p_to_date
 ), counted AS (
  SELECT branch_id,business_date,count(*) n,count(*) FILTER(WHERE status='closed') final_n FROM source GROUP BY branch_id,business_date
 ), calendar AS (
  SELECT b.branch_id,(p_from_date+d)::date business_date FROM unnest(scope)b(branch_id) CROSS JOIN generate_series(0,p_to_date-p_from_date)d
 ), evidence AS (
  SELECT cal.branch_id,cal.business_date,COALESCE(ct.n,0) source_rows,
   CASE WHEN ct.n IS NULL AND cal.business_date>=today THEN 'not_elapsed_or_not_saved'
    WHEN ct.n IS NULL THEN 'missing_saved_close'
    WHEN ct.n>1 THEN 'duplicate_saved_close'
    WHEN ct.final_n<>1 THEN 'not_final'
    WHEN s.closed_at IS NULL OR s.snapshot->>'business_day_mode' IS DISTINCT FROM 'fixed_time' OR s.ws IS NULL OR s.we IS NULL THEN 'saved_window_unverified'
    WHEN s.we<=s.ws OR (s.ws AT TIME ZONE 'Africa/Cairo')::date<>cal.business_date
      OR s.closed_at<s.we OR s.created_at<s.ws OR s.closed_at>statement_timestamp() THEN 'saved_window_conflicting'
    ELSE 'recorded_consistent' END source_status,
   CASE WHEN ct.n=1 AND ct.final_n=1 AND jsonb_typeof(s.snapshot->'cash_after_outflows')='number'
     THEN round((s.snapshot->>'cash_after_outflows')::numeric,2) END recorded_cash,
   CASE WHEN ct.n=1 AND ct.final_n=1 AND jsonb_typeof(s.snapshot->'payment_methods')='array' THEN
    (SELECT CASE WHEN count(*) FILTER(WHERE jsonb_typeof(v->'sales_total') IS DISTINCT FROM 'number')>0 THEN NULL
      ELSE round(COALESCE(sum(CASE WHEN jsonb_typeof(v->'sales_total')='number' THEN (v->>'sales_total')::numeric END),0),2) END
      FROM jsonb_array_elements(s.snapshot->'payment_methods') v WHERE v->>'method'='card')
   END recorded_card
  FROM calendar cal LEFT JOIN counted ct ON ct.branch_id=cal.branch_id AND ct.business_date=cal.business_date
  LEFT JOIN source s ON s.branch_id=cal.branch_id AND s.business_date=cal.business_date AND ct.n=1
 )
 SELECT COALESCE(jsonb_agg(jsonb_build_object('branch_id',e.branch_id,'business_date',e.business_date,'source_status',e.source_status,'source_rows',e.source_rows,
  'recorded_cash',e.recorded_cash,'recorded_card',e.recorded_card) ORDER BY e.business_date DESC,e.branch_id),'[]'::jsonb),
  jsonb_build_object('expected_dates',count(*),'recorded_consistent',count(*) FILTER(WHERE source_status='recorded_consistent'),
   'missing_saved_close',count(*) FILTER(WHERE source_status='missing_saved_close'),
   'not_elapsed_or_not_saved',count(*) FILTER(WHERE source_status='not_elapsed_or_not_saved'),
   'unresolved_saved_dates',count(*) FILTER(WHERE source_status IN('duplicate_saved_close','not_final','saved_window_unverified','saved_window_conflicting')),
   'inactive_branch_count',inactive_count)
 INTO result_rows,summary FROM evidence e;
 RETURN jsonb_build_object('success',true,'period_start',p_from_date,'through_date',p_to_date,'source_class','original_saved_daily_closes',
 'review_only',true,'period_sealed',false,'opening_applied',false,'historically_certified',false,'owner_confirmation_available',false,
 'branches',branches_json,'rows',result_rows,'summary',summary);
END; $$;
REVOKE ALL ON FUNCTION public.get_fiscal_owner_saved_period_review(uuid,date,date) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_fiscal_owner_saved_period_review(uuid,date,date) TO authenticated;
COMMIT;
 AND COALESCE(pg_input_is_valid(c.report_snapshot->>'window_start','timestamp with time zone'),false)
   THEN (c.report_snapshot->>'window_start')::timestamptz END AS ws,
  CASE WHEN jsonb_typeof(c.report_snapshot->'window_end')='string' AND COALESCE(pg_input_is_valid(c.report_snapshot->>'window_end','timestamp with time zone'),false)
   THEN (c.report_snapshot->>'window_end')::timestamptz END AS we
 FROM public.daily_closes c WHERE c.branch_id=ANY(scope) AND c.business_date BETWEEN p_from_date AND p_to_date
 ), counted AS (
  SELECT branch_id,business_date,count(*) n,count(*) FILTER(WHERE status='closed') final_n FROM source GROUP BY branch_id,business_date
 ), calendar AS (
  SELECT b.branch_id,(p_from_date+d)::date business_date FROM unnest(scope)b(branch_id) CROSS JOIN generate_series(0,p_to_date-p_from_date)d
 ), evidence AS (
  SELECT cal.branch_id,cal.business_date,COALESCE(ct.n,0) source_rows,
   CASE WHEN ct.n IS NULL AND cal.business_date>=today THEN 'not_elapsed_or_not_saved'
    WHEN ct.n IS NULL THEN 'missing_saved_close'
    WHEN ct.n>1 THEN 'duplicate_saved_close'
    WHEN ct.final_n<>1 THEN 'not_final'
    WHEN s.closed_at IS NULL OR s.snapshot->>'business_day_mode' IS DISTINCT FROM 'fixed_time' OR s.ws IS NULL OR s.we IS NULL THEN 'saved_window_unverified'
    WHEN s.we<=s.ws OR (s.ws AT TIME ZONE 'Africa/Cairo')::date<>cal.business_date
      OR s.closed_at<s.we OR s.created_at<s.ws OR s.closed_at>statement_timestamp() THEN 'saved_window_conflicting'
    ELSE 'recorded_consistent' END source_status,
   CASE WHEN ct.n=1 AND ct.final_n=1 AND jsonb_typeof(s.snapshot->'cash_after_outflows')='number'
     THEN round((s.snapshot->>'cash_after_outflows')::numeric,2) END recorded_cash,
   CASE WHEN ct.n=1 AND ct.final_n=1 AND jsonb_typeof(s.snapshot->'payment_methods')='array' THEN
    (SELECT CASE WHEN count(*) FILTER(WHERE jsonb_typeof(v->'sales_total') IS DISTINCT FROM 'number')>0 THEN NULL
      ELSE round(COALESCE(sum(CASE WHEN jsonb_typeof(v->'sales_total')='number' THEN (v->>'sales_total')::numeric END),0),2) END
      FROM jsonb_array_elements(s.snapshot->'payment_methods') v WHERE v->>'method'='card')
   END recorded_card
  FROM calendar cal LEFT JOIN counted ct ON ct.branch_id=cal.branch_id AND ct.business_date=cal.business_date
  LEFT JOIN source s ON s.branch_id=cal.branch_id AND s.business_date=cal.business_date AND ct.n=1
 )
 SELECT COALESCE(jsonb_agg(jsonb_build_object('branch_id',e.branch_id,'business_date',e.business_date,'source_status',e.source_status,'source_rows',e.source_rows,
  'recorded_cash',e.recorded_cash,'recorded_card',e.recorded_card) ORDER BY e.business_date DESC,e.branch_id),'[]'::jsonb),
  jsonb_build_object('expected_dates',count(*),'recorded_consistent',count(*) FILTER(WHERE source_status='recorded_consistent'),
   'missing_saved_close',count(*) FILTER(WHERE source_status='missing_saved_close'),
   'not_elapsed_or_not_saved',count(*) FILTER(WHERE source_status='not_elapsed_or_not_saved'),
   'unresolved_saved_dates',count(*) FILTER(WHERE source_status IN('duplicate_saved_close','not_final','saved_window_unverified','saved_window_conflicting')),
   'inactive_branch_count',inactive_count)
 INTO result_rows,summary FROM evidence e;
 RETURN jsonb_build_object('success',true,'period_start',p_from_date,'through_date',p_to_date,'source_class','original_saved_daily_closes',
 'review_only',true,'period_sealed',false,'opening_applied',false,'historically_certified',false,'owner_confirmation_available',false,
 'branches',branches_json,'rows',result_rows,'summary',summary);
END; $$;
REVOKE ALL ON FUNCTION public.get_fiscal_owner_saved_period_review(uuid,date,date) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_fiscal_owner_saved_period_review(uuid,date,date) TO authenticated;
COMMIT;
 THEN s.snapshot->>'currency' END recorded_currency
  FROM calendar cal LEFT JOIN counted ct ON ct.branch_id=cal.branch_id AND ct.business_date=cal.business_date
  LEFT JOIN source s ON s.branch_id=cal.branch_id AND s.business_date=cal.business_date AND ct.n=1
 )
 SELECT COALESCE(jsonb_agg(jsonb_build_object('branch_id',e.branch_id,'business_date',e.business_date,'source_status',e.source_status,'source_rows',e.source_rows,
  'recorded_cash',e.recorded_cash,'recorded_card',e.recorded_card) ORDER BY e.business_date DESC,e.branch_id),'[]'::jsonb),
  jsonb_build_object('expected_dates',count(*),'recorded_consistent',count(*) FILTER(WHERE source_status='recorded_consistent'),
   'missing_saved_close',count(*) FILTER(WHERE source_status='missing_saved_close'),
   'not_elapsed_or_not_saved',count(*) FILTER(WHERE source_status='not_elapsed_or_not_saved'),
   'unresolved_saved_dates',count(*) FILTER(WHERE source_status IN('duplicate_saved_close','not_final','saved_window_unverified','saved_window_conflicting')),
   'inactive_branch_count',inactive_count)
 INTO result_rows,summary FROM evidence e;
 RETURN jsonb_build_object('success',true,'period_start',p_from_date,'through_date',p_to_date,'source_class','original_saved_daily_closes',
 'review_only',true,'period_sealed',false,'opening_applied',false,'historically_certified',false,'owner_confirmation_available',false,
 'branches',branches_json,'rows',result_rows,'summary',summary);
END; $$;
REVOKE ALL ON FUNCTION public.get_fiscal_owner_saved_period_review(uuid,date,date) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_fiscal_owner_saved_period_review(uuid,date,date) TO authenticated;
COMMIT;
 AND COALESCE(pg_input_is_valid(c.report_snapshot->>'window_start','timestamp with time zone'),false)
   THEN (c.report_snapshot->>'window_start')::timestamptz END AS ws,
  CASE WHEN jsonb_typeof(c.report_snapshot->'window_end')='string' AND COALESCE(pg_input_is_valid(c.report_snapshot->>'window_end','timestamp with time zone'),false)
   THEN (c.report_snapshot->>'window_end')::timestamptz END AS we
 FROM public.daily_closes c WHERE c.branch_id=ANY(scope) AND c.business_date BETWEEN p_from_date AND p_to_date
 ), counted AS (
  SELECT branch_id,business_date,count(*) n,count(*) FILTER(WHERE status='closed') final_n FROM source GROUP BY branch_id,business_date
 ), calendar AS (
  SELECT b.branch_id,(p_from_date+d)::date business_date FROM unnest(scope)b(branch_id) CROSS JOIN generate_series(0,p_to_date-p_from_date)d
 ), evidence AS (
  SELECT cal.branch_id,cal.business_date,COALESCE(ct.n,0) source_rows,
   CASE WHEN ct.n IS NULL AND cal.business_date>=today THEN 'not_elapsed_or_not_saved'
    WHEN ct.n IS NULL THEN 'missing_saved_close'
    WHEN ct.n>1 THEN 'duplicate_saved_close'
    WHEN ct.final_n<>1 THEN 'not_final'
    WHEN s.closed_at IS NULL OR s.snapshot->>'business_day_mode' IS DISTINCT FROM 'fixed_time' OR s.ws IS NULL OR s.we IS NULL THEN 'saved_window_unverified'
    WHEN s.we<=s.ws OR (s.ws AT TIME ZONE 'Africa/Cairo')::date<>cal.business_date
      OR s.closed_at<s.we OR s.created_at<s.ws OR s.closed_at>statement_timestamp() THEN 'saved_window_conflicting'
    ELSE 'recorded_consistent' END source_status,
   CASE WHEN ct.n=1 AND ct.final_n=1 AND jsonb_typeof(s.snapshot->'cash_after_outflows')='number'
     THEN round((s.snapshot->>'cash_after_outflows')::numeric,2) END recorded_cash,
   CASE WHEN ct.n=1 AND ct.final_n=1 AND jsonb_typeof(s.snapshot->'payment_methods')='array' THEN
    (SELECT CASE WHEN count(*) FILTER(WHERE jsonb_typeof(v->'sales_total') IS DISTINCT FROM 'number')>0 THEN NULL
      ELSE round(COALESCE(sum(CASE WHEN jsonb_typeof(v->'sales_total')='number' THEN (v->>'sales_total')::numeric END),0),2) END
      FROM jsonb_array_elements(s.snapshot->'payment_methods') v WHERE v->>'method'='card')
   END recorded_card
  FROM calendar cal LEFT JOIN counted ct ON ct.branch_id=cal.branch_id AND ct.business_date=cal.business_date
  LEFT JOIN source s ON s.branch_id=cal.branch_id AND s.business_date=cal.business_date AND ct.n=1
 )
 SELECT COALESCE(jsonb_agg(jsonb_build_object('branch_id',e.branch_id,'business_date',e.business_date,'source_status',e.source_status,'source_rows',e.source_rows,
  'recorded_cash',e.recorded_cash,'recorded_card',e.recorded_card) ORDER BY e.business_date DESC,e.branch_id),'[]'::jsonb),
  jsonb_build_object('expected_dates',count(*),'recorded_consistent',count(*) FILTER(WHERE source_status='recorded_consistent'),
   'missing_saved_close',count(*) FILTER(WHERE source_status='missing_saved_close'),
   'not_elapsed_or_not_saved',count(*) FILTER(WHERE source_status='not_elapsed_or_not_saved'),
   'unresolved_saved_dates',count(*) FILTER(WHERE source_status IN('duplicate_saved_close','not_final','saved_window_unverified','saved_window_conflicting')),
   'inactive_branch_count',inactive_count)
 INTO result_rows,summary FROM evidence e;
 RETURN jsonb_build_object('success',true,'period_start',p_from_date,'through_date',p_to_date,'source_class','original_saved_daily_closes',
 'review_only',true,'period_sealed',false,'opening_applied',false,'historically_certified',false,'owner_confirmation_available',false,
 'branches',branches_json,'rows',result_rows,'summary',summary);
END; $$;
REVOKE ALL ON FUNCTION public.get_fiscal_owner_saved_period_review(uuid,date,date) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_fiscal_owner_saved_period_review(uuid,date,date) TO authenticated;
COMMIT;
 AND COALESCE(pg_input_is_valid(c.report_snapshot->>'window_end','timestamp with time zone'),false)
   THEN (c.report_snapshot->>'window_end')::timestamptz END AS we
 FROM public.daily_closes c WHERE c.branch_id=ANY(scope) AND c.business_date BETWEEN p_from_date AND p_to_date
 ), counted AS (
  SELECT branch_id,business_date,count(*) n,count(*) FILTER(WHERE status='closed') final_n FROM source GROUP BY branch_id,business_date
 ), calendar AS (
  SELECT b.branch_id,(p_from_date+d)::date business_date FROM unnest(scope)b(branch_id) CROSS JOIN generate_series(0,p_to_date-p_from_date)d
 ), evidence AS (
  SELECT cal.branch_id,cal.business_date,COALESCE(ct.n,0) source_rows,
   CASE WHEN ct.n IS NULL AND cal.business_date>=today THEN 'not_elapsed_or_not_saved'
    WHEN ct.n IS NULL THEN 'missing_saved_close'
    WHEN ct.n>1 THEN 'duplicate_saved_close'
    WHEN ct.final_n<>1 THEN 'not_final'
    WHEN s.closed_at IS NULL OR s.snapshot->>'business_day_mode' IS DISTINCT FROM 'fixed_time' OR s.ws IS NULL OR s.we IS NULL THEN 'saved_window_unverified'
    WHEN s.we<=s.ws OR (s.ws AT TIME ZONE 'Africa/Cairo')::date<>cal.business_date
      OR s.closed_at<s.we OR s.created_at<s.ws OR s.closed_at>statement_timestamp() THEN 'saved_window_conflicting'
    ELSE 'recorded_consistent' END source_status,
   CASE WHEN ct.n=1 AND ct.final_n=1 AND jsonb_typeof(s.snapshot->'cash_after_outflows')='number'
     THEN round((s.snapshot->>'cash_after_outflows')::numeric,2) END recorded_cash,
   CASE WHEN ct.n=1 AND ct.final_n=1 AND jsonb_typeof(s.snapshot->'payment_methods')='array' THEN
    (SELECT CASE WHEN count(*) FILTER(WHERE jsonb_typeof(v->'sales_total') IS DISTINCT FROM 'number')>0 THEN NULL
      ELSE round(COALESCE(sum(CASE WHEN jsonb_typeof(v->'sales_total')='number' THEN (v->>'sales_total')::numeric END),0),2) END
      FROM jsonb_array_elements(s.snapshot->'payment_methods') v WHERE v->>'method'='card')
   END recorded_card
  FROM calendar cal LEFT JOIN counted ct ON ct.branch_id=cal.branch_id AND ct.business_date=cal.business_date
  LEFT JOIN source s ON s.branch_id=cal.branch_id AND s.business_date=cal.business_date AND ct.n=1
 )
 SELECT COALESCE(jsonb_agg(jsonb_build_object('branch_id',e.branch_id,'business_date',e.business_date,'source_status',e.source_status,'source_rows',e.source_rows,
  'recorded_cash',e.recorded_cash,'recorded_card',e.recorded_card) ORDER BY e.business_date DESC,e.branch_id),'[]'::jsonb),
  jsonb_build_object('expected_dates',count(*),'recorded_consistent',count(*) FILTER(WHERE source_status='recorded_consistent'),
   'missing_saved_close',count(*) FILTER(WHERE source_status='missing_saved_close'),
   'not_elapsed_or_not_saved',count(*) FILTER(WHERE source_status='not_elapsed_or_not_saved'),
   'unresolved_saved_dates',count(*) FILTER(WHERE source_status IN('duplicate_saved_close','not_final','saved_window_unverified','saved_window_conflicting')),
   'inactive_branch_count',inactive_count)
 INTO result_rows,summary FROM evidence e;
 RETURN jsonb_build_object('success',true,'period_start',p_from_date,'through_date',p_to_date,'source_class','original_saved_daily_closes',
 'review_only',true,'period_sealed',false,'opening_applied',false,'historically_certified',false,'owner_confirmation_available',false,
 'branches',branches_json,'rows',result_rows,'summary',summary);
END; $$;
REVOKE ALL ON FUNCTION public.get_fiscal_owner_saved_period_review(uuid,date,date) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_fiscal_owner_saved_period_review(uuid,date,date) TO authenticated;
COMMIT;
 AND COALESCE(pg_input_is_valid(c.report_snapshot->>'window_start','timestamp with time zone'),false)
   THEN (c.report_snapshot->>'window_start')::timestamptz END AS ws,
  CASE WHEN jsonb_typeof(c.report_snapshot->'window_end')='string' AND COALESCE(pg_input_is_valid(c.report_snapshot->>'window_end','timestamp with time zone'),false)
   THEN (c.report_snapshot->>'window_end')::timestamptz END AS we
 FROM public.daily_closes c WHERE c.branch_id=ANY(scope) AND c.business_date BETWEEN p_from_date AND p_to_date
 ), counted AS (
  SELECT branch_id,business_date,count(*) n,count(*) FILTER(WHERE status='closed') final_n FROM source GROUP BY branch_id,business_date
 ), calendar AS (
  SELECT b.branch_id,(p_from_date+d)::date business_date FROM unnest(scope)b(branch_id) CROSS JOIN generate_series(0,p_to_date-p_from_date)d
 ), evidence AS (
  SELECT cal.branch_id,cal.business_date,COALESCE(ct.n,0) source_rows,
   CASE WHEN ct.n IS NULL AND cal.business_date>=today THEN 'not_elapsed_or_not_saved'
    WHEN ct.n IS NULL THEN 'missing_saved_close'
    WHEN ct.n>1 THEN 'duplicate_saved_close'
    WHEN ct.final_n<>1 THEN 'not_final'
    WHEN s.closed_at IS NULL OR s.snapshot->>'business_day_mode' IS DISTINCT FROM 'fixed_time' OR s.ws IS NULL OR s.we IS NULL THEN 'saved_window_unverified'
    WHEN s.we<=s.ws OR (s.ws AT TIME ZONE 'Africa/Cairo')::date<>cal.business_date
      OR s.closed_at<s.we OR s.created_at<s.ws OR s.closed_at>statement_timestamp() THEN 'saved_window_conflicting'
    ELSE 'recorded_consistent' END source_status,
   CASE WHEN ct.n=1 AND ct.final_n=1 AND jsonb_typeof(s.snapshot->'cash_after_outflows')='number'
     THEN round((s.snapshot->>'cash_after_outflows')::numeric,2) END recorded_cash,
   CASE WHEN ct.n=1 AND ct.final_n=1 AND jsonb_typeof(s.snapshot->'payment_methods')='array' THEN
    (SELECT CASE WHEN count(*) FILTER(WHERE jsonb_typeof(v->'sales_total') IS DISTINCT FROM 'number')>0 THEN NULL
      ELSE round(COALESCE(sum(CASE WHEN jsonb_typeof(v->'sales_total')='number' THEN (v->>'sales_total')::numeric END),0),2) END
      FROM jsonb_array_elements(s.snapshot->'payment_methods') v WHERE v->>'method'='card')
   END recorded_card
  FROM calendar cal LEFT JOIN counted ct ON ct.branch_id=cal.branch_id AND ct.business_date=cal.business_date
  LEFT JOIN source s ON s.branch_id=cal.branch_id AND s.business_date=cal.business_date AND ct.n=1
 )
 SELECT COALESCE(jsonb_agg(jsonb_build_object('branch_id',e.branch_id,'business_date',e.business_date,'source_status',e.source_status,'source_rows',e.source_rows,
  'recorded_cash',e.recorded_cash,'recorded_card',e.recorded_card) ORDER BY e.business_date DESC,e.branch_id),'[]'::jsonb),
  jsonb_build_object('expected_dates',count(*),'recorded_consistent',count(*) FILTER(WHERE source_status='recorded_consistent'),
   'missing_saved_close',count(*) FILTER(WHERE source_status='missing_saved_close'),
   'not_elapsed_or_not_saved',count(*) FILTER(WHERE source_status='not_elapsed_or_not_saved'),
   'unresolved_saved_dates',count(*) FILTER(WHERE source_status IN('duplicate_saved_close','not_final','saved_window_unverified','saved_window_conflicting')),
   'inactive_branch_count',inactive_count)
 INTO result_rows,summary FROM evidence e;
 RETURN jsonb_build_object('success',true,'period_start',p_from_date,'through_date',p_to_date,'source_class','original_saved_daily_closes',
 'review_only',true,'period_sealed',false,'opening_applied',false,'historically_certified',false,'owner_confirmation_available',false,
 'branches',branches_json,'rows',result_rows,'summary',summary);
END; $$;
REVOKE ALL ON FUNCTION public.get_fiscal_owner_saved_period_review(uuid,date,date) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_fiscal_owner_saved_period_review(uuid,date,date) TO authenticated;
COMMIT;
