-- Atomic owner receipt dry-run. Diagnostic materialization only; no activation.
-- Binds current exact scope, revision, owner choices and immutable evidence.
-- Never posts a balance, creates a real receipt, certifies a late archive or
-- marks physical/documentary evidence independently verified.
BEGIN;
CREATE TABLE private.fiscal_owner_atomic_dry_run(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL REFERENCES public.organizations(id),owner_id uuid NOT NULL REFERENCES public.users(id),
 scope_id uuid NOT NULL REFERENCES private.fiscal_owner_holdings_evidence_scope(id),request_id uuid NOT NULL,scope_digest text NOT NULL,
 source_class text NOT NULL CHECK(source_class IN('selected_period_review','late_coordinate_review')),source_review_id uuid NOT NULL,
 proposal_digest text NOT NULL,period_start date NOT NULL,through_date date NOT NULL,
 revisions jsonb NOT NULL CHECK(jsonb_typeof(revisions)='object'),coordinate_acceptances jsonb NOT NULL CHECK(jsonb_typeof(coordinate_acceptances)='array'),
 evidence_refs jsonb NOT NULL CHECK(jsonb_typeof(evidence_refs)='array'),archive_source_acceptance jsonb NOT NULL CHECK(jsonb_typeof(archive_source_acceptance)='object'),manifest_digest text NOT NULL CHECK(manifest_digest~'^[0-9a-f]{32}$'),
 summary jsonb NOT NULL CHECK(jsonb_typeof(summary)='object'),prepared_at timestamptz NOT NULL DEFAULT statement_timestamp(),UNIQUE(scope_id,request_id)
);
ALTER TABLE private.fiscal_owner_atomic_dry_run ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_owner_atomic_dry_run FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_owner_atomic_dry_run_immutable BEFORE UPDATE OR DELETE ON private.fiscal_owner_atomic_dry_run FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

CREATE FUNCTION public.prepare_fiscal_owner_atomic_dry_run(p_branch_id uuid,p_scope_id uuid,p_scope_digest text,p_request_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE h private.fiscal_owner_holdings_evidence_scope%ROWTYPE;src jsonb;coords jsonb;expected_revs jsonb;revs jsonb;
 selected private.fiscal_selected_period_owner_review%ROWTYPE;coverage private.fiscal_whole_scope_coverage%ROWTYPE;
 late private.fiscal_late_coordinate_review%ROWTYPE;proposal private.fiscal_late_coordinate_proposal%ROWTYPE;archive private.fiscal_late_observed_archive%ROWTYPE;
 proposal_hash text;choices jsonb;latest_base text;old private.fiscal_owner_atomic_dry_run%ROWTYPE;
 accepted jsonb:='[]';refs jsonb:='[]';summary jsonb;digest text;archive_acceptance jsonb:='{}';registry_complete boolean:=true;
 bound_count integer:=0;document_count integer:=0;matched_count integer:=0;zero_count integer:=0;missing_count integer:=0;obligation_count integer:=0;invalid_count integer:=0;
BEGIN
 IF p_request_id IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ATOMIC_REQUEST_REQUIRED'); END IF;
 h:=private.fiscal_owner_holdings_scope_for_owner(p_branch_id,p_scope_id,p_scope_digest);
 IF h.id IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_SCOPE_UNKNOWN'); END IF;
 src:=private.fiscal_owner_holdings_review_source(p_branch_id,h.source_class,h.source_review_id,h.source_digest);
 IF src->>'success' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error',src->>'error'); END IF;
 -- Organization lock is acquired by source recheck. Hold all canonical branch
 -- revisions before reading the final immutable review/submission candidates.
 revs:=private.fiscal_scope_revisions(h.organization_id,h.branch_scope);
 IF NOT private.fiscal_stage_owner(h.organization_id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_SCOPE_CHANGED'); END IF;
 IF revs IS NULL THEN
  IF h.source_class<>'late_coordinate_review' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_SCOPE_CHANGED'); END IF;
  registry_complete:=false;
  -- Existing rows were locked by fiscal_scope_revisions. Missing registry
  -- members are explicit nulls, never initialized or treated as revision zero.
  SELECT jsonb_object_agg(b::text,to_jsonb(r.evidence_revision)) INTO revs FROM unnest(h.branch_scope)b
   LEFT JOIN private.fiscal_period_registry r ON r.organization_id=h.organization_id AND r.branch_id=b;
  IF revs IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_SCOPE_CHANGED'); END IF;
 END IF;
 IF h.source_class='selected_period_review' THEN
  SELECT * INTO selected FROM private.fiscal_selected_period_owner_review WHERE id=h.source_review_id AND owner_id=auth.uid() AND organization_id=h.organization_id AND source_digest=h.source_digest;
  IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ATOMIC_REVIEW_STALE'); END IF;
  SELECT * INTO coverage FROM private.fiscal_whole_scope_coverage WHERE id=selected.coverage_id AND organization_id=h.organization_id AND owner_id=auth.uid() AND coverage_digest=selected.coverage_digest;
  IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ATOMIC_REVIEW_STALE'); END IF;
  expected_revs:=coverage.revisions;proposal_hash:=selected.proposal_digest;choices:=selected.choices;
  -- Exact immutable selected coverage and recorded GL/party/inventory manifests;
  -- identity/digest acceptance is not a physical or full historical opening.
  archive_acceptance:=jsonb_build_object('class','selected_period_observation','coverage_reference',coverage.id,'coverage_digest',coverage.coverage_digest,
   'recorded_gl_archive_digest',md5(coverage.recorded_gl_archive::text),'party_manifest_digest',md5(coverage.party_source_manifest::text),
   'inventory_manifest_digest',md5(coverage.inventory_source_manifest::text),
   'recorded_gl_branch_count',(SELECT count(*) FROM jsonb_each(coverage.recorded_gl_archive)e WHERE e.value->>'available'='true'),
   'unresolved_old_dates',(coverage.summary->>'saved_missing_dates')::bigint+(coverage.summary->>'saved_duplicate_dates')::bigint+(coverage.summary->>'saved_invalid_dates')::bigint);
 ELSE
  SELECT * INTO late FROM private.fiscal_late_coordinate_review WHERE id=h.source_review_id AND owner_id=auth.uid() AND manifest_digest=h.source_digest;
  IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ATOMIC_REVIEW_STALE'); END IF;
  SELECT * INTO archive FROM private.fiscal_late_observed_archive WHERE id=late.archive_id AND organization_id=h.organization_id AND owner_id=auth.uid() AND branch_scope=h.branch_scope;
  IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ATOMIC_REVIEW_STALE'); END IF;
  SELECT p.proposal_digest INTO latest_base FROM private.fiscal_late_opening_proposal p WHERE p.archive_id=archive.id AND p.owner_id=auth.uid() ORDER BY p.submitted_at DESC,p.id DESC LIMIT 1;
  IF latest_base IS DISTINCT FROM late.base_proposal_digest THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ATOMIC_REVIEW_STALE'); END IF;
  SELECT * INTO proposal FROM private.fiscal_late_coordinate_proposal WHERE review_id=late.id AND owner_id=auth.uid() AND manifest_digest=late.manifest_digest ORDER BY submitted_at DESC,id DESC LIMIT 1;
  IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ATOMIC_COORDINATE_CHOICES_REQUIRED'); END IF;
  IF proposal.proposal_digest IS DISTINCT FROM md5(jsonb_build_object('review',late.id,'archive',archive.id,'manifest',late.manifest_digest,'base_proposal_digest',late.base_proposal_digest,'owner',auth.uid(),'choices',proposal.choices)::text)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ATOMIC_REVIEW_STALE'); END IF;
  expected_revs:=late.registry_revisions;proposal_hash:=proposal.proposal_digest;choices:=proposal.choices;
  -- Accept only references to original immutable late-observed saved closes;
  -- preserve every missing/conflicting date in the bound digest.
  SELECT jsonb_build_object('class','late_observed_saved_closes','archive_reference',archive.id,'archive_digest',archive.source_digest,
    'saved_source_map_digest',md5(COALESCE(jsonb_agg(jsonb_build_object('branch',c.branch_id,'date',c.business_date,'status',c.source_status,'source_id',c.source_id,'source_digest',c.source_digest)
      ORDER BY c.branch_id,c.business_date)::text,'[]')),
    'pinned_consistent_days',count(*) FILTER(WHERE c.source_status='recorded_consistent'),
    'unresolved_old_dates',count(*) FILTER(WHERE c.source_status<>'recorded_consistent')) INTO archive_acceptance
  FROM private.fiscal_late_observed_close c WHERE c.archive_id=archive.id;
 END IF;
 IF revs IS DISTINCT FROM expected_revs THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ATOMIC_REVIEW_STALE'); END IF;
 -- Recheck exact source and coordinate digest under the same locks. This is
 -- current source identity, not a statement of historical or physical value.
 src:=private.fiscal_owner_holdings_review_source(p_branch_id,h.source_class,h.source_review_id,h.source_digest);
 IF src->>'success' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error',src->>'error'); END IF;
 coords:=private.fiscal_owner_holdings_coordinates(h.organization_id,h.branch_scope,src->'seed');
 IF coords->>'success' IS DISTINCT FROM 'true' OR coords->'coordinates' IS DISTINCT FROM h.coordinates
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_SCOPE_CHANGED'); END IF;
 -- Pin every actual latest submission. An explicit unavailable is not an
 -- omitted coordinate. An owner document is not independent source proof.
 IF EXISTS(SELECT 1 FROM private.fiscal_owner_holdings_evidence_submission s WHERE s.scope_id=h.id
  AND (s.owner_id<>auth.uid() OR s.scope_digest<>h.scope_digest OR s.submission_digest IS DISTINCT FROM
   md5(jsonb_build_object('scope',h.id,'scope_digest',h.scope_digest,'owner',auth.uid(),'entries',s.entries)::text)))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ATOMIC_EVIDENCE_CHANGED'); END IF;
 WITH coordinates AS MATERIALIZED(
  SELECT x coordinate,md5(h.id::text||':'||(x->>'kind')||':'||(x->>'branch_id')||':'||(x->>'id')) key,
    CASE WHEN h.source_class='late_coordinate_review' THEN choices->'accounts'->md5(late.id::text||':'||(x->>'branch_id')||':'||(x->>'id')) END decision,
    bs.currency currency_code
  FROM jsonb_array_elements(h.coordinates)x LEFT JOIN public.branch_settings bs ON bs.branch_id=(x->>'branch_id')::uuid
 ), latest AS MATERIALIZED(
  SELECT DISTINCT ON(e.key) e.key,e.value candidate,s.id submission,s.submission_digest
  FROM private.fiscal_owner_holdings_evidence_submission s CROSS JOIN LATERAL jsonb_each(s.entries)e
  WHERE s.scope_id=h.id AND s.owner_id=auth.uid() AND s.scope_digest=h.scope_digest
  ORDER BY e.key,s.submitted_at DESC,s.id DESC
 ), classified AS MATERIALIZED(
 SELECT c.*,l.candidate,l.submission,l.submission_digest,
  CASE
   WHEN c.coordinate->>'scope_valid' IS DISTINCT FROM 'true' THEN 'contradictory_scope'
   WHEN c.coordinate->>'kind'<>'treasury' THEN 'preserve_operational_source_unassessed'
   WHEN l.candidate->>'mode'='document_candidate' AND c.decision->>'mode'='owner_document_candidate'
    AND c.coordinate->>'document_type' IN('cash_count','bank_statement')
    AND l.candidate->>'document_date'=(h.through_date+1)::text AND l.candidate->>'document_currency'=c.currency_code
    AND CASE WHEN COALESCE(pg_input_is_valid(l.candidate->>'document_amount','numeric'),false)
       AND jsonb_typeof(c.decision->'amount')='number' THEN (l.candidate->>'document_amount')::numeric=(c.decision->>'amount')::numeric ELSE false END
    AND c.decision->>'opening_date'=(h.through_date+1)::text AND l.candidate->>'reference'=btrim(c.decision->>'reference')
   THEN 'owner_reporting_document_bound_unverified'
   WHEN h.source_class='late_coordinate_review' AND c.coordinate->>'document_type'='cash_count' AND l.candidate->>'mode'='unavailable'
    AND c.decision->>'mode'='default_zero_unverified' AND c.decision->'amount'='0'::jsonb
    AND EXISTS(SELECT 1 FROM private.fiscal_late_observed_close old_close WHERE old_close.archive_id=archive.id
      AND old_close.branch_id::text=c.coordinate->>'branch_id' AND old_close.business_date=h.through_date AND old_close.source_status='missing')
   THEN 'owner_reporting_zero_bound_unverified'
   WHEN l.candidate->>'mode'='document_candidate' AND l.candidate->>'document_date_class'='later_document_candidate' THEN 'late_document_not_boundary'
   WHEN l.candidate->>'mode'='document_candidate' THEN 'document_choice_not_bound'
   WHEN l.candidate->>'mode'='unavailable' THEN 'owner_explicit_unavailable'
   ELSE 'unreviewed_evidence'
  END source_status
 FROM coordinates c LEFT JOIN latest l ON l.key=c.key
 )
 SELECT COALESCE(jsonb_agg(jsonb_build_object('key',c.key,'kind',c.coordinate->>'kind','branch_id',c.coordinate->>'branch_id',
  'coordinate_digest',c.coordinate->>'digest','linked_digest',c.coordinate->>'linked_digest','source_status',c.source_status,
  'historical_amount_verified',false,'operational_balance_changed',false,'owner_evidence_status',c.candidate->>'mode','owner_choice_mode',c.decision->>'mode') ORDER BY c.key),'[]'::jsonb),
 COALESCE(jsonb_agg(jsonb_build_object('coordinate',c.key,'submission',c.submission,'digest',c.submission_digest) ORDER BY c.key) FILTER(WHERE c.submission IS NOT NULL),'[]'::jsonb),
 count(*) FILTER(WHERE c.source_status<>'contradictory_scope')::integer,
 count(*) FILTER(WHERE c.coordinate->>'kind'='treasury' AND c.candidate->>'mode'='document_candidate')::integer,
 count(*) FILTER(WHERE c.source_status='owner_reporting_document_bound_unverified')::integer,
 count(*) FILTER(WHERE c.source_status='owner_reporting_zero_bound_unverified')::integer,
 count(*) FILTER(WHERE c.coordinate->>'kind'='treasury' AND c.source_status NOT IN('contradictory_scope','owner_reporting_document_bound_unverified','owner_reporting_zero_bound_unverified'))::integer,
 count(*) FILTER(WHERE c.source_status='preserve_operational_source_unassessed')::integer,
 count(*) FILTER(WHERE c.source_status='contradictory_scope')::integer
 INTO accepted,refs,bound_count,document_count,matched_count,zero_count,missing_count,obligation_count,invalid_count FROM classified c;
 IF jsonb_array_length(accepted)<>jsonb_array_length(h.coordinates) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_SCOPE_CHANGED'); END IF;
 summary:=jsonb_build_object('scope_reference',h.id,'scope_digest',h.scope_digest,'review_reference',h.source_review_id,'source_digest',h.source_digest,'coordinate_count',jsonb_array_length(h.coordinates),'current_source_coordinates_bound',bound_count,
 'owner_document_candidates',document_count,'owner_reporting_document_choices_bound',matched_count,'owner_reporting_zero_choices_bound',zero_count,'treasury_choices_unresolved',missing_count,
 'known_obligation_coordinates_preserved_unassessed',obligation_count,'invalid_scope_coordinates',invalid_count,
 'source_class',h.source_class,'period_start',h.period_start,'through_date',h.through_date,'opening_date',h.through_date+1,
 'pinned_consistent_days',archive_acceptance->'pinned_consistent_days','recorded_gl_branch_count',archive_acceptance->'recorded_gl_branch_count','unresolved_old_dates',archive_acceptance->'unresolved_old_dates','known_obligations_preserved',true,'owner_document_independently_verified',false,'historical_amounts_verified',false,'whole_holdings_assessed',false,
 'registry_revision_scope_complete',registry_complete,'writer_fence_complete',false,'archive_complete',false,'owner_confirmation_available',false,'ready',false,'opening_applied',false,'receipt_created',false);
 digest:=md5(jsonb_build_object('scope',h.id,'scope_digest',h.scope_digest,'owner',auth.uid(),'source_class',h.source_class,
 'review',h.source_review_id,'proposal_digest',proposal_hash,'revisions',revs,'coordinates',accepted,'evidence_refs',refs,'archive_source_acceptance',archive_acceptance,'summary',summary)::text);
 SELECT * INTO old FROM private.fiscal_owner_atomic_dry_run WHERE scope_id=h.id AND request_id=p_request_id;
 IF FOUND THEN
  IF old.owner_id<>auth.uid() OR old.manifest_digest<>digest OR old.scope_digest<>p_scope_digest THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ATOMIC_DRY_RUN_STALE'); END IF;
  RETURN summary||jsonb_build_object('success',true,'dry_run_reference',old.id,'dry_run_digest',digest,'replay',true,'prepared_at',old.prepared_at);
 END IF;
 INSERT INTO private.fiscal_owner_atomic_dry_run(organization_id,owner_id,scope_id,request_id,scope_digest,source_class,source_review_id,proposal_digest,period_start,through_date,revisions,coordinate_acceptances,evidence_refs,archive_source_acceptance,manifest_digest,summary)
 VALUES(h.organization_id,auth.uid(),h.id,p_request_id,p_scope_digest,h.source_class,h.source_review_id,proposal_hash,h.period_start,h.through_date,revs,accepted,refs,archive_acceptance,digest,summary) RETURNING * INTO old;
 RETURN summary||jsonb_build_object('success',true,'dry_run_reference',old.id,'dry_run_digest',digest,'replay',false,'prepared_at',old.prepared_at);
EXCEPTION WHEN lock_not_available THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SOURCE_SCOPE_BUSY');
WHEN OTHERS THEN RAISE LOG 'fiscal owner atomic dry run SQLSTATE %',SQLSTATE;RETURN jsonb_build_object('success',false,'error','FISCAL_ATOMIC_DRY_RUN_FAILED');
END; $$;
REVOKE ALL ON FUNCTION public.prepare_fiscal_owner_atomic_dry_run(uuid,uuid,text,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.prepare_fiscal_owner_atomic_dry_run(uuid,uuid,text,uuid) TO authenticated;
COMMIT;
