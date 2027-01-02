-- Actual bounded dashboard read of saved daily closings, not live historical recomputation.
-- New opening/ending reporting balances only through the exact period treasury reader.
BEGIN;
CREATE FUNCTION public.get_fiscal_closed_dashboard_summary(p_branch_id uuid,p_from date,p_to date)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE;raw jsonb;treasury jsonb;rows jsonb;summary jsonb;side text;n integer;
BEGIN
 IF auth.uid() IS NULL OR p_branch_id IS NULL OR NOT public.user_may_access_branch(p_branch_id) OR NOT public.can_permission('reports.financial') OR NOT public.can_review_fiscal_period(p_branch_id)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_DASHBOARD_ACCESS_REQUIRED'); END IF;
 IF p_from IS NULL OR p_to IS NULL OR p_from>p_to OR p_to-p_from>30 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_DASHBOARD_RANGE_UNSUPPORTED'); END IF;
 SELECT * INTO r FROM private.fiscal_receipt_for_branch_date(p_branch_id,p_from);
 IF r.id IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_RECEIPT_REQUIRED'); END IF;
 IF r.id IS DISTINCT FROM (SELECT x.id FROM private.fiscal_receipt_for_branch_date(p_branch_id,p_to)x) OR (p_from<=r.through_date AND p_to>r.through_date)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PERIOD_CROSS_CUTOFF'); END IF;
 side:=CASE WHEN p_to<=r.through_date THEN 'old' ELSE 'new' END;
 IF NOT (CASE WHEN r.period_start IS NOT NULL AND side='old' THEN private.fiscal_receipt_history_scope_valid(p_branch_id,r.id) ELSE private.fiscal_report_receipt_scope_valid(p_branch_id,r.id) END)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REPORT_SCOPE_UNVERIFIED'); END IF;
 BEGIN
  raw:=public.get_day_closing_range_report(p_branch_id,p_from,p_to);
 EXCEPTION WHEN SQLSTATE 'P0001' THEN
  IF SQLERRM IN('FISCAL_NEW_DAY_REPORT_SOURCE_UNKNOWN','FISCAL_DAY_RANGE_SOURCE_UNVERIFIED','FISCAL_DAY_RANGE_SNAPSHOT_INCOMPLETE','FISCAL_NEW_DAY_RANGE_SOURCE_UNVERIFIED','FISCAL_DAY_RANGE_EXPLICIT_SCOPE_REQUIRED','FISCAL_LATE_NEW_OPENING_UNVERIFIED','FISCAL_PERIOD_CROSS_CUTOFF') THEN RETURN jsonb_build_object('success',false,'error',SQLERRM); END IF;
  RETURN jsonb_build_object('success',false,'error','FISCAL_DASHBOARD_SOURCE_UNAVAILABLE');
 END;
 IF jsonb_typeof(raw->'rows') IS DISTINCT FROM 'array' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_DASHBOARD_SAVED_DAYS_REQUIRED'); END IF;
 SELECT count(*)::int,COALESCE(jsonb_agg(jsonb_build_object('business_date',x->'business_date','net_sales',x->'net_sales','invoice_count',x->'invoice_count','discounts',x->'discounts','returns',x->'returns','expenses',x->'expenses','cash_after_outflows',x->'cash_after_outflows') ORDER BY x->>'business_date'),'[]'::jsonb),
 jsonb_build_object('net_sales',sum((x->>'net_sales')::numeric),'invoice_count',sum((x->>'invoice_count')::numeric),'discounts',sum((x->>'discounts')::numeric),'returns',sum((x->>'returns')::numeric),'expenses',sum((x->>'expenses')::numeric),'cash_after_outflows',sum((x->>'cash_after_outflows')::numeric))
 INTO n,rows,summary FROM jsonb_array_elements(raw->'rows')x WHERE x->>'snapshot'='true' AND x->>'business_date' IS NOT NULL AND
 NOT EXISTS(SELECT 1 FROM unnest(ARRAY['net_sales','invoice_count','discounts','returns','expenses','cash_after_outflows']) k WHERE jsonb_typeof(x->k) IS DISTINCT FROM 'number');
 IF n<>p_to-p_from+1 OR n<>jsonb_array_length(raw->'rows') OR EXISTS(SELECT 1 FROM generate_series(p_from::timestamp,p_to::timestamp,interval '1 day')d WHERE (SELECT count(*) FROM jsonb_array_elements(rows)x WHERE x->>'business_date'=d::date::text)<>1)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_DASHBOARD_SAVED_DAYS_REQUIRED'); END IF;
 IF side='new' THEN
  treasury:=public.get_fiscal_period_treasury_report(p_branch_id,p_from,p_to);
  IF treasury->>'success' IS DISTINCT FROM 'true' OR treasury->>'period_side' IS DISTINCT FROM 'new' OR jsonb_typeof(treasury->'reporting_ending') IS DISTINCT FROM 'object' OR EXISTS(SELECT 1 FROM unnest(ARRAY['cash','card','bank']) k WHERE jsonb_typeof(treasury->'reporting_ending'->k) IS DISTINCT FROM 'number')
  THEN RETURN jsonb_build_object('success',false,'error',COALESCE(treasury->>'error','FISCAL_DASHBOARD_NEW_OPENING_UNVERIFIED')); END IF;
 END IF;
 RETURN jsonb_build_object('success',true,'branch_id',p_branch_id,'receipt_id',r.id,'period_side',side,'from_date',p_from,'to_date',p_to,'recorded_closed_days_only',true,'detailed_metrics_available',false,'summary',summary,'rows',rows,'reporting_ending',CASE WHEN side='new' THEN treasury->'reporting_ending' END,'physical_balance_verified',false,'complete_dashboard',false);
END $$;
REVOKE ALL ON FUNCTION public.get_fiscal_closed_dashboard_summary(uuid,date,date) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_fiscal_closed_dashboard_summary(uuid,date,date) TO authenticated;
COMMIT;
