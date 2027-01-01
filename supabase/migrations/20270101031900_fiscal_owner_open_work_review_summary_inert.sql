-- Sanitized per-branch open-work counts; do not confuse new work with historical carry. No activation.
BEGIN;
CREATE OR REPLACE FUNCTION private.fiscal_owner_final_review_preview(p_branch uuid,p_plan uuid,p_digest text)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE p private.fiscal_owner_reporting_opening_plan%ROWTYPE;h private.fiscal_owner_holdings_evidence_scope%ROWTYPE;b private.fiscal_owner_program_balance_bundle%ROWTYPE;c private.owner_period_card_settlement_candidate%ROWTYPE;recheck jsonb;card jsonb;digest text;can_bind boolean;coverage jsonb;
BEGIN
 SELECT * INTO p FROM private.fiscal_owner_reporting_opening_plan WHERE id=p_plan AND owner_id=auth.uid() AND line_manifest_digest=p_digest;
 IF NOT FOUND OR NOT private.fiscal_stage_owner(p.organization_id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_REVIEW_OWNER_REQUIRED'); END IF;
 h:=private.fiscal_owner_holdings_scope_for_owner(p_branch,p.scope_id,(SELECT scope_digest FROM private.fiscal_owner_holdings_evidence_scope WHERE id=p.scope_id));
 IF h.id IS NULL OR h.source_class<>'late_coordinate_review' OR h.source_review_id IS DISTINCT FROM p.source_review_id THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_REVIEW_OWNER_REQUIRED'); END IF;
 recheck:=private.fiscal_owner_holdings_review_source(p_branch,h.source_class,h.source_review_id,h.source_digest);
 IF recheck->>'success' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_REVIEW_SOURCE_CHANGED'); END IF;
 SELECT * INTO b FROM private.fiscal_owner_program_balance_bundle WHERE scope_id=h.id AND scope_digest=h.scope_digest AND review_id=p.source_review_id AND review_digest=h.source_digest AND owner_id=auth.uid() ORDER BY prepared_at DESC,id DESC LIMIT 1;
 IF b.id IS NOT NULL AND private.fiscal_owner_program_bundle_current(p_branch,b) IS NOT TRUE THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_REVIEW_PROGRAM_CHANGED'); END IF;
 card:=private.owner_period_card_settlement_scope(p_branch,p.period_start,p.through_date);
 IF card->>'success'='true' AND card->'latest'->>'scope_current'='true' THEN
  SELECT * INTO c FROM private.owner_period_card_settlement_candidate WHERE id=(card->'latest'->>'reference')::uuid AND organization_id=p.organization_id AND owner_id=auth.uid() AND scope_digest=card->>'scope_digest' AND account_scope_digest=card->>'account_scope_digest';
 END IF;
 IF b.id IS NOT NULL AND c.id IS NOT NULL THEN
  coverage:=private.fiscal_owner_coordinate_coverage(h,p,b,c);
  IF coverage->>'success' IS DISTINCT FROM 'true' OR (coverage->>'coverage_count')::int<>jsonb_array_length(h.coordinates) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_REVIEW_COORDINATE_COVERAGE_UNAVAILABLE'); END IF;
 END IF;
 can_bind:=b.id IS NOT NULL AND c.id IS NOT NULL AND c.scope_complete AND coverage->>'success'='true';
 digest:=md5(jsonb_build_object('plan',p.id,'plan_digest',p.line_manifest_digest,'scope',h.scope_digest,'program',b.id,'program_digest',b.source_digest,'card',c.id,'card_choices_digest',c.choices_digest,'card_scope',c.scope_digest,'coordinate_coverage',coverage->>'coverage_digest')::text);
 RETURN jsonb_build_object('success',true,'plan_reference',p.id,'plan_digest',p.line_manifest_digest,'preview_digest',digest,
  'program_bundle_available',b.id IS NOT NULL,'program_bundle_reference',b.id,'program_bundle_digest',b.source_digest,'program_summary',b.summary,
  'card_proposal_available',c.id IS NOT NULL,'card_proposal_complete',coalesce(c.scope_complete,false),'card_scope_mode',c.scope_mode,'card_documented_count',c.documented_count,'card_expected_count',c.expected_count,'card_choices',c.choices,
  'card_candidate_reference',c.id,'card_choices_digest',c.choices_digest,'card_scope_digest',c.scope_digest,'can_bind_review',coalesce(can_bind,false),'coverage_digest',coverage->>'coverage_digest','coverage_count',coverage->'coverage_count','coverage_unresolved_count',coverage->'coverage_unresolved_count','coverage_summary',coverage->'coverage_summary',
  'open_work_boundaries',(SELECT coalesce(jsonb_agg(jsonb_build_object('branch_id',x->>'branch_id','available',x->'proof'->>'success'='true','old_origin_count',x->'proof'->'old_origin_count','new_origin_count',x->'proof'->'new_origin_count','unresolved_count',x->'proof'->'unresolved_count','offline_queue_verified',false) ORDER BY x->>'branch_id'),'[]'::jsonb) FROM jsonb_array_elements(coverage->'rows')x WHERE x->>'kind'='open_work'),
  'review_only',true,'historically_certified',false,'operational_balance_changed',false,'ready',false,'period_sealed',false,'receipt_created',false);
END $$;
COMMIT;
