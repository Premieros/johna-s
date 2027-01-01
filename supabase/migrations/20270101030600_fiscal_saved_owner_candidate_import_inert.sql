-- Import only owner-authored private candidates into the exact inert fiscal
-- review/evidence chain. All operational balances and final seal stay inactive.
BEGIN;
CREATE TABLE private.fiscal_owner_saved_candidate_import(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,
 owner_id uuid NOT NULL,request_id uuid NOT NULL,
 candidate_id uuid NOT NULL REFERENCES private.owner_period_opening_candidate(id),
 candidate_scope_digest text NOT NULL,candidate_choices_digest text NOT NULL,
 late_review_id uuid NOT NULL REFERENCES private.fiscal_late_coordinate_review(id),late_manifest_digest text NOT NULL,
 proposal_digest text NOT NULL,holdings_scope_id uuid NOT NULL REFERENCES private.fiscal_owner_holdings_evidence_scope(id),
 holdings_scope_digest text NOT NULL,evidence_submission_digest text NOT NULL,
 imported_count integer NOT NULL CHECK(imported_count BETWEEN 1 AND 50),
 imported_at timestamptz NOT NULL DEFAULT statement_timestamp(),UNIQUE(organization_id,owner_id,request_id)
);
ALTER TABLE private.fiscal_owner_saved_candidate_import ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_owner_saved_candidate_import FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_owner_saved_candidate_import_immutable BEFORE UPDATE OR DELETE ON private.fiscal_owner_saved_candidate_import FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE FUNCTION public.get_fiscal_owner_saved_opening_import_preview(p_branch_id uuid,p_archive_id uuid,p_source_digest text,p_review_id uuid,p_manifest_digest text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE a private.fiscal_late_observed_archive%ROWTYPE;r private.fiscal_late_coordinate_review%ROWTYPE;s jsonb;census jsonb;c private.owner_period_opening_candidate%ROWTYPE;
BEGIN
 a:=private.fiscal_late_archive_for_owner(p_branch_id,p_archive_id,p_source_digest);
 IF a.id IS NULL OR NOT private.fiscal_late_coordinate_permissions() THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SAVED_CANDIDATE_ACCESS_REQUIRED'); END IF;
 SELECT * INTO r FROM private.fiscal_late_coordinate_review WHERE id=p_review_id AND archive_id=a.id AND owner_id=auth.uid() AND manifest_digest=p_manifest_digest;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SAVED_CANDIDATE_REVIEW_UNKNOWN'); END IF;
 census:=private.fiscal_late_coordinate_manifest(a.id,a.organization_id,a.branch_scope);
 IF census->>'success' IS DISTINCT FROM 'true' OR census->>'manifest_digest' IS DISTINCT FROM r.manifest_digest THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SAVED_CANDIDATE_REVIEW_STALE'); END IF;
 s:=private.owner_period_opening_candidate_scope(p_branch_id,a.period_start,a.through_date);
 IF s->>'success' IS DISTINCT FROM 'true' OR s->'latest'->>'scope_current' IS DISTINCT FROM 'true'
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SAVED_CANDIDATE_UNAVAILABLE_OR_STALE'); END IF;
 SELECT * INTO c FROM private.owner_period_opening_candidate WHERE id=(s->'latest'->>'reference')::uuid AND organization_id=a.organization_id AND owner_id=auth.uid() AND scope_digest=s->>'scope_digest';
 IF NOT FOUND OR jsonb_array_length(c.choices) NOT BETWEEN 1 AND 50 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SAVED_CANDIDATE_SCOPE_UNSUPPORTED'); END IF;
 RETURN jsonb_build_object('success',true,'candidate_reference',c.id,'review_reference',r.id,'manifest_digest',r.manifest_digest,'opening_date',c.opening_date,
  'count',jsonb_array_length(c.choices),'saved_at',c.saved_at,'import_only',true,'owner_documents_verified',false,'historically_certified',false,'opening_applied',false,'receipt_created',false,'ready',false);
END $$;
REVOKE ALL ON FUNCTION public.get_fiscal_owner_saved_opening_import_preview(uuid,uuid,text,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_fiscal_owner_saved_opening_import_preview(uuid,uuid,text,uuid,text) TO authenticated;
CREATE FUNCTION public.import_fiscal_owner_saved_opening_candidates(p_branch_id uuid,p_archive_id uuid,p_source_digest text,p_review_id uuid,p_manifest_digest text,p_candidate_id uuid,p_request_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE a private.fiscal_late_observed_archive%ROWTYPE;r private.fiscal_late_coordinate_review%ROWTYPE;
 c private.owner_period_opening_candidate%ROWTYPE;prior private.fiscal_owner_saved_candidate_import%ROWTYPE;
 h private.fiscal_owner_holdings_evidence_scope%ROWTYPE;source jsonb;census jsonb;current_source jsonb;late_result jsonb;prepared jsonb;posted jsonb;submitted jsonb;
 account_decisions jsonb:='{}';branch_decisions jsonb:='{}';evidence_entries jsonb:='{}';
 coord jsonb;source_row jsonb;candidate jsonb;decision jsonb;holding_coord jsonb;key text;holding_key text;b uuid;count_bound int:=0;
BEGIN
 IF p_request_id IS NULL OR p_candidate_id IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REQUEST_REQUIRED'); END IF;
 a:=private.fiscal_late_archive_for_owner(p_branch_id,p_archive_id,p_source_digest);
 IF a.id IS NULL OR NOT private.fiscal_late_coordinate_permissions() OR NOT public.can_review_fiscal_period(p_branch_id)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SAVED_CANDIDATE_ACCESS_REQUIRED'); END IF;
 -- Exact late coordinate snapshot; never treat observation as pre-cutoff.
 SELECT * INTO r FROM private.fiscal_late_coordinate_review WHERE id=p_review_id AND archive_id=a.id AND owner_id=auth.uid() AND manifest_digest=p_manifest_digest;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SAVED_CANDIDATE_REVIEW_UNKNOWN'); END IF;
 late_result:=private.fiscal_late_coordinate_review_result(a,r);
 IF late_result->>'success' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SAVED_CANDIDATE_REVIEW_UNKNOWN'); END IF;
 census:=private.fiscal_late_coordinate_manifest(a.id,a.organization_id,a.branch_scope);
 IF census->>'success' IS DISTINCT FROM 'true' OR census->>'manifest_digest' IS DISTINCT FROM r.manifest_digest
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SAVED_CANDIDATE_REVIEW_STALE'); END IF;
 source:=private.owner_period_opening_candidate_scope(p_branch_id,a.period_start,a.through_date);
 IF source->>'success' IS DISTINCT FROM 'true' OR source->'latest'->>'scope_current' IS DISTINCT FROM 'true'
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SAVED_CANDIDATE_UNAVAILABLE_OR_STALE'); END IF;
 SELECT * INTO c FROM private.owner_period_opening_candidate WHERE id=p_candidate_id AND id=(source->'latest'->>'reference')::uuid
  AND organization_id=a.organization_id AND owner_id=auth.uid() AND period_start=a.period_start AND through_date=a.through_date
  AND scope_digest=source->>'scope_digest';
 IF NOT FOUND OR c.choices_digest IS DISTINCT FROM md5(c.choices::text) OR jsonb_array_length(c.choices) NOT BETWEEN 1 AND 50
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SAVED_CANDIDATE_SCOPE_UNSUPPORTED'); END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(a.organization_id::text||':'||auth.uid()::text||':'||p_review_id::text,0));
 current_source:=private.owner_period_opening_candidate_scope(p_branch_id,a.period_start,a.through_date);
 IF current_source->>'scope_digest' IS DISTINCT FROM c.scope_digest OR current_source->'latest'->>'reference' IS DISTINCT FROM c.id::text THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SAVED_CANDIDATE_UNAVAILABLE_OR_STALE'); END IF;
 SELECT * INTO prior FROM private.fiscal_owner_saved_candidate_import WHERE organization_id=a.organization_id AND owner_id=auth.uid() AND request_id=p_request_id;
 IF FOUND THEN
  IF prior.candidate_id IS DISTINCT FROM c.id OR prior.candidate_scope_digest IS DISTINCT FROM c.scope_digest
   OR prior.candidate_choices_digest IS DISTINCT FROM c.choices_digest OR prior.late_review_id IS DISTINCT FROM r.id OR prior.late_manifest_digest IS DISTINCT FROM r.manifest_digest
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SAVED_CANDIDATE_REQUEST_CONFLICT'); END IF;
  -- Reject replay as current if another explicit decision superseded import.
  IF prior.proposal_digest IS DISTINCT FROM (SELECT proposal_digest FROM private.fiscal_late_coordinate_proposal WHERE review_id=r.id AND owner_id=auth.uid() ORDER BY submitted_at DESC,id DESC LIMIT 1)
   THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SAVED_CANDIDATE_EXISTING_REVIEW'); END IF;
  IF prior.evidence_submission_digest IS DISTINCT FROM (SELECT submission_digest FROM private.fiscal_owner_holdings_evidence_submission WHERE scope_id=prior.holdings_scope_id AND owner_id=auth.uid() ORDER BY submitted_at DESC,id DESC LIMIT 1)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SAVED_CANDIDATE_EXISTING_EVIDENCE'); END IF;
  RETURN jsonb_build_object('success',true,'import_reference',prior.id,'candidate_reference',c.id,'review_reference',r.id,'manifest_digest',r.manifest_digest,
   'proposal_digest',prior.proposal_digest,'scope_reference',prior.holdings_scope_id,'scope_digest',prior.holdings_scope_digest,'submission_digest',prior.evidence_submission_digest,
   'imported_count',prior.imported_count,'replay',true,'owner_documents_verified',false,'historically_certified',false,'opening_applied',false,'receipt_created',false,'ready',false);
 END IF;
 -- Never replace an already-entered canonical owner review. Only an
 -- explicit fresh import can create the initial canonical account decisions.
 IF EXISTS(SELECT 1 FROM private.fiscal_late_coordinate_proposal WHERE review_id=r.id AND owner_id=auth.uid())
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SAVED_CANDIDATE_EXISTING_REVIEW'); END IF;
 FOR coord IN SELECT x FROM jsonb_array_elements(r.manifest)x WHERE x->>'group'='treasury' AND x->>'kind'='account' LOOP
  key:=md5(r.id::text||':'||(coord->>'branch_id')||':'||(coord->>'id'));decision:=jsonb_build_object('mode','defer_unverified');
  SELECT x INTO candidate FROM jsonb_array_elements(c.choices)x WHERE x->>'account_id'=coord->>'id' AND x->>'branch_id'=coord->>'branch_id';
  IF FOUND THEN
   SELECT x INTO source_row FROM jsonb_array_elements(source->'rows')x WHERE x->>'account_id'=coord->>'id' AND x->>'branch_id'=coord->>'branch_id';
   IF NOT FOUND OR source_row->>'account_digest' IS DISTINCT FROM candidate->>'account_digest' OR source_row->>'currency' IS DISTINCT FROM candidate->>'currency'
    OR coord->'account'->>'scope_valid' IS DISTINCT FROM 'true' OR coord->'account'->>'type' IS DISTINCT FROM candidate->>'account_type'
   THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SAVED_CANDIDATE_ACCOUNT_MISMATCH'); END IF;
   IF candidate->>'mode'='document_candidate' THEN
    IF length(candidate->>'reference')<3 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SAVED_CANDIDATE_REFERENCE_REQUIRED'); END IF;
    decision:=jsonb_build_object('mode','owner_document_candidate','amount',candidate->'amount','opening_date',a.through_date+1,'reference',candidate->>'reference');
   ELSIF candidate->>'mode'='new_reporting_zero' THEN
    IF source_row->>'zero_eligible' IS DISTINCT FROM 'true' OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(late_result->'accounts')x WHERE x->>'key'=key AND x->>'reporting_zero_candidate_available'='true')
    THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SAVED_CANDIDATE_ZERO_UNSUPPORTED'); END IF;
    decision:=jsonb_build_object('mode','default_zero_unverified','amount',0,'reason','Owner selected new reporting zero in the saved opening proposal');
   ELSIF candidate->>'mode'<>'unavailable' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SAVED_CANDIDATE_MODE_UNKNOWN'); END IF;
   count_bound:=count_bound+1;
  END IF;
  account_decisions:=account_decisions||jsonb_build_object(key,decision);
 END LOOP;
 IF count_bound<>jsonb_array_length(c.choices) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SAVED_CANDIDATE_SCOPE_UNSUPPORTED'); END IF;
 FOREACH b IN ARRAY a.branch_scope LOOP
  branch_decisions:=branch_decisions||jsonb_build_object(b::text,jsonb_build_object('gl','preserve_known','settlements','preserve_known','parties','preserve_known','stock','preserve_known','open_work','preserve_known'));
 END LOOP;
 -- Atomic nested transaction: if ANY canonical save or binding fails,
 -- roll back every inserted proposal/scope/evidence record.
 BEGIN
  posted:=public.save_fiscal_late_coordinate_proposal(p_branch_id,a.id,a.source_digest,r.id,r.manifest_digest,p_request_id,jsonb_build_object('accounts',account_decisions,'branches',branch_decisions));
  IF posted->>'success' IS DISTINCT FROM 'true' OR posted->>'proposal_digest' IS NULL THEN RAISE EXCEPTION 'FISCAL_SAVED_CANDIDATE_PROPOSAL_FAILED'; END IF;
  prepared:=public.prepare_fiscal_owner_holdings_evidence(p_branch_id,'late_coordinate_review',r.id,r.manifest_digest,p_request_id);
  IF prepared->>'success' IS DISTINCT FROM 'true' OR prepared->>'scope_reference' IS NULL OR prepared->>'scope_digest' IS NULL
  THEN RAISE EXCEPTION 'FISCAL_SAVED_CANDIDATE_HOLDINGS_FAILED'; END IF;
  h:=private.fiscal_owner_holdings_scope_for_owner(p_branch_id,(prepared->>'scope_reference')::uuid,prepared->>'scope_digest');
  IF h.id IS NULL OR EXISTS(SELECT 1 FROM private.fiscal_owner_holdings_evidence_submission WHERE scope_id=h.id AND owner_id=auth.uid())
  THEN RAISE EXCEPTION 'FISCAL_SAVED_CANDIDATE_EXISTING_EVIDENCE'; END IF;
  FOR candidate IN SELECT x FROM jsonb_array_elements(c.choices)x LOOP
   SELECT x INTO holding_coord FROM jsonb_array_elements(h.coordinates)x WHERE x->>'kind'='treasury' AND x->>'id'=candidate->>'account_id' AND x->>'branch_id'=candidate->>'branch_id';
   IF NOT FOUND OR holding_coord->>'scope_valid' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'FISCAL_SAVED_CANDIDATE_HOLDINGS_MISMATCH'; END IF;
   holding_key:=md5(h.id::text||':treasury:'||(holding_coord->>'branch_id')||':'||(holding_coord->>'id'));
   decision:=CASE WHEN candidate->>'mode'='document_candidate' THEN jsonb_build_object('mode','document_candidate',
    'document_date',candidate->>'document_date','reference',candidate->>'reference','document_amount',candidate->>'amount','document_currency',candidate->>'currency')
    ELSE jsonb_build_object('mode','unavailable') END;
   evidence_entries:=evidence_entries||jsonb_build_object(holding_key,decision);
  END LOOP;
  submitted:=public.save_fiscal_owner_holdings_evidence(p_branch_id,h.id,h.scope_digest,p_request_id,evidence_entries);
  IF submitted->>'success' IS DISTINCT FROM 'true' OR submitted->>'submission_digest' IS NULL
  THEN RAISE EXCEPTION 'FISCAL_SAVED_CANDIDATE_EVIDENCE_FAILED'; END IF;
  current_source:=private.owner_period_opening_candidate_scope(p_branch_id,a.period_start,a.through_date);
  IF current_source->>'scope_digest' IS DISTINCT FROM c.scope_digest OR current_source->'latest'->>'reference' IS DISTINCT FROM c.id::text THEN RAISE EXCEPTION 'FISCAL_SAVED_CANDIDATE_SOURCE_CHANGED'; END IF;
  INSERT INTO private.fiscal_owner_saved_candidate_import(organization_id,owner_id,request_id,candidate_id,candidate_scope_digest,candidate_choices_digest,late_review_id,late_manifest_digest,
   proposal_digest,holdings_scope_id,holdings_scope_digest,evidence_submission_digest,imported_count)
  VALUES(a.organization_id,auth.uid(),p_request_id,c.id,c.scope_digest,c.choices_digest,r.id,r.manifest_digest,posted->>'proposal_digest',h.id,h.scope_digest,submitted->>'submission_digest',count_bound) RETURNING * INTO prior;
 EXCEPTION WHEN OTHERS THEN RAISE LOG 'owner saved candidate import SQLSTATE %',SQLSTATE;RETURN jsonb_build_object('success',false,'error','FISCAL_SAVED_CANDIDATE_IMPORT_FAILED');
 END;
 RETURN jsonb_build_object('success',true,'import_reference',prior.id,'candidate_reference',c.id,'review_reference',r.id,'manifest_digest',r.manifest_digest,
  'proposal_digest',prior.proposal_digest,'scope_reference',prior.holdings_scope_id,'scope_digest',prior.holdings_scope_digest,'submission_digest',prior.evidence_submission_digest,
  'imported_count',prior.imported_count,'replay',false,'owner_documents_verified',false,'historically_certified',false,'opening_applied',false,'receipt_created',false,'ready',false);
END $$;
REVOKE ALL ON FUNCTION public.import_fiscal_owner_saved_opening_candidates(uuid,uuid,text,uuid,text,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.import_fiscal_owner_saved_opening_candidates(uuid,uuid,text,uuid,text,uuid,uuid) TO authenticated;
COMMIT;
