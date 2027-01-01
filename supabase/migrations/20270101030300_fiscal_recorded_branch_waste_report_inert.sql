-- Actual branch waste report routes only source-proven receipt-era movement.
-- Existing no-receipt report and historical ordinary behavior remain unchanged.
BEGIN;
ALTER TABLE private.fiscal_product_waste_proof ADD COLUMN recorded_category_name text;
ALTER TABLE private.fiscal_product_waste_proof ADD COLUMN recorded_waste_type text;
-- No backfill: an absent immutable label is unknown, never reconstructed from today's name.
DO $category_snapshot$
DECLARE d text;cfg jsonb;acl jsonb;
 before_insert constant text:=$m$INSERT INTO private.fiscal_product_waste_proof(operation_id,receipt_id,waste_id,branch_id,warehouse_id,product_id,work_date,window_start,window_end,quantity,value,before_quantity,after_quantity,lot_proof,ledger_id,movement_id,ledger_digest,movement_digest,header_digest)
 VALUES(p_operation_id,r.id,wid,b,wh,prod,day,start_at,cutoff,qty,v_value,v_before,v_before-qty,proof,l.id,m.id,hashes->>'ledger',hashes->>'movement',hashes->>'header');$m$;
BEGIN
 SELECT pg_get_functiondef(p.oid),to_jsonb(p.proacl),to_jsonb(p.proconfig) INTO d,acl,cfg FROM pg_proc p
 WHERE p.oid='public.process_fiscal_product_waste_action(uuid,text,text,uuid,uuid,date,text,jsonb)'::regprocedure AND p.prosecdef AND pg_get_userbyid(p.proowner)='postgres';
 IF NOT FOUND OR cardinality(string_to_array(d,before_insert))<>2 THEN RAISE EXCEPTION 'FISCAL_WASTE_AGGREGATE_SOURCE_DRIFT'; END IF;
 d:=replace(d,before_insert,$m$PERFORM 1 FROM public.waste_categories WHERE id=w.waste_category_id FOR SHARE;
 IF NOT FOUND OR w.waste_type IS NULL THEN RAISE EXCEPTION 'FISCAL_WASTE_CATEGORY_SOURCE_UNVERIFIED'; END IF;
 INSERT INTO private.fiscal_product_waste_proof(operation_id,receipt_id,waste_id,branch_id,warehouse_id,product_id,work_date,window_start,window_end,quantity,value,before_quantity,after_quantity,lot_proof,ledger_id,movement_id,ledger_digest,movement_digest,header_digest,recorded_category_name,recorded_waste_type)
 SELECT p_operation_id,r.id,wid,b,wh,prod,day,start_at,cutoff,qty,v_value,v_before,v_before-qty,proof,l.id,m.id,hashes->>'ledger',hashes->>'movement',hashes->>'header',c.name,w.waste_type
 FROM public.waste_categories c WHERE c.id=w.waste_category_id AND NULLIF(btrim(c.name),'') IS NOT NULL;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_WASTE_CATEGORY_SOURCE_UNVERIFIED'; END IF;$m$);
 EXECUTE d;
 IF NOT EXISTS(SELECT 1 FROM pg_proc p WHERE p.oid='public.process_fiscal_product_waste_action(uuid,text,text,uuid,uuid,date,text,jsonb)'::regprocedure AND to_jsonb(p.proacl) IS NOT DISTINCT FROM acl AND to_jsonb(p.proconfig) IS NOT DISTINCT FROM cfg)
 THEN RAISE EXCEPTION 'FISCAL_WASTE_AGGREGATE_ACL_DRIFT'; END IF;
END $category_snapshot$;

CREATE FUNCTION private.fiscal_recorded_branch_waste_report(p_branch uuid,p_from date,p_to date)
RETURNS TABLE(waste_category text,waste_type text,total_quantity numeric,total_cost numeric,entry_count bigint)
LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE;v_start timestamptz;v_end timestamptz;v_n bigint;x record;v_result jsonb;
BEGIN
 SELECT * INTO r FROM private.fiscal_report_receipt_for_branch(p_branch);
 IF r.id IS NULL OR NOT private.fiscal_stage_owner(r.organization_id) OR NOT public.can_review_fiscal_period(p_branch)
 OR NOT public.can_permission('waste.report') OR NOT public.can_permission('inventory.ledger.view')
 OR NOT public.can_permission('inventory.view') OR NOT public.can_permission('warehouses.view') OR NOT public.user_may_access_branch(p_branch)
 OR NOT private.fiscal_report_receipt_scope_valid(p_branch,r.id)
 THEN RAISE EXCEPTION 'FISCAL_WASTE_REPORT_OWNER_SCOPE_REQUIRED'; END IF;
 IF p_from IS NULL OR p_to IS NULL OR p_from<>p_to OR p_from<>r.through_date+1
 THEN RAISE EXCEPTION 'FISCAL_WASTE_REPORT_DATE_RANGE_UNVERIFIED'; END IF;
 IF private.fiscal_old_daily_report_guard(p_branch,r.through_date,NULL)->>'success' IS DISTINCT FROM 'true'
 OR NOT COALESCE(pg_input_is_valid(r.final_boundaries->p_branch::text->>'window_end','timestamp with time zone'),false)
 THEN RAISE EXCEPTION 'FISCAL_WASTE_REPORT_BOUNDARY_UNVERIFIED'; END IF;
 v_start:=(r.final_boundaries->p_branch::text->>'window_end')::timestamptz;
 SELECT count(*),min(f.window_end) INTO v_n,v_end FROM private.fiscal_product_waste_proof f
 WHERE f.receipt_id=r.id AND f.branch_id=p_branch AND f.work_date=p_from;
 IF v_n=0 OR v_n>500 OR v_end<=v_start THEN RAISE EXCEPTION 'FISCAL_WASTE_REPORT_SOURCE_UNVERIFIED'; END IF;
 IF EXISTS(SELECT 1 FROM private.fiscal_product_waste_proof f WHERE f.receipt_id=r.id AND f.branch_id=p_branch AND f.work_date=p_from
 AND (f.window_start<>v_start OR f.window_end<>v_end OR NULLIF(btrim(f.recorded_category_name),'') IS NULL OR f.recorded_waste_type IS NULL))
 OR EXISTS(SELECT 1 FROM public.waste_entries w WHERE w.branch_id=p_branch AND w.status='approved'
 AND w.approved_at>=v_start AND w.approved_at<v_end
 AND NOT EXISTS(SELECT 1 FROM private.fiscal_product_waste_proof f WHERE f.receipt_id=r.id AND f.branch_id=p_branch AND f.work_date=p_from AND f.waste_id=w.id))
 OR EXISTS(SELECT 1 FROM public.inventory_ledger l WHERE l.branch_id=p_branch AND l.reference_type='waste' AND l.created_at>=v_start AND l.created_at<v_end
 AND NOT EXISTS(SELECT 1 FROM private.fiscal_product_waste_proof f WHERE f.receipt_id=r.id AND f.branch_id=p_branch AND f.work_date=p_from AND f.ledger_id=l.id))
 OR EXISTS(SELECT 1 FROM public.inventory_movements m WHERE m.branch_id=p_branch AND m.movement_type='waste' AND m.created_at>=v_start AND m.created_at<v_end
 AND NOT EXISTS(SELECT 1 FROM private.fiscal_product_waste_proof f WHERE f.receipt_id=r.id AND f.branch_id=p_branch AND f.work_date=p_from AND f.movement_id=m.id))
 OR EXISTS(SELECT 1 FROM public.inventory_unit_entries e WHERE e.branch_id=p_branch AND e.reference_type='waste' AND e.created_at>=v_start AND e.created_at<v_end)
 THEN RAISE EXCEPTION 'FISCAL_WASTE_REPORT_SOURCE_UNVERIFIED'; END IF;
 FOR x IN SELECT f.warehouse_id,f.product_id,count(*) n FROM private.fiscal_product_waste_proof f WHERE f.receipt_id=r.id AND f.branch_id=p_branch AND f.work_date=p_from GROUP BY f.warehouse_id,f.product_id LOOP
  v_result:=private.fiscal_recorded_product_waste_movements(r.id,p_branch,x.warehouse_id,x.product_id,p_from);
  IF v_result->>'success' IS DISTINCT FROM 'true' OR v_result->>'recorded_waste_available' IS DISTINCT FROM 'true'
  OR (v_result->>'recorded_waste_documents')::bigint IS DISTINCT FROM x.n
  THEN RAISE EXCEPTION 'FISCAL_WASTE_REPORT_SOURCE_UNVERIFIED'; END IF;
 END LOOP;
 RETURN QUERY SELECT f.recorded_category_name,f.recorded_waste_type,sum(f.quantity),sum(f.value),count(*)
 FROM private.fiscal_product_waste_proof f WHERE f.receipt_id=r.id AND f.branch_id=p_branch AND f.work_date=p_from
 GROUP BY f.recorded_category_name,f.recorded_waste_type ORDER BY sum(f.value) DESC,f.recorded_category_name,f.recorded_waste_type;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_recorded_branch_waste_report(uuid,date,date) FROM PUBLIC,anon,authenticated,service_role;
DO $waste_report_route$
DECLARE d text;acl jsonb;cfg jsonb;anchor constant text:=$m$RETURN QUERY
  WITH scoped AS ($m$;
BEGIN
 SELECT pg_get_functiondef(p.oid),to_jsonb(p.proacl),to_jsonb(p.proconfig) INTO d,acl,cfg FROM pg_proc p
 WHERE p.oid='public.get_waste_report(uuid,date,date)'::regprocedure AND p.prosecdef AND pg_get_userbyid(p.proowner)='postgres';
 IF NOT FOUND OR cardinality(string_to_array(d,anchor))<>2 OR position('user_may_access_branch' IN d)=0 OR position('waste.report' IN d)=0
 THEN RAISE EXCEPTION 'FISCAL_WASTE_AGGREGATE_SOURCE_DRIFT'; END IF;
 EXECUTE replace(d,anchor,$m$IF EXISTS(SELECT 1 FROM private.fiscal_report_receipt_for_branch(p_branch_id) r WHERE r.id IS NOT NULL) THEN
    RETURN QUERY SELECT * FROM private.fiscal_recorded_branch_waste_report(p_branch_id,p_from_date,p_to_date);
    RETURN;
  END IF;
  RETURN QUERY
  WITH scoped AS ($m$);
 IF NOT EXISTS(SELECT 1 FROM pg_proc p WHERE p.oid='public.get_waste_report(uuid,date,date)'::regprocedure AND to_jsonb(p.proacl) IS NOT DISTINCT FROM acl AND to_jsonb(p.proconfig) IS NOT DISTINCT FROM cfg)
 THEN RAISE EXCEPTION 'FISCAL_WASTE_AGGREGATE_ACL_DRIFT'; END IF;
END $waste_report_route$;
COMMIT;
