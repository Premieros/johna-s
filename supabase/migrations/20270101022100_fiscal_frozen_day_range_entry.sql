-- Receipt-aware day range reports: no skipped dates, guessed historical zero,
-- mixed-period result or live recomputation of a frozen closing.
BEGIN;
CREATE FUNCTION private.fiscal_day_range_record(p_branch uuid,p_day date,p_receipt uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE; c public.daily_closes%ROWTYPE; snap jsonb;
BEGIN
 SELECT * INTO r FROM private.fiscal_report_receipt_for_branch(p_branch);
 IF r.id IS DISTINCT FROM p_receipt OR NOT private.fiscal_report_receipt_scope_valid(p_branch,p_receipt) THEN
  RAISE EXCEPTION 'FISCAL_REPORT_SCOPE_UNVERIFIED'; END IF;
 IF p_day<=r.through_date THEN
  snap:=private.fiscal_old_daily_report_guard(p_branch,p_day,NULL);
 ELSE
  SELECT * INTO c FROM public.daily_closes WHERE branch_id=p_branch AND business_date=p_day AND status='closed';
  IF NOT FOUND OR (SELECT count(*) FROM public.daily_closes WHERE branch_id=p_branch AND business_date=p_day)<>1
  THEN RAISE EXCEPTION 'FISCAL_NEW_DAY_REPORT_SOURCE_UNKNOWN'; END IF;
  snap:=c.report_snapshot||jsonb_build_object('daily_close_status','closed','snapshot',true);
 END IF;
 IF snap->>'success' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'FISCAL_DAY_RANGE_SOURCE_UNVERIFIED'; END IF;
 IF EXISTS(SELECT 1 FROM unnest(ARRAY['gross_sales','discounts','taxes','returns','net_sales','expenses','cash_purchases','cash_after_outflows','invoice_count','shift_count']) k
  WHERE jsonb_typeof(snap->k) IS DISTINCT FROM 'number')
 OR jsonb_typeof(snap->'payment_methods') IS DISTINCT FROM 'array'
 OR EXISTS(SELECT 1 FROM jsonb_array_elements(snap->'payment_methods') m
  WHERE jsonb_typeof(m->'sales_total') IS DISTINCT FROM 'number' OR NULLIF(m->>'method','') IS NULL)
 OR EXISTS(SELECT 1 FROM jsonb_array_elements(snap->'payment_methods') m GROUP BY m->>'method' HAVING count(*)>1)
 THEN RAISE EXCEPTION 'FISCAL_DAY_RANGE_SNAPSHOT_INCOMPLETE'; END IF;
 RETURN snap;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_day_range_record(uuid,date,uuid) FROM PUBLIC,anon,authenticated,service_role;
DO $bind$
DECLARE d text; decl constant text:='  v_rows jsonb := ''[]''::jsonb;';
 anchor constant text:='  WITH days AS (';
 read_marker constant text:='public.get_day_closing_report(p_branch_id,d.business_date) AS report';
BEGIN
 d:=pg_get_functiondef('public.get_day_closing_range_report(uuid,date,date)'::regprocedure);
 IF cardinality(string_to_array(d,decl))<>2 OR cardinality(string_to_array(d,anchor))<>2
 OR cardinality(string_to_array(d,read_marker))<>2 OR position('BRANCH_ACCESS_DENIED' IN d)=0
 OR position('BRANCH_ACCESS_DENIED' IN d)>position(anchor IN d)
 THEN RAISE EXCEPTION 'FISCAL_DAY_RANGE_SOURCE_DRIFT'; END IF;
 d:=replace(d,decl,decl||chr(10)||'  v_receipt private.fiscal_prospective_receipt%ROWTYPE; v_period jsonb; v_date date;');
 d:=replace(d,anchor,$g$  SELECT * INTO v_receipt FROM private.fiscal_report_receipt_for_branch(p_branch_id);
  IF v_receipt.id IS NOT NULL THEN
   IF NOT private.fiscal_report_receipt_scope_valid(p_branch_id,v_receipt.id) THEN RAISE EXCEPTION 'FISCAL_REPORT_SCOPE_UNVERIFIED'; END IF;
   IF v_from IS DISTINCT FROM p_from_date OR v_to IS DISTINCT FROM p_to_date OR v_to-v_from>30
   THEN RAISE EXCEPTION 'FISCAL_DAY_RANGE_EXPLICIT_SCOPE_REQUIRED'; END IF;
   IF v_from<=v_receipt.through_date AND v_to>v_receipt.through_date THEN RAISE EXCEPTION 'FISCAL_PERIOD_CROSS_CUTOFF'; END IF;
   IF v_from>v_receipt.through_date THEN
    v_period:=private.fiscal_prospective_period_treasury_read(v_receipt.organization_id,p_branch_id,v_receipt.id,v_from,v_to);
    IF v_period->>'success' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'FISCAL_NEW_DAY_RANGE_SOURCE_UNVERIFIED'; END IF;
   END IF;
   -- Validate every requested row before existing aggregation can filter or coalesce it.
   FOR v_date IN SELECT x::date FROM generate_series(v_from::timestamp,v_to::timestamp,interval '1 day') x LOOP
    PERFORM private.fiscal_day_range_record(p_branch_id,v_date,v_receipt.id);
   END LOOP;
  END IF;
$g$||anchor);
 d:=replace(d,read_marker,'CASE WHEN v_receipt.id IS NULL THEN public.get_day_closing_report(p_branch_id,d.business_date) ELSE private.fiscal_day_range_record(p_branch_id,d.business_date,v_receipt.id) END AS report');
 EXECUTE d;
END $bind$;
COMMIT;
