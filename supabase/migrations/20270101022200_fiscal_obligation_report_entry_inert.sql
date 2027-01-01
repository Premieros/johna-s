-- Receipt-aware financial obligation reports. Full candidate census is bound
-- to the receipt, selected proved amounts are never a whole-branch total.
-- No activation, receipt creation, financial posting or production grant.
BEGIN;
ALTER TABLE private.fiscal_prospective_receipt
 ADD COLUMN coverage_id uuid REFERENCES private.fiscal_whole_scope_coverage(id),
 ADD COLUMN coverage_digest text,
 ADD CONSTRAINT fiscal_receipt_coverage_pair CHECK((coverage_id IS NULL AND coverage_digest IS NULL) OR
  (coverage_id IS NOT NULL AND coverage_digest IS NOT NULL AND coverage_digest ~ '^[0-9a-f]{32}$'));
CREATE FUNCTION public.fiscal_legacy_obligation_guard(p_branch_id uuid)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
BEGIN
 -- Preserve existing RLS/authorization for out-of-scope and ordinary callers;
 -- never reveal receipt existence to an actor outside the requested branch.
 IF auth.uid() IS NULL OR p_branch_id IS NULL OR NOT public.user_may_access_branch(p_branch_id) THEN RETURN true; END IF;
 IF EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt r JOIN public.branches b ON b.organization_id=r.organization_id WHERE b.id=p_branch_id)
 THEN RAISE EXCEPTION 'FISCAL_PERIOD_OBLIGATION_REPORT_REQUIRED'; END IF;
 RETURN true;
END; $$;
REVOKE ALL ON FUNCTION public.fiscal_legacy_obligation_guard(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.fiscal_legacy_obligation_guard(uuid) TO authenticated,service_role;
-- Retain original SECURITY INVOKER language, ACL and complete RLS-driven
-- SQL body. No lower privilege query is replaced by a definer search.
DO $bind$
DECLARE sig text; d text; body text; clean text; lang text;
BEGIN
 FOREACH sig IN ARRAY ARRAY['public.get_ar_aging(uuid,date)','public.get_ap_aging(uuid,date)','public.get_aging_summary(uuid,date)'] LOOP
  SELECT pg_get_functiondef(p.oid),p.prosrc,l.lanname INTO d,body,lang FROM pg_proc p JOIN pg_language l ON l.oid=p.prolang WHERE p.oid=sig::regprocedure;
  IF lang<>'sql' OR d IS NULL OR cardinality(string_to_array(d,body))<>2 OR position('p_branch_id' IN body)=0
  THEN RAISE EXCEPTION 'FISCAL_OBLIGATION_READ_SOURCE_DRIFT: %',sig; END IF;
  clean:=regexp_replace(btrim(body,E' \n\r\t'),';$','');
  EXECUTE replace(d,body,chr(10)||'SELECT CASE WHEN public.fiscal_legacy_obligation_guard(p_branch_id) THEN ('||chr(10)||clean||chr(10)||') ELSE NULL::jsonb END;'||chr(10));
 END LOOP;
END $bind$;
CREATE FUNCTION public.get_fiscal_obligation_report(p_branch_id uuid,p_as_of date,p_side text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE; cov private.fiscal_whole_scope_coverage%ROWTYPE;
 m record; v jsonb; proof jsonb; day_side text; sides text[]; side text; v_kind text;
 selected_n integer; known_n integer; projected_n integer; candidate_n bigint; unresolved_n bigint;
 old_due numeric; new_due numeric; new_paid numeric; result jsonb:='{}'::jsonb; due numeric; cutoff jsonb;
BEGIN
 IF auth.uid() IS NULL OR NOT public.user_may_access_branch(p_branch_id) OR NOT public.can_permission('reports.financial')
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OBLIGATION_ACCESS_REQUIRED'); END IF;
 SELECT * INTO r FROM private.fiscal_report_receipt_for_branch(p_branch_id);
 IF r.id IS NULL THEN RETURN jsonb_build_object('success',true,'receipt_exists',false); END IF;
 IF NOT public.can_review_fiscal_period(p_branch_id) OR NOT private.fiscal_report_receipt_scope_valid(p_branch_id,r.id)
 OR p_side NOT IN('ar','ap','both') OR p_as_of IS NULL
 OR (p_side IN('ar','both') AND NOT public.can_permission('customers.view'))
 OR (p_side IN('ap','both') AND NOT public.can_permission('suppliers.view'))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OBLIGATION_OWNER_REQUIRED'); END IF;
 cutoff:=private.fiscal_old_daily_report_guard(p_branch_id,r.through_date,NULL);
 IF cutoff->>'success' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ORIGINAL_BOUNDARY_CHANGED'); END IF;
 IF p_as_of=r.through_date THEN day_side:='old';
 ELSIF p_as_of=r.through_date+1 THEN day_side:='new';
 ELSE RETURN jsonb_build_object('success',false,'error','FISCAL_OBLIGATION_DATE_UNSUPPORTED','through_date',r.through_date,'next_start',r.through_date+1); END IF;
 IF r.coverage_id IS NOT NULL THEN
  SELECT * INTO cov FROM private.fiscal_whole_scope_coverage WHERE id=r.coverage_id AND coverage_digest=r.coverage_digest
   AND capture_id=r.capture_id AND organization_id=r.organization_id AND owner_id=r.owner_id AND through_date=r.through_date
   AND revisions=r.final_revisions AND created_at<=r.confirmed_at;
  IF cov.id IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OBLIGATION_COVERAGE_CHANGED'); END IF;
 END IF;
 sides:=CASE p_side WHEN 'both' THEN ARRAY['ar','ap'] ELSE ARRAY[p_side] END;
 FOREACH side IN ARRAY sides LOOP
  v_kind:=CASE side WHEN 'ar' THEN 'employee_credit' ELSE 'supplier_credit' END;
  selected_n:=0;known_n:=0;projected_n:=0;old_due:=NULL;new_due:=NULL;new_paid:=NULL;candidate_n:=NULL;unresolved_n:=NULL;
  IF cov.id IS NOT NULL THEN
   SELECT count(*),count(*) FILTER(WHERE NOT EXISTS(SELECT 1 FROM private.fiscal_selected_obligation_manifest z
    WHERE z.capture_id=r.capture_id AND z.branch_id=p_branch_id AND z.kind=v_kind AND z.source_id::text=x->>'id'))
    INTO candidate_n,unresolved_n FROM jsonb_array_elements(cov.party_source_manifest) x
   WHERE x->>'branch_id'=p_branch_id::text AND ((side='ar' AND x->>'kind' IN('sale','employee_historical_entry'))
    OR (side='ap' AND x->>'kind' IN('purchase','supplier_opening')));
  END IF;
  FOR m IN SELECT z.* FROM private.fiscal_selected_obligation_manifest z WHERE z.capture_id=r.capture_id
   AND z.branch_id=p_branch_id AND z.kind=v_kind ORDER BY z.source_id LOOP
   selected_n:=selected_n+1;v:=m.source_manifest;
   IF m.created_at>r.confirmed_at OR v->>'success' IS DISTINCT FROM 'true' OR v->>'source_id' IS DISTINCT FROM m.source_id::text
   OR v->>'kind' IS DISTINCT FROM v_kind OR v->>'cutoff_pin_id' IS DISTINCT FROM r.final_boundaries->p_branch_id::text->>'daily_close_id'
   OR v->>'cutoff_pin_digest' IS DISTINCT FROM r.final_boundaries->p_branch_id::text->>'digest'
   OR jsonb_typeof(v->'principal') IS DISTINCT FROM 'number' OR jsonb_typeof(v->'known_recorded_paid') IS DISTINCT FROM 'number'
   OR jsonb_typeof(v->'known_selected_due') IS DISTINCT FROM 'number' THEN CONTINUE; END IF;
   due:=(v->>'known_selected_due')::numeric;
   IF due<0 OR due IS DISTINCT FROM (v->>'principal')::numeric-(v->>'known_recorded_paid')::numeric THEN CONTINUE; END IF;
   IF cov.id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(cov.party_source_manifest) x
      WHERE x->>'branch_id'=p_branch_id::text AND x->>'id'=m.source_id::text
      AND x->>'kind'=CASE side WHEN 'ar' THEN 'sale' ELSE 'purchase' END
      AND x->>'digest'=v->>'invoice_digest') THEN CONTINUE; END IF;
   known_n:=known_n+1;old_due:=COALESCE(old_due,0)+due;
   IF day_side='new' THEN
    proof:=CASE side WHEN 'ar' THEN private.fiscal_prospective_employee_ar_invoice_projection(r.organization_id,p_branch_id,m.source_id)
     ELSE private.fiscal_prospective_ap_invoice_projection(r.organization_id,p_branch_id,m.source_id) END;
    IF proof->>'success'='true' AND proof->>'period_end'=p_as_of::text
    AND jsonb_typeof(proof->'new_opening_due')='number' AND (proof->>'new_opening_due')::numeric=due
    AND jsonb_typeof(proof->'new_ending_due')='number'
    AND jsonb_typeof(proof->(CASE side WHEN 'ar' THEN 'new_receipt' ELSE 'new_payment' END))='number' THEN
     projected_n:=projected_n+1;new_due:=COALESCE(new_due,0)+(proof->>'new_ending_due')::numeric;
     new_paid:=COALESCE(new_paid,0)+(proof->>(CASE side WHEN 'ar' THEN 'new_receipt' ELSE 'new_payment' END))::numeric;
    END IF;
   END IF;
  END LOOP;
  result:=result||jsonb_build_object(side,jsonb_build_object('candidate_records',candidate_n,'candidate_records_without_selected_proof',unresolved_n,
   'selected_documents',selected_n,'known_selected_documents',known_n,'known_selected_old_due',old_due,
   'verified_new_documents',CASE WHEN day_side='new' THEN projected_n END,
   'known_selected_new_movement',new_paid,'known_selected_new_due',new_due,'full_ending_due',NULL,'whole_scope_certified',false));
 END LOOP;
 RETURN jsonb_build_object('success',true,'receipt_exists',true,'branch_id',p_branch_id,'through_date',r.through_date,'next_start',r.through_date+1,
  'period_side',day_side,'as_of',p_as_of,'coverage_bound',cov.id IS NOT NULL,'complete',false,'accounts',result);
END; $$;
REVOKE ALL ON FUNCTION public.get_fiscal_obligation_report(uuid,date,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_fiscal_obligation_report(uuid,date,text) TO authenticated;
-- Date admission: legacy delegate paths pay_supplier and employee receipts
-- reach these same helpers. No linked/new stage is enabled. Preserve permission
-- and exact old/first-new-date source checks for any future enabled stage.
DO $writer$
DECLARE sig text; d text; anchor text; p text;
BEGIN
 FOR sig,p IN SELECT * FROM (VALUES
  ('private.fiscal_supplier_full_settlement_enter(uuid,uuid,uuid)','fiscal_supplier_full_settlement_ready'),
  ('private.fiscal_customer_full_receipt_enter(uuid,uuid,text)','fiscal_customer_full_receipt_ready')) t(sig,p) LOOP
  d:=pg_get_functiondef(sig::regprocedure);
  anchor:='IF NOT FOUND OR private.fiscal_stage_ready(v_org) IS NOT TRUE OR private.'||p||'(v_org) IS NOT TRUE THEN RETURN NULL; END IF;';
  IF cardinality(string_to_array(d,anchor))<>2 THEN RAISE EXCEPTION 'FISCAL_OBLIGATION_WRITER_SOURCE_DRIFT'; END IF;
  EXECUTE replace(d,anchor,replace(anchor,'RETURN NULL;',
   'IF auth.uid() IS NOT NULL AND public.user_may_access_branch(p_branch) THEN PERFORM private.fiscal_refuse_unbound_stage_after_receipt(v_org,p_branch); END IF; RETURN NULL;'));
 END LOOP;
END $writer$;
COMMIT;
