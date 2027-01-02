-- Private final precondition checker for the integrated owner candidate.
-- Never invokes seal/confirmation or posts opening balances. A verified
-- diagnostic is not evidence of physical/settled amounts or a writer fence.
BEGIN;
CREATE FUNCTION private.fiscal_check_bound_confirmation_candidate(p_org uuid,p_capture uuid,p_coverage uuid,p_expected_digest text,p_choices jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE c private.fiscal_whole_scope_coverage%ROWTYPE; scope uuid[]; v_revisions jsonb; observed jsonb; plan jsonb; bound_digest text;
BEGIN
 IF NOT private.fiscal_stage_owner(p_org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED'); END IF;
 IF p_capture IS NULL OR p_coverage IS NULL OR p_expected_digest IS NULL OR jsonb_typeof(p_choices) IS DISTINCT FROM 'object'
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_CONFIRMATION_COVERAGE_REQUIRED'); END IF;
 PERFORM 1 FROM public.organizations WHERE id=p_org AND is_active FOR UPDATE;
 IF NOT FOUND OR NOT private.fiscal_stage_owner(p_org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED'); END IF;
 SELECT * INTO c FROM private.fiscal_whole_scope_coverage WHERE id=p_coverage AND organization_id=p_org AND owner_id=auth.uid() AND capture_id=p_capture;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_CONFIRMATION_COVERAGE_REQUIRED'); END IF;
 SELECT array_agg(id ORDER BY id) INTO scope FROM public.branches WHERE organization_id=p_org;
 IF scope IS NULL OR EXISTS(SELECT 1 FROM public.branches WHERE organization_id=p_org AND is_active IS DISTINCT FROM true)
 OR EXISTS(SELECT 1 FROM unnest(scope) b(id) WHERE NOT public.can_review_fiscal_period(b.id))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN'); END IF;
 v_revisions:=private.fiscal_scope_revisions(p_org,scope);
 IF v_revisions IS NULL OR v_revisions IS DISTINCT FROM c.revisions THEN RETURN jsonb_build_object('success',false,'error','FISCAL_COVERAGE_STALE'); END IF;
 -- The existing immutable request must replay exactly. It cannot insert new
 -- coverage because its request already exists and conflicting inputs refuse.
 observed:=private.fiscal_materialize_whole_scope_coverage(p_org,c.through_date,c.request_id,p_capture,v_revisions,c.observation_digest);
 IF observed->>'success' IS DISTINCT FROM 'true' OR observed->>'replay' IS DISTINCT FROM 'true'
 OR observed->>'coverage_id' IS DISTINCT FROM c.id::text OR observed->>'coverage_digest' IS DISTINCT FROM c.coverage_digest
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_CONFIRMATION_COVERAGE_STALE'); END IF;
 plan:=private.fiscal_preview_bound_opening_plan(p_org,p_capture,v_revisions,NULL,'{}');
 IF plan->>'success' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error',plan->>'error'); END IF;
 bound_digest:=md5(jsonb_build_object('selected_digest',plan->>'source_digest','coverage_digest',c.coverage_digest)::text);
 IF p_expected_digest IS DISTINCT FROM bound_digest THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_PLAN_SOURCE_CHANGED'); END IF;
 plan:=private.fiscal_preview_bound_opening_plan(p_org,p_capture,v_revisions,plan->>'source_digest',p_choices);
 IF plan->>'success' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error',plan->>'error'); END IF;
 -- These explicit incompleteness flags cannot confer readiness, even when
 -- authentic diagnostic evidence and choices are exact. Actual committed
 -- all-writer fence, whole holdings, external evidence, immutable report
 -- routing and atomic activation remain separate required work.
 RETURN jsonb_build_object('success',false,'error','FISCAL_COMPREHENSIVE_CONFIRMATION_UNAVAILABLE',
 'coverage_rechecked',true,'current_review_bound',true,'whole_holdings_assessed',false,
 'committed_fence_complete',false,'archive_complete',false,'opening_applied',false,'receipt_created',false);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_check_bound_confirmation_candidate(uuid,uuid,uuid,text,jsonb) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
