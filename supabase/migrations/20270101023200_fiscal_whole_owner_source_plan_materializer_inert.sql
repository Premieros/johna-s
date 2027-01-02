-- Actual owner-driven bounded materialization of every observed candidate
-- coordinate from a single exact captured scope. Existing source-verification
-- functions remain authoritative. Unsupported evidence stays unknown.
-- No operational posting, opening assessment, receipt, or readiness activation.
BEGIN;
CREATE TABLE private.fiscal_scope_proof_plan(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 organization_id uuid NOT NULL REFERENCES public.organizations(id),
 owner_id uuid NOT NULL REFERENCES public.users(id),
 capture_id uuid NOT NULL REFERENCES private.fiscal_prospective_capture(id),
 through_date date NOT NULL,request_id uuid NOT NULL,
 revisions jsonb NOT NULL,observation_digest text NOT NULL CHECK(observation_digest~'^[0-9a-f]{32}$'),
 candidates jsonb NOT NULL CHECK(jsonb_typeof(candidates)='array'),
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(organization_id,request_id)
);
CREATE TABLE private.fiscal_scope_proof_outcome(
 plan_id uuid NOT NULL REFERENCES private.fiscal_scope_proof_plan(id),
 ordinal integer NOT NULL CHECK(ordinal>0),
 verified boolean NOT NULL,result_code text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(plan_id,ordinal)
);
CREATE TABLE private.fiscal_scope_proof_completion(
 plan_id uuid PRIMARY KEY REFERENCES private.fiscal_scope_proof_plan(id),
 coverage_id uuid NOT NULL REFERENCES private.fiscal_whole_scope_coverage(id),
 coverage_digest text NOT NULL,completed_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE private.fiscal_scope_proof_plan ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.fiscal_scope_proof_outcome ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.fiscal_scope_proof_completion ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_scope_proof_plan,private.fiscal_scope_proof_outcome,private.fiscal_scope_proof_completion FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_scope_proof_plan_immutable BEFORE UPDATE OR DELETE ON private.fiscal_scope_proof_plan FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE TRIGGER fiscal_scope_proof_outcome_immutable BEFORE UPDATE OR DELETE ON private.fiscal_scope_proof_outcome FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE TRIGGER fiscal_scope_proof_completion_immutable BEFORE UPDATE OR DELETE ON private.fiscal_scope_proof_completion FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

-- This transport derives all coordinates itself. The owner cannot choose
-- another tenant, submit arbitrary source IDs, or turn an observation into
-- a verified opening. Repeated calls process a bounded deterministic batch.
CREATE FUNCTION public.advance_fiscal_owner_source_plan(p_branch_id uuid,p_through_date date,p_request_id uuid,p_limit integer DEFAULT 10)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE v_org uuid;v_scope uuid[];cap private.fiscal_prospective_capture%ROWTYPE;revisions jsonb;obs jsonb;
 p private.fiscal_scope_proof_plan%ROWTYPE;done private.fiscal_scope_proof_completion%ROWTYPE;c record;
 coords jsonb;v_kind text;v_branch uuid;v_id uuid;v_expected text;v_actual text;v_result jsonb;v_code text;v_ok boolean;
 anchors uuid[];total int;processed int;verified int;summary jsonb;coverage jsonb;run_request uuid;v_stage text:='authorize';
BEGIN
 IF p_request_id IS NULL OR p_through_date IS NULL OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 20
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SOURCE_PLAN_INPUT_INVALID'); END IF;
 IF NOT public.can_review_fiscal_period(p_branch_id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED'); END IF;
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch_id AND is_active;
 IF v_org IS NULL OR NOT private.fiscal_stage_owner(v_org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED'); END IF;
 PERFORM 1 FROM public.organizations WHERE id=v_org AND is_active FOR UPDATE;
 IF NOT FOUND OR NOT private.fiscal_stage_owner(v_org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED'); END IF;
 SELECT array_agg(id ORDER BY id) INTO v_scope FROM public.branches WHERE organization_id=v_org;
 IF v_scope IS NULL OR cardinality(v_scope)>64 OR NOT p_branch_id=ANY(v_scope)
 OR EXISTS(SELECT 1 FROM public.branches WHERE organization_id=v_org AND is_active IS DISTINCT FROM true)
 OR EXISTS(SELECT 1 FROM unnest(v_scope) b(id) WHERE NOT public.can_review_fiscal_period(b.id))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN'); END IF;
 IF (SELECT count(*) FROM private.fiscal_prospective_capture x WHERE x.organization_id=v_org AND x.owner_id=auth.uid() AND x.through_date=p_through_date)<>1
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_CAPTURE_UNAVAILABLE'); END IF;
 SELECT * INTO cap FROM private.fiscal_prospective_capture x WHERE x.organization_id=v_org AND x.owner_id=auth.uid() AND x.through_date=p_through_date;
 IF (SELECT array_agg(k::uuid ORDER BY k::uuid) FROM jsonb_object_keys(cap.boundaries) k) IS DISTINCT FROM v_scope
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN'); END IF;
 revisions:=private.fiscal_scope_revisions(v_org,v_scope);
 IF revisions IS NULL OR EXISTS(SELECT 1 FROM private.fiscal_period_registry WHERE organization_id=v_org AND sealed_through IS NOT NULL)
 OR EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=v_org)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SOURCE_PLAN_FENCE_UNAVAILABLE'); END IF;
 SELECT * INTO p FROM private.fiscal_scope_proof_plan x WHERE x.organization_id=v_org AND x.request_id=p_request_id;
 IF FOUND THEN
  IF p.owner_id IS DISTINCT FROM auth.uid() OR p.capture_id IS DISTINCT FROM cap.id OR p.through_date IS DISTINCT FROM p_through_date OR p.revisions IS DISTINCT FROM revisions
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SOURCE_PLAN_STALE'); END IF;
 ELSE
  v_stage:='observe';
  obs:=private.fiscal_observe_owner_readiness(v_org,p_through_date);
  IF obs->>'success' IS DISTINCT FROM 'true' OR obs->'observation'->'registry_revisions' IS DISTINCT FROM revisions
  THEN RETURN jsonb_build_object('success',false,'error',COALESCE(obs->>'error','FISCAL_SOURCE_PLAN_STALE')); END IF;
  v_stage:='census';
  WITH candidate AS (
   SELECT x->>'kind' kind,(x->>'id')::uuid id,(x->>'branch_id')::uuid branch_id,x->>'digest' digest,NULL::jsonb anchors
   FROM jsonb_array_elements(obs->'observation'->'party'->'sources') x WHERE x->>'kind' IN('sale','purchase','supplier_opening','employee_historical_entry')
   UNION ALL
   SELECT x->>'kind',(x->>'id')::uuid,(x->>'branch_id')::uuid,x->>'digest',NULL::jsonb
   FROM jsonb_array_elements(obs->'observation'->'inventory'->'sources') x WHERE x->>'kind' IN('product_lot','raw_lot','unit_lot')
   UNION ALL
   SELECT 'treasury_branch',b.id,b.id,NULL,
    COALESCE((SELECT jsonb_agg(a.id ORDER BY a.account_id,a.id) FROM (
     SELECT DISTINCT ON(k.account_id) k.id,k.account_id FROM private.fiscal_recorded_treasury_anchor k
     WHERE k.organization_id=v_org AND k.branch_id=b.id AND k.owner_id=auth.uid() AND k.observed_at<cap.captured_at
     ORDER BY k.account_id,k.observed_at,k.id) a),'[]'::jsonb)
   FROM unnest(v_scope) b(id)
  ), bounded AS (SELECT * FROM candidate LIMIT 20001)
  SELECT count(*)::int,CASE WHEN count(*)<=20000 THEN COALESCE(jsonb_agg(jsonb_build_object('kind',b.kind,'id',b.id,'branch_id',b.branch_id,'digest',b.digest,'anchors',b.anchors) ORDER BY b.branch_id,b.kind,b.id),'[]'::jsonb) END
  INTO total,coords FROM bounded b;
  IF total>20000 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SOURCE_PLAN_LIMIT_REQUIRED'); END IF;
  v_stage:='store_plan';
  INSERT INTO private.fiscal_scope_proof_plan(organization_id,owner_id,capture_id,through_date,request_id,revisions,observation_digest,candidates)
  VALUES(v_org,auth.uid(),cap.id,p_through_date,p_request_id,revisions,obs->>'observation_digest',coords) RETURNING * INTO p;
 END IF;
 SELECT * INTO done FROM private.fiscal_scope_proof_completion WHERE plan_id=p.id;
 IF FOUND THEN
  obs:=private.fiscal_observe_owner_readiness(v_org,p_through_date);
  IF obs->>'success' IS DISTINCT FROM 'true' OR obs->>'observation_digest' IS DISTINCT FROM p.observation_digest
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SOURCE_PLAN_STALE'); END IF;
 ELSE
  v_stage:='process_batch';
  FOR c IN SELECT x.value, x.ordinality::int ordinal FROM jsonb_array_elements(p.candidates) WITH ORDINALITY x(value,ordinality)
   WHERE NOT EXISTS(SELECT 1 FROM private.fiscal_scope_proof_outcome o WHERE o.plan_id=p.id AND o.ordinal=x.ordinality)
   ORDER BY x.ordinality LIMIT p_limit LOOP
    v_kind:=c.value->>'kind';v_branch:=(c.value->>'branch_id')::uuid;v_id:=(c.value->>'id')::uuid;v_expected:=c.value->>'digest';v_actual:=NULL;v_result:=NULL;
    IF NOT v_branch=ANY(v_scope) THEN RAISE EXCEPTION 'FISCAL_SOURCE_PLAN_STALE'; END IF;
    v_stage:='verify_'||v_kind;
    CASE v_kind
    WHEN 'sale' THEN
      SELECT md5(to_jsonb(s)::text) INTO v_actual FROM public.sales s WHERE s.id=v_id AND s.branch_id=v_branch;
      IF v_actual IS DISTINCT FROM v_expected THEN RAISE EXCEPTION 'FISCAL_SOURCE_PLAN_STALE'; END IF;
      v_result:=private.fiscal_materialize_selected_obligation_manifest(v_org,cap.id,v_branch,revisions,ARRAY[v_id],ARRAY[]::uuid[]);
    WHEN 'purchase' THEN
      SELECT md5(to_jsonb(s)::text) INTO v_actual FROM public.purchases s WHERE s.id=v_id AND s.branch_id=v_branch;
      IF v_actual IS DISTINCT FROM v_expected THEN RAISE EXCEPTION 'FISCAL_SOURCE_PLAN_STALE'; END IF;
      v_result:=private.fiscal_materialize_selected_obligation_manifest(v_org,cap.id,v_branch,revisions,ARRAY[]::uuid[],ARRAY[v_id]);
    WHEN 'product_lot' THEN
      SELECT md5(to_jsonb(s)::text) INTO v_actual FROM public.inventory_batches s WHERE s.id=v_id AND s.branch_id=v_branch;
      IF v_actual IS DISTINCT FROM v_expected THEN RAISE EXCEPTION 'FISCAL_SOURCE_PLAN_STALE'; END IF;
      v_result:=private.fiscal_materialize_selected_inventory_holding_manifest(v_org,cap.id,v_branch,revisions,ARRAY[v_id],ARRAY[]::uuid[]);
    WHEN 'raw_lot' THEN
      SELECT md5(to_jsonb(s)::text) INTO v_actual FROM public.raw_material_batches s WHERE s.id=v_id AND s.branch_id=v_branch;
      IF v_actual IS DISTINCT FROM v_expected THEN RAISE EXCEPTION 'FISCAL_SOURCE_PLAN_STALE'; END IF;
      v_result:=private.fiscal_materialize_selected_inventory_holding_manifest(v_org,cap.id,v_branch,revisions,ARRAY[]::uuid[],ARRAY[v_id]);
    WHEN 'treasury_branch' THEN
      SELECT COALESCE(array_agg(v::uuid ORDER BY v::uuid),ARRAY[]::uuid[]) INTO anchors FROM jsonb_array_elements_text(c.value->'anchors') v;
      IF cardinality(anchors) BETWEEN 1 AND 4 THEN v_result:=private.fiscal_materialize_recorded_treasury_cutoff_manifest(v_org,cap.id,v_branch,revisions,anchors);
      ELSE v_result:=jsonb_build_object('success',false,'error','FISCAL_RECORDED_TREASURY_ANCHOR_REQUIRED'); END IF;
    ELSE v_result:=jsonb_build_object('success',false,'error','FISCAL_SOURCE_KIND_UNSUPPORTED');
    END CASE;
    v_ok:=COALESCE((v_result->>'success')::boolean,false);
    v_code:=CASE WHEN v_ok THEN 'FISCAL_SELECTED_SOURCE_VERIFIED'
      WHEN v_result->>'error'~'^FISCAL_[A-Z0-9_]{1,100}$' THEN v_result->>'error' ELSE 'FISCAL_SOURCE_UNVERIFIED' END;
    v_stage:='store_outcome';
    INSERT INTO private.fiscal_scope_proof_outcome(plan_id,ordinal,verified,result_code) VALUES(p.id,c.ordinal,v_ok,v_code);
  END LOOP;
 END IF;
 v_stage:='count_outcomes';
 total:=jsonb_array_length(p.candidates);
 SELECT count(*)::int,count(*) FILTER(WHERE o.verified)::int INTO processed,verified FROM private.fiscal_scope_proof_outcome o WHERE o.plan_id=p.id;
 IF done.plan_id IS NULL AND processed=total THEN
  -- Re-observe the entire census once at completion, not on every item. A
  -- concurrent unbound source change cannot become a complete observation.
  v_stage:='final_reobserve';
  obs:=private.fiscal_observe_owner_readiness(v_org,p_through_date);
  IF obs->>'success' IS DISTINCT FROM 'true' OR obs->>'observation_digest' IS DISTINCT FROM p.observation_digest
  THEN RAISE EXCEPTION 'FISCAL_SOURCE_PLAN_STALE'; END IF;
  run_request:=md5(p.id::text||':scope-coverage')::uuid;
  v_stage:='save_coverage';
  coverage:=private.fiscal_materialize_whole_scope_coverage(v_org,p_through_date,run_request,cap.id,revisions,p.observation_digest);
  IF coverage->>'success' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'FISCAL_SOURCE_PLAN_COVERAGE_UNAVAILABLE'; END IF;
  INSERT INTO private.fiscal_scope_proof_completion(plan_id,coverage_id,coverage_digest) VALUES(p.id,(coverage->>'coverage_id')::uuid,coverage->>'coverage_digest') RETURNING * INTO done;
 END IF;
 SELECT COALESCE(jsonb_object_agg(result_code,cnt),'{}') INTO summary FROM
 (SELECT o.result_code,count(*) cnt FROM private.fiscal_scope_proof_outcome o WHERE o.plan_id=p.id GROUP BY o.result_code) q;
 RETURN jsonb_build_object('success',true,'ready',false,'scan_complete',done.plan_id IS NOT NULL,
 'candidate_count',total,'processed',processed,'verified_selected_sources',verified,'unresolved_sources',processed-verified,
 'result_counts',summary,'coverage_available',done.plan_id IS NOT NULL,'whole_holdings_assessed',false,
 'opening_applied',false,'receipt_created',false);
EXCEPTION WHEN OTHERS THEN
 RAISE LOG 'fiscal source plan failure stage % SQLSTATE %',v_stage,SQLSTATE;
 RETURN jsonb_build_object('success',false,'ready',false,'error',CASE WHEN SQLERRM IN('FISCAL_SOURCE_PLAN_STALE','FISCAL_SOURCE_PLAN_COVERAGE_UNAVAILABLE') THEN SQLERRM ELSE 'FISCAL_SOURCE_PLAN_WRITE_FAILED' END,'diagnostic_stage',v_stage,'diagnostic_code',SQLSTATE);
END; $$;
REVOKE ALL ON FUNCTION public.advance_fiscal_owner_source_plan(uuid,date,uuid,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.advance_fiscal_owner_source_plan(uuid,date,uuid,integer) TO authenticated;
COMMIT;
