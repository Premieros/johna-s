-- Bind actual report entry paths to an existing prospective receipt only.
-- No receipt creation, live grant, activation, historical rewrite, or posting.
BEGIN;
CREATE FUNCTION private.fiscal_report_receipt_for_branch(p_branch uuid)
RETURNS private.fiscal_prospective_receipt LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT r.* FROM private.fiscal_prospective_receipt r
 JOIN public.branches b ON b.organization_id=r.organization_id WHERE b.id=p_branch
$$;
CREATE FUNCTION private.fiscal_report_receipt_scope_valid(p_branch uuid,p_receipt uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT COALESCE(EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt r
 JOIN private.fiscal_prospective_capture c ON c.id=r.capture_id AND c.organization_id=r.organization_id AND c.owner_id=r.owner_id AND c.through_date=r.through_date
 JOIN public.branches b ON b.organization_id=r.organization_id AND b.id=p_branch AND b.is_active
 WHERE r.id=p_receipt AND r.final_boundaries ? p_branch::text AND public.user_may_access_branch(p_branch) AND auth.uid() IS NOT NULL
 AND NOT EXISTS(SELECT 1 FROM public.branches x WHERE x.organization_id=r.organization_id AND x.is_active IS DISTINCT FROM true)
 AND (SELECT array_agg(x.id ORDER BY x.id) FROM public.branches x WHERE x.organization_id=r.organization_id)
  =(SELECT array_agg(key::uuid ORDER BY key::uuid) FROM jsonb_object_keys(r.final_boundaries) t(key))
 AND (SELECT array_agg(key::uuid ORDER BY key::uuid) FROM jsonb_object_keys(c.boundaries) t(key))
  =(SELECT array_agg(key::uuid ORDER BY key::uuid) FROM jsonb_object_keys(r.final_boundaries) t(key))),false)
$$;
-- Called only after the existing outer report permission checks. Returning
-- NULL means there is no receipt (or this is a current new-period daily row).
CREATE FUNCTION private.fiscal_old_daily_report_guard(p_branch uuid,p_day date,p_close_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE receipt private.fiscal_prospective_receipt%ROWTYPE; cap private.fiscal_prospective_capture%ROWTYPE;
 terminal public.daily_closes%ROWTYPE; record_row public.daily_closes%ROWTYPE; pin private.fiscal_prospective_old_daily_close_pin%ROWTYPE;
 b jsonb; end_at timestamptz; ws timestamptz; we timestamptz; expected_id uuid; expected_digest text;
BEGIN
 SELECT * INTO receipt FROM private.fiscal_report_receipt_for_branch(p_branch);
 IF receipt.id IS NULL THEN RETURN NULL; END IF;
 IF NOT private.fiscal_report_receipt_scope_valid(p_branch,receipt.id) OR p_day IS NULL
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REPORT_SCOPE_UNVERIFIED'); END IF;
 b:=receipt.final_boundaries->p_branch::text;
 IF NOT COALESCE(pg_input_is_valid(b->>'daily_close_id','uuid'),false)
 OR NOT COALESCE(pg_input_is_valid(b->>'window_end','timestamp with time zone'),false)
 OR NOT COALESCE(pg_input_is_valid(b->>'confirmed_new_start','date'),false)
 OR (b->>'confirmed_new_start')::date IS DISTINCT FROM receipt.through_date+1
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ORIGINAL_BOUNDARY_CHANGED'); END IF;
 end_at:=(b->>'window_end')::timestamptz;
 SELECT * INTO terminal FROM public.daily_closes WHERE id=(b->>'daily_close_id')::uuid AND branch_id=p_branch AND business_date=receipt.through_date AND status='closed';
 IF NOT FOUND OR (SELECT count(*) FROM public.daily_closes WHERE branch_id=p_branch AND business_date=receipt.through_date)<>1
 OR md5(to_jsonb(terminal)::text) IS DISTINCT FROM b->>'digest'
 OR NOT COALESCE(pg_input_is_valid(terminal.report_snapshot->>'window_end','timestamp with time zone'),false)
 OR (terminal.report_snapshot->>'window_end')::timestamptz IS DISTINCT FROM end_at
 OR terminal.created_at IS NULL OR terminal.closed_at IS NULL OR terminal.created_at<end_at OR terminal.closed_at<end_at OR terminal.closed_at>receipt.confirmed_at OR end_at>receipt.confirmed_at
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ORIGINAL_BOUNDARY_CHANGED'); END IF;
 IF p_day>receipt.through_date THEN RETURN NULL; END IF;
 IF p_day=receipt.through_date THEN expected_id:=terminal.id;expected_digest:=b->>'digest';
 ELSE
  SELECT * INTO cap FROM private.fiscal_prospective_capture WHERE id=receipt.capture_id;
  SELECT * INTO pin FROM private.fiscal_prospective_old_daily_close_pin WHERE capture_id=receipt.capture_id AND branch_id=p_branch AND business_date=p_day;
  IF NOT FOUND OR pin.captured_at<cap.captured_at OR pin.captured_at>receipt.confirmed_at
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OLD_DAILY_CLOSE_UNPINNED'); END IF;
  expected_id:=pin.daily_close_id;expected_digest:=pin.source_digest;
 END IF;
 IF p_close_id IS NOT NULL AND p_close_id IS DISTINCT FROM expected_id THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OLD_DAILY_CLOSE_SOURCE_CHANGED'); END IF;
 SELECT * INTO record_row FROM public.daily_closes WHERE id=expected_id AND branch_id=p_branch AND business_date=p_day AND status='closed';
 IF NOT FOUND OR (SELECT count(*) FROM public.daily_closes WHERE branch_id=p_branch AND business_date=p_day)<>1
 OR md5(to_jsonb(record_row)::text) IS DISTINCT FROM expected_digest
 OR (p_day<>receipt.through_date AND (record_row.report_snapshot IS DISTINCT FROM pin.report_snapshot OR record_row.closed_at>pin.captured_at))
 OR record_row.report_snapshot->>'success' IS DISTINCT FROM 'true'
 OR record_row.report_snapshot->>'business_day_mode' IS DISTINCT FROM 'fixed_time'
 OR NOT COALESCE(pg_input_is_valid(record_row.report_snapshot->>'window_start','timestamp with time zone'),false)
 OR NOT COALESCE(pg_input_is_valid(record_row.report_snapshot->>'window_end','timestamp with time zone'),false)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OLD_DAILY_CLOSE_SOURCE_CHANGED'); END IF;
 ws:=(record_row.report_snapshot->>'window_start')::timestamptz;we:=(record_row.report_snapshot->>'window_end')::timestamptz;
 IF we<=ws OR (ws AT TIME ZONE 'Africa/Cairo')::date<>p_day OR (we AT TIME ZONE 'Africa/Cairo')::date>p_day+1
 OR record_row.created_at IS NULL OR record_row.closed_at IS NULL OR record_row.created_at<we OR record_row.closed_at<we OR record_row.closed_at>receipt.confirmed_at OR we>end_at
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OLD_DAILY_CLOSE_WINDOW_UNVERIFIED'); END IF;
 RETURN record_row.report_snapshot||jsonb_build_object('success',true,'branch_id',p_branch,'business_date',p_day,
  'daily_close_status','closed','snapshot',true,'active_business_day',false,'fiscal_period_side','old','fiscal_source','immutable_receipt_pin');
END; $$;
CREATE FUNCTION private.fiscal_legacy_treasury_report_guard(p_branch uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE receipt private.fiscal_prospective_receipt%ROWTYPE;
BEGIN
 SELECT * INTO receipt FROM private.fiscal_report_receipt_for_branch(p_branch);
 IF receipt.id IS NULL THEN RETURN NULL; END IF;
 IF NOT private.fiscal_report_receipt_scope_valid(p_branch,receipt.id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REPORT_SCOPE_UNVERIFIED'); END IF;
 RETURN jsonb_build_object('success',false,'error','FISCAL_PERIOD_EXPLICIT_RANGE_REQUIRED','branch_id',p_branch,'through_date',receipt.through_date,'next_start',receipt.through_date+1);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_report_receipt_for_branch(uuid),private.fiscal_report_receipt_scope_valid(uuid,uuid),private.fiscal_old_daily_report_guard(uuid,date,uuid),private.fiscal_legacy_treasury_report_guard(uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Preserve canonical original authorities, ACL/configuration and no-receipt
-- behavior. Old daily read returns before _ensure_business_day_state.
DO $bind$
DECLARE d text; sig text; anchor text; declaration text;
BEGIN
 sig:='public.get_branch_treasury_final_closes(uuid,integer)';
 SELECT pg_get_functiondef(sig::regprocedure) INTO d;
 anchor:='  WITH closed AS (';declaration:='  v_totals jsonb;';
 IF cardinality(string_to_array(d,anchor))<>2 OR cardinality(string_to_array(d,declaration))<>2 OR position('HISTORY_PERMISSION_DENIED' IN d)=0 OR position('HISTORY_PERMISSION_DENIED' IN d)>position(anchor IN d) THEN RAISE EXCEPTION 'FISCAL_TREASURY_REPORT_SOURCE_DRIFT'; END IF;
 d:=replace(d,declaration,declaration||chr(10)||'  v_fiscal_report jsonb;');
 d:=replace(d,anchor,'  v_fiscal_report:=private.fiscal_legacy_treasury_report_guard(p_branch_id);'||chr(10)||'  IF v_fiscal_report IS NOT NULL THEN RETURN v_fiscal_report; END IF;'||chr(10)||anchor);
 EXECUTE d;
 sig:='public.get_branch_treasury_final_close_report(uuid,uuid)';
 SELECT pg_get_functiondef(sig::regprocedure) INTO d;
 anchor:='  RETURN v_close.report_snapshot || jsonb_build_object(';declaration:='DECLARE v_close public.daily_closes%ROWTYPE;';
 IF cardinality(string_to_array(d,anchor))<>2 OR cardinality(string_to_array(d,declaration))<>2 OR position('HISTORY_PERMISSION_DENIED' IN d)=0 OR position('HISTORY_PERMISSION_DENIED' IN d)>position(anchor IN d) THEN RAISE EXCEPTION 'FISCAL_TREASURY_DETAIL_SOURCE_DRIFT'; END IF;
 d:=replace(d,declaration,declaration||chr(10)||'  v_fiscal_report jsonb;');
 d:=replace(d,anchor,'  v_fiscal_report:=private.fiscal_old_daily_report_guard(p_branch_id,v_close.business_date,p_close_id);'||chr(10)||'  IF v_fiscal_report IS NOT NULL THEN RETURN v_fiscal_report; END IF;'||chr(10)||anchor);
 EXECUTE d;
 sig:='public.get_day_closing_report(uuid,date)';
 SELECT pg_get_functiondef(sig::regprocedure) INTO d;
 anchor:='  v_state:=public._ensure_business_day_state(p_branch_id);';declaration:='  v_snapshot jsonb;';
 IF cardinality(string_to_array(d,anchor))<>2 OR cardinality(string_to_array(d,declaration))<>2 OR position('HISTORY_PERMISSION_DENIED' IN d)=0 OR position('HISTORY_PERMISSION_DENIED' IN d)>position(anchor IN d) THEN RAISE EXCEPTION 'FISCAL_DAY_REPORT_SOURCE_DRIFT'; END IF;
 d:=replace(d,declaration,declaration||chr(10)||'  v_fiscal_report jsonb;');
 d:=replace(d,anchor,'  v_fiscal_report:=private.fiscal_old_daily_report_guard(p_branch_id,p_day,NULL);'||chr(10)||'  IF v_fiscal_report IS NOT NULL THEN RETURN v_fiscal_report; END IF;'||chr(10)||anchor);
 EXECUTE d;
END $bind$;
CREATE FUNCTION public.get_fiscal_period_treasury_report(p_branch_id uuid,p_from date,p_to date)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE; raw jsonb; rows jsonb;
BEGIN
 IF NOT public.can_review_fiscal_period(p_branch_id) OR NOT public.can_permission('accounting.treasury.transfer')
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TREASURY_ACCESS_REQUIRED'); END IF;
 SELECT * INTO r FROM private.fiscal_report_receipt_for_branch(p_branch_id);
 IF r.id IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_RECEIPT_REQUIRED'); END IF;
 IF NOT private.fiscal_report_receipt_scope_valid(p_branch_id,r.id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REPORT_SCOPE_UNVERIFIED'); END IF;
 raw:=private.fiscal_prospective_period_treasury_read(r.organization_id,p_branch_id,r.id,p_from,p_to);
 IF raw->>'success' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error',raw->>'error','through_date',r.through_date,'next_start',r.through_date+1); END IF;
 -- Whitelist financial summary columns, keep old raw snapshots private.
 SELECT COALESCE(jsonb_agg(CASE WHEN raw->>'period_side'='old' THEN jsonb_build_object(
  'kind','close','daily_close_id',x->>'id','business_date',x->>'business_date',
  'cash',CASE WHEN jsonb_typeof(x->'recorded_report'->'cash_after_outflows')='number' THEN x->'recorded_report'->'cash_after_outflows' END,
  'card',CASE WHEN (SELECT count(*) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(x->'recorded_report'->'payment_methods')='array' THEN x->'recorded_report'->'payment_methods' ELSE '[]'::jsonb END) m WHERE m->>'method'='card')=1
    THEN (SELECT m->'sales_total' FROM jsonb_array_elements(x->'recorded_report'->'payment_methods') m WHERE m->>'method'='card' AND jsonb_typeof(m->'sales_total')='number') END,
  'bank',NULL)
 ELSE jsonb_build_object('kind',x->>'kind','daily_close_id',CASE WHEN x->>'kind'='close' THEN x->>'id' END,
  'business_date',x->>'business_date','cash',x->'cash_effect','card',x->'card_effect','bank',x->'bank_effect') END ORDER BY ord),'[]')
 INTO rows FROM jsonb_array_elements(raw->'rows') WITH ORDINALITY t(x,ord);
 RETURN jsonb_build_object('success',true,'branch_id',p_branch_id,'through_date',r.through_date,'next_start',r.through_date+1,
  'period_side',raw->>'period_side','period_start',p_from,'period_end',p_to,'rows',rows,
  'reporting_ending',raw->'reporting_ending','physical_balance_verified',false,'historically_certified',false);
END; $$;
REVOKE ALL ON FUNCTION public.get_fiscal_period_treasury_report(uuid,date,date) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_fiscal_period_treasury_report(uuid,date,date) TO authenticated;
COMMIT;
