-- Owner-only review transport for the existing private bound-source plan.
-- No capture, posting, sealing, receipt creation, or fiscal readiness activation.
BEGIN;
CREATE FUNCTION public.preview_fiscal_owner_opening(p_branch_id uuid,p_through_date date,p_expected_digest text,p_choices jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $$
DECLARE org uuid; scope uuid[]; cap_id uuid; capture_count bigint; revisions jsonb; plan jsonb;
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
 revisions:=private.fiscal_scope_revisions(org,scope);
 IF revisions IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REGISTRY_REQUIRED'); END IF;
 plan:=private.fiscal_preview_bound_opening_plan(org,cap_id,revisions,p_expected_digest,p_choices);
 IF plan->>'success' IS DISTINCT FROM 'true' THEN
  RETURN jsonb_build_object('success',false,'error',plan->>'error');
 END IF;
 -- Whitelist only plan status and decisions, not underlying journals, IDs,
 -- manifests, account identities or raw source packets.
 RETURN jsonb_build_object('success',true,'ready',false,'through_date',p_through_date,
  'source_digest',plan->>'source_digest','proposals',plan->'proposals',
  'whole_holdings_assessed',false,'archive_complete',false,'committed_fence_complete',false,
  'owner_confirmation_available',false,'opening_applied',false,'receipt_created',false);
END; $$;
REVOKE ALL ON FUNCTION public.preview_fiscal_owner_opening(uuid,date,text,jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.preview_fiscal_owner_opening(uuid,date,text,jsonb) TO authenticated;
COMMIT;
