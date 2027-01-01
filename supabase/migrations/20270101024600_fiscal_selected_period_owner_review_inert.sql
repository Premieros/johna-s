-- Owner review proposal is immutable and bound to the selected period,
-- exact current coverage and canonical precondition. It is never a seal.
BEGIN;
CREATE TABLE private.fiscal_selected_period_owner_review(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL REFERENCES public.organizations(id),
 owner_id uuid NOT NULL REFERENCES public.users(id),branch_id uuid NOT NULL REFERENCES public.branches(id),
 capture_id uuid NOT NULL REFERENCES private.fiscal_period_capture_selection(capture_id),coverage_id uuid NOT NULL REFERENCES private.fiscal_whole_scope_coverage(id),
 request_id uuid NOT NULL,period_start date NOT NULL,through_date date NOT NULL,
 selection_digest text NOT NULL CHECK(selection_digest~'^[0-9a-f]{32}$'),source_digest text NOT NULL CHECK(source_digest~'^[0-9a-f]{32}$'),
 proposal_digest text NOT NULL CHECK(proposal_digest~'^[0-9a-f]{32}$'),coverage_digest text NOT NULL CHECK(coverage_digest~'^[0-9a-f]{32}$'),
 choices jsonb NOT NULL CHECK(jsonb_typeof(choices)='object'),choice_count integer NOT NULL CHECK(choice_count>0),category_count integer NOT NULL CHECK(category_count>=choice_count),
 saved_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 UNIQUE(capture_id,request_id),UNIQUE(capture_id,branch_id,owner_id,proposal_digest),CHECK(period_start<=through_date)
);
ALTER TABLE private.fiscal_selected_period_owner_review ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_selected_period_owner_review FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_selected_period_owner_review_immutable BEFORE UPDATE OR DELETE ON private.fiscal_selected_period_owner_review
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE FUNCTION private.fiscal_selected_period_review_result(p_row private.fiscal_selected_period_owner_review,p_replay boolean,p_choices boolean)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT jsonb_build_object('success',true,'available',true,'review_reference',p_row.id,'saved_at',p_row.saved_at,'period_start',p_row.period_start,
 'through_date',p_row.through_date,'source_digest',p_row.source_digest,'proposal_digest',p_row.proposal_digest,'choice_count',p_row.choice_count,'category_count',p_row.category_count,
 'replay',p_replay,'coverage_rechecked',true,'current_review_bound',true,'ready',false,'historically_certified',false,'whole_holdings_assessed',false,
 'committed_fence_complete',false,'archive_complete',false,'owner_confirmation_available',false,'opening_applied',false,'receipt_created',false)
 || CASE WHEN p_choices THEN jsonb_build_object('choices',p_row.choices) ELSE '{}'::jsonb END;
$$;
REVOKE ALL ON FUNCTION private.fiscal_selected_period_review_result(private.fiscal_selected_period_owner_review,boolean,boolean) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.save_fiscal_owner_period_review(p_branch_id uuid,p_period_start date,p_through_date date,p_expected_source_digest text,p_expected_proposal_digest text,p_choices jsonb,p_request_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE org uuid;scope uuid[];cap uuid;revised jsonb;selection jsonb;coverage private.fiscal_whole_scope_coverage%ROWTYPE;
 preview jsonb;old_preview jsonb;gate jsonb;review private.fiscal_selected_period_owner_review%ROWTYPE;n integer;total integer;
BEGIN
 IF p_request_id IS NULL OR p_expected_source_digest IS NULL OR p_expected_proposal_digest IS NULL OR jsonb_typeof(p_choices) IS DISTINCT FROM 'object'
 OR octet_length(p_choices::text)>16384 OR p_expected_source_digest!~'^[0-9a-f]{32}$' OR p_expected_proposal_digest!~'^[0-9a-f]{32}$'
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REVIEW_INVALID'); END IF;
 selection:=private.fiscal_owner_period_selection_state(p_branch_id,p_period_start,p_through_date);
 IF selection->>'success' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error',selection->>'error'); END IF;
 IF selection->>'selected_start_bound' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PERIOD_SELECTION_REQUIRED'); END IF;
 SELECT organization_id INTO org FROM public.branches WHERE id=p_branch_id AND is_active;
 cap:=(selection->>'capture_id')::uuid;
 preview:=public.preview_fiscal_owner_period_opening(p_branch_id,p_period_start,p_through_date,p_expected_source_digest,p_choices);
 IF preview->>'success' IS DISTINCT FROM 'true' THEN RETURN preview; END IF;
 IF preview->>'proposal_digest' IS DISTINCT FROM p_expected_proposal_digest OR preview->>'source_digest' IS DISTINCT FROM p_expected_source_digest
 OR preview->>'coverage_available' IS DISTINCT FROM 'true' OR preview->>'selected_start_bound' IS DISTINCT FROM 'true'
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REVIEW_SOURCE_CHANGED'); END IF;
 SELECT array_agg(id ORDER BY id) INTO scope FROM public.branches WHERE organization_id=org;
 revised:=private.fiscal_scope_revisions(org,scope);
 SELECT * INTO coverage FROM private.fiscal_whole_scope_coverage WHERE organization_id=org AND owner_id=auth.uid() AND capture_id=cap
 AND through_date=p_through_date AND revisions=revised ORDER BY created_at DESC,id DESC LIMIT 1;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_CONFIRMATION_COVERAGE_REQUIRED'); END IF;
 old_preview:=public.preview_fiscal_owner_opening(p_branch_id,p_through_date,NULL,'{}'::jsonb);
 IF old_preview->>'success' IS DISTINCT FROM 'true' OR old_preview->>'source_digest' IS NULL
 OR md5(jsonb_build_object('source',old_preview->>'source_digest','selection',selection->>'selection_digest')::text) IS DISTINCT FROM p_expected_source_digest
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REVIEW_SOURCE_CHANGED'); END IF;
 gate:=private.fiscal_check_bound_confirmation_candidate(org,cap,coverage.id,old_preview->>'source_digest',p_choices);
 -- A diagnostic can only be saved as a proposal, never elevated to readiness.
 IF gate->>'success' IS DISTINCT FROM 'false' OR gate->>'error' IS DISTINCT FROM 'FISCAL_COMPREHENSIVE_CONFIRMATION_UNAVAILABLE'
 OR gate->>'coverage_rechecked' IS DISTINCT FROM 'true' OR gate->>'current_review_bound' IS DISTINCT FROM 'true'
 OR gate->>'whole_holdings_assessed' IS DISTINCT FROM 'false' OR gate->>'committed_fence_complete' IS DISTINCT FROM 'false'
 OR gate->>'opening_applied' IS DISTINCT FROM 'false' OR gate->>'receipt_created' IS DISTINCT FROM 'false'
 OR private.fiscal_owner_period_selection_state(p_branch_id,p_period_start,p_through_date) IS DISTINCT FROM selection
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REVIEW_COVERAGE_UNVERIFIED'); END IF;
 SELECT count(*) INTO n FROM jsonb_each(p_choices)b CROSS JOIN LATERAL jsonb_each(b.value)c;
 SELECT count(*) INTO total FROM jsonb_each(preview->'proposals')b CROSS JOIN LATERAL jsonb_each(b.value)c;
 IF n<=0 OR n>total THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REVIEW_CHOICES_REQUIRED'); END IF;
 SELECT * INTO review FROM private.fiscal_selected_period_owner_review WHERE capture_id=cap AND request_id=p_request_id;
 IF NOT FOUND THEN SELECT * INTO review FROM private.fiscal_selected_period_owner_review WHERE capture_id=cap AND branch_id=p_branch_id AND owner_id=auth.uid() AND proposal_digest=p_expected_proposal_digest; END IF;
 IF FOUND THEN
  IF review.organization_id<>org OR review.owner_id<>auth.uid() OR review.branch_id<>p_branch_id OR review.period_start<>p_period_start OR review.through_date<>p_through_date
  OR review.selection_digest IS DISTINCT FROM selection->>'selection_digest' OR review.source_digest<>p_expected_source_digest OR review.proposal_digest<>p_expected_proposal_digest
  OR review.coverage_id<>coverage.id OR review.coverage_digest<>coverage.coverage_digest OR review.choices IS DISTINCT FROM p_choices
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REVIEW_REQUEST_CONFLICT'); END IF;
  RETURN private.fiscal_selected_period_review_result(review,true,false);
 END IF;
 INSERT INTO private.fiscal_selected_period_owner_review(organization_id,owner_id,branch_id,capture_id,coverage_id,request_id,period_start,through_date,selection_digest,source_digest,proposal_digest,coverage_digest,choices,choice_count,category_count)
 VALUES(org,auth.uid(),p_branch_id,cap,coverage.id,p_request_id,p_period_start,p_through_date,selection->>'selection_digest',p_expected_source_digest,p_expected_proposal_digest,coverage.coverage_digest,p_choices,n,total)
 RETURNING * INTO review;
 RETURN private.fiscal_selected_period_review_result(review,false,false);
EXCEPTION WHEN lock_not_available THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SOURCE_SCOPE_BUSY');
WHEN OTHERS THEN RAISE LOG 'selected owner review SQLSTATE %',SQLSTATE;RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REVIEW_FAILED');
END; $$;

CREATE FUNCTION public.get_fiscal_owner_period_review(p_branch_id uuid,p_period_start date,p_through_date date,p_expected_source_digest text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE selection jsonb;preview jsonb;old_preview jsonb;gate jsonb;review private.fiscal_selected_period_owner_review%ROWTYPE;
BEGIN
 selection:=private.fiscal_owner_period_selection_state(p_branch_id,p_period_start,p_through_date);
 IF selection->>'success' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error',selection->>'error'); END IF;
 IF selection->>'selected_start_bound' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',true,'available',false,'ready',false); END IF;
 preview:=public.preview_fiscal_owner_period_opening(p_branch_id,p_period_start,p_through_date,NULL,'{}'::jsonb);
 IF preview->>'success' IS DISTINCT FROM 'true' THEN RETURN preview; END IF;
 IF p_expected_source_digest IS DISTINCT FROM preview->>'source_digest' OR private.fiscal_owner_period_selection_state(p_branch_id,p_period_start,p_through_date) IS DISTINCT FROM selection
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REVIEW_SOURCE_CHANGED'); END IF;
 SELECT * INTO review FROM private.fiscal_selected_period_owner_review
 WHERE capture_id=(selection->>'capture_id')::uuid AND owner_id=auth.uid() AND branch_id=p_branch_id AND period_start=p_period_start
 AND through_date=p_through_date AND selection_digest=selection->>'selection_digest' AND source_digest=p_expected_source_digest ORDER BY saved_at DESC,id DESC LIMIT 1;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',true,'available',false,'ready',false); END IF;
 old_preview:=public.preview_fiscal_owner_opening(p_branch_id,p_through_date,NULL,'{}'::jsonb);
 IF old_preview->>'success' IS DISTINCT FROM 'true' OR old_preview->>'source_digest' IS NULL
 OR md5(jsonb_build_object('source',old_preview->>'source_digest','selection',selection->>'selection_digest')::text) IS DISTINCT FROM review.source_digest
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REVIEW_SOURCE_CHANGED'); END IF;
 gate:=private.fiscal_check_bound_confirmation_candidate(review.organization_id,review.capture_id,review.coverage_id,old_preview->>'source_digest',review.choices);
 IF gate->>'success' IS DISTINCT FROM 'false' OR gate->>'error' IS DISTINCT FROM 'FISCAL_COMPREHENSIVE_CONFIRMATION_UNAVAILABLE'
 OR gate->>'coverage_rechecked' IS DISTINCT FROM 'true' OR gate->>'current_review_bound' IS DISTINCT FROM 'true'
 OR gate->>'opening_applied' IS DISTINCT FROM 'false' OR gate->>'receipt_created' IS DISTINCT FROM 'false'
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REVIEW_COVERAGE_UNVERIFIED'); END IF;
 RETURN private.fiscal_selected_period_review_result(review,true,true);
END; $$;
REVOKE ALL ON FUNCTION public.save_fiscal_owner_period_review(uuid,date,date,text,text,jsonb,uuid),public.get_fiscal_owner_period_review(uuid,date,date,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.save_fiscal_owner_period_review(uuid,date,date,text,text,jsonb,uuid),public.get_fiscal_owner_period_review(uuid,date,date,text) TO authenticated;
COMMIT;
