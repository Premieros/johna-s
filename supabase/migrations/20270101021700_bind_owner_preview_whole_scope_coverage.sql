-- Integrate immutable whole-scope diagnostic coverage with the bound owner plan.
-- No capture, posting, sealing, receipt creation, or fiscal readiness activation.
BEGIN;
CREATE OR REPLACE FUNCTION public.preview_fiscal_owner_opening(p_branch_id uuid,p_through_date date,p_expected_digest text,p_choices jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $$
DECLARE org uuid; scope uuid[]; cap_id uuid; capture_count bigint; v_revisions jsonb; plan jsonb; preliminary jsonb; selected_digest text; combined_digest text; coverage private.fiscal_whole_scope_coverage%ROWTYPE;
BEGIN
 IF NOT public.can_review_fiscal_period(p_branch_id) THEN
  RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED');
 END IF;
 IF p_through_date IS NULL OR jsonb_typeof(p_choices) IS DISTINCT FROM 'object'
 OR octet_length(p_choices::text)>16384 OR octet_length(COALESCE(p_expected_digest,''))>64
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_PLAN_INVALID'); END IF;
 SELECT organization_id INTO org FROM public.branches WHERE id=p_branch_id AND is_active;
 IF org IS NULL OR NOT private.fiscal_stage_owner(org) THEN
  RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED');
 END IF;
 -- Match the underlying plan's lock order; do not initialize missing registry.
 PERFORM 1 FROM public.organizations WHERE id=org AND is_active FOR UPDATE;
 IF NOT FOUND OR NOT public.can_review_fiscal_period(p_branch_id) OR NOT private.fiscal_stage_owner(org) THEN
  RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED');
 END IF;
 SELECT array_agg(id ORDER BY id) INTO scope FROM public.branches WHERE organization_id=org;
 IF scope IS NULL OR array_position(scope,p_branch_id) IS NULL
 OR EXISTS(SELECT 1 FROM public.branches WHERE organization_id=org AND is_active IS DISTINCT FROM true)
 OR EXISTS(SELECT 1 FROM unnest(scope) b(id) WHERE NOT public.can_review_fiscal_period(b.id))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN'); END IF;
 SELECT count(*) INTO capture_count FROM private.fiscal_prospective_capture
 WHERE organization_id=org AND owner_id=auth.uid() AND through_date=p_through_date;
 IF capture_count<>1 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_CAPTURE_UNAVAILABLE'); END IF;
 SELECT id INTO cap_id FROM private.fiscal_prospective_capture
 WHERE organization_id=org AND owner_id=auth.uid() AND through_date=p_through_date;
 v_revisions:=private.fiscal_scope_revisions(org,scope);
 IF v_revisions IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REGISTRY_REQUIRED'); END IF;
 preliminary:=private.fiscal_preview_bound_opening_plan(org,cap_id,v_revisions,NULL,'{}'::jsonb);
 IF preliminary->>'success' IS DISTINCT FROM 'true' THEN
  RETURN jsonb_build_object('success',false,'error',preliminary->>'error');
 END IF;
 selected_digest:=preliminary->>'source_digest';
 SELECT * INTO coverage FROM private.fiscal_whole_scope_coverage
  WHERE organization_id=org AND owner_id=auth.uid() AND capture_id=cap_id AND through_date=p_through_date AND revisions=v_revisions
  ORDER BY created_at DESC,id DESC LIMIT 1;
 combined_digest:=CASE WHEN coverage.id IS NULL THEN selected_digest ELSE
  md5(jsonb_build_object('selected_digest',selected_digest,'coverage_digest',coverage.coverage_digest)::text) END;
 IF (p_expected_digest IS NOT NULL AND p_expected_digest IS DISTINCT FROM combined_digest)
 OR (p_choices<>'{}'::jsonb AND p_expected_digest IS NULL)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_PLAN_SOURCE_CHANGED'); END IF;
 plan:=CASE WHEN p_choices='{}'::jsonb THEN preliminary ELSE private.fiscal_preview_bound_opening_plan(org,cap_id,v_revisions,selected_digest,p_choices) END;
 IF plan->>'success' IS DISTINCT FROM 'true' THEN
  RETURN jsonb_build_object('success',false,'error',plan->>'error');
 END IF;
 -- Whitelist only plan status and decisions, not underlying journals, IDs,
 -- manifests, account identities or raw source packets.
 RETURN jsonb_build_object('success',true,'ready',false,'through_date',p_through_date,
  'source_digest',combined_digest,'proposals',plan->'proposals',
  'coverage_available',coverage.id IS NOT NULL,'coverage_observed_at',coverage.created_at,'coverage_summary',coverage.summary,
  'coverage_current_certified',false,
  'whole_holdings_assessed',false,'archive_complete',false,'committed_fence_complete',false,
  'owner_confirmation_available',false,'opening_applied',false,'receipt_created',false);
END; $$;
-- Retain the existing draft-only privilege shape; no new grant here.
COMMIT;
