
-- One actual owner-facing recorded-source preparation, not a seal.
BEGIN;
CREATE TABLE private.fiscal_owner_program_balance_bundle(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,owner_id uuid NOT NULL,scope_id uuid NOT NULL REFERENCES private.fiscal_owner_holdings_evidence_scope(id),scope_digest text NOT NULL,
 review_id uuid NOT NULL REFERENCES private.fiscal_late_coordinate_review(id),review_digest text NOT NULL,archive_id uuid NOT NULL REFERENCES private.fiscal_late_observed_archive(id),archive_digest text NOT NULL,
 request_id uuid NOT NULL,observation_id uuid NOT NULL REFERENCES private.fiscal_late_existing_event_observation(id),core_id uuid NOT NULL REFERENCES private.fiscal_late_existing_core_projection(id),
 cash_id uuid NOT NULL REFERENCES private.fiscal_late_cash_reconciliation(id),party_id uuid NOT NULL REFERENCES private.fiscal_late_party_obligation_projection(id),stock_id uuid NOT NULL REFERENCES private.fiscal_late_stock_carry_projection(id),
 source_digest text NOT NULL CHECK(source_digest~'^[0-9a-f]{32}$'),summary jsonb NOT NULL CHECK(jsonb_typeof(summary)='object'),prepared_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 UNIQUE(scope_id,request_id)
);
ALTER TABLE private.fiscal_owner_program_balance_bundle ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_owner_program_balance_bundle FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_owner_program_balance_bundle_immutable BEFORE UPDATE OR DELETE ON private.fiscal_owner_program_balance_bundle FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

CREATE FUNCTION private.fiscal_owner_program_balance_result(p private.fiscal_owner_program_balance_bundle,p_replay boolean)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT jsonb_build_object('success',true,'bundle_reference',p.id,'bundle_digest',p.source_digest,'scope_reference',p.scope_id,'scope_digest',p.scope_digest,'summary',p.summary,
  'prepared_at',p.prepared_at,'replay',p_replay,'program_recorded_sources_prepared',true,'known_obligations_preserved',true,'external_documents_required',jsonb_build_array('cash_count','bank_statement','card_provider_statements'),
  'historically_certified',false,'operational_balance_changed',false,'opening_applied',false,'receipt_created',false,'source_financial_complete',false,'ready',false)
$$;
REVOKE ALL ON FUNCTION private.fiscal_owner_program_balance_result(private.fiscal_owner_program_balance_bundle,boolean) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.prepare_fiscal_owner_program_balances(p_branch_id uuid,p_scope_id uuid,p_scope_digest text,p_request_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE h private.fiscal_owner_holdings_evidence_scope%ROWTYPE;v private.fiscal_late_coordinate_review%ROWTYPE;a private.fiscal_late_observed_archive%ROWTYPE;r private.fiscal_owner_program_balance_bundle%ROWTYPE;
 recheck jsonb;o jsonb;c jsonb;cash jsonb;party jsonb;stock jsonb;summary jsonb;digest text;stage text:='scope';
BEGIN
 IF p_request_id IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROGRAM_REQUEST_REQUIRED'); END IF;
 h:=private.fiscal_owner_holdings_scope_for_owner(p_branch_id,p_scope_id,p_scope_digest);
 IF h.id IS NULL OR h.source_class<>'late_coordinate_review' OR NOT private.fiscal_late_coordinate_permissions() THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROGRAM_OWNER_SCOPE_REQUIRED'); END IF;
 recheck:=private.fiscal_owner_holdings_review_source(p_branch_id,h.source_class,h.source_review_id,h.source_digest);
 IF recheck->>'success' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROGRAM_SOURCE_CHANGED'); END IF;
 SELECT * INTO v FROM private.fiscal_late_coordinate_review WHERE id=h.source_review_id AND owner_id=auth.uid() AND manifest_digest=h.source_digest;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROGRAM_OWNER_SCOPE_REQUIRED'); END IF;
 a:=private.fiscal_late_archive_for_owner(p_branch_id,v.archive_id,v.archive_digest);
 IF a.id IS NULL OR a.organization_id IS DISTINCT FROM h.organization_id OR a.branch_scope IS DISTINCT FROM h.branch_scope THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROGRAM_OWNER_SCOPE_REQUIRED'); END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(h.id::text||':program:'||p_request_id::text,0));
 stage:='date_sources';o:=private.fiscal_prepare_late_existing_event_observation(p_branch_id,a.id,a.source_digest,p_request_id);
 IF o->>'success' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'FISCAL_PROGRAM_SUBSOURCE_FAILED'; END IF;
 stage:='journal_inventory';c:=private.fiscal_prepare_late_existing_core_projection(p_branch_id,(o->>'observation_reference')::uuid,p_request_id);
 IF c->>'success' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'FISCAL_PROGRAM_SUBSOURCE_FAILED'; END IF;
 stage:='treasury_drawer';cash:=private.fiscal_prepare_late_cash_reconciliation(p_branch_id,(o->>'observation_reference')::uuid,p_request_id);
 IF cash->>'success' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'FISCAL_PROGRAM_SUBSOURCE_FAILED'; END IF;
 stage:='party_obligations';party:=private.fiscal_prepare_late_party_obligation_projection(p_branch_id,(o->>'observation_reference')::uuid,(c->>'projection_reference')::uuid,p_request_id);
 IF party->>'success' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'FISCAL_PROGRAM_SUBSOURCE_FAILED'; END IF;
 stage:='stock_carry';stock:=private.fiscal_prepare_late_stock_carry_projection(p_branch_id,(o->>'observation_reference')::uuid,(c->>'projection_reference')::uuid,p_request_id);
 IF stock->>'success' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'FISCAL_PROGRAM_SUBSOURCE_FAILED'; END IF;
 stage:='scope_recheck';recheck:=private.fiscal_owner_holdings_review_source(p_branch_id,h.source_class,h.source_review_id,h.source_digest);
 IF recheck->>'success' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'FISCAL_PROGRAM_SUBSOURCE_FAILED'; END IF;
 summary:=jsonb_build_object('recorded_event_count',o->'event_count','unresolved_event_count',o->'unresolved_count','verified_journal_count',c->'verified_journal_count','verified_inventory_movement_count',c->'verified_inventory_count',
  'quantity_only_movement_count',c->'quantity_only_count','unresolved_core_count',c->'unresolved_count','verified_cash_groups',cash->'verified_count','unresolved_cash_groups',cash->'unresolved_count',
  'party_count',party->'party_count','reconciled_party_count',party->'reconciled_count','no_recorded_party_count',party->'no_recorded_obligation_count','unresolved_party_count',party->'unresolved_count','party_scope_blockers',party->'scope_blockers',
  'stock_coordinate_count',stock->'coordinate_count','stock_quantity_known_count',stock->'quantity_known_count','stock_value_known_count',stock->'value_known_count','stock_scope_issue_count',stock->'scope_issue_count');
 digest:=md5(jsonb_build_object('scope',h.scope_digest,'review',v.manifest_digest,'archive',a.source_digest,'observation',o->>'manifest_digest','core',c->>'projection_digest','cash',cash->>'reconciliation_digest','party',party->>'projection_digest','stock',stock->>'projection_digest','summary',summary)::text);
 SELECT * INTO r FROM private.fiscal_owner_program_balance_bundle WHERE scope_id=h.id AND request_id=p_request_id;
 IF FOUND THEN
  IF r.owner_id IS DISTINCT FROM auth.uid() OR r.source_digest IS DISTINCT FROM digest OR r.scope_digest IS DISTINCT FROM h.scope_digest OR r.review_id IS DISTINCT FROM v.id THEN RAISE EXCEPTION 'FISCAL_PROGRAM_SUBSOURCE_FAILED'; END IF;
  RETURN private.fiscal_owner_program_balance_result(r,true);
 END IF;
 INSERT INTO private.fiscal_owner_program_balance_bundle(organization_id,owner_id,scope_id,scope_digest,review_id,review_digest,archive_id,archive_digest,request_id,observation_id,core_id,cash_id,party_id,stock_id,source_digest,summary)
 VALUES(h.organization_id,auth.uid(),h.id,h.scope_digest,v.id,v.manifest_digest,a.id,a.source_digest,p_request_id,(o->>'observation_reference')::uuid,(c->>'projection_reference')::uuid,(cash->>'reconciliation_reference')::uuid,(party->>'projection_reference')::uuid,(stock->>'projection_reference')::uuid,digest,summary) RETURNING * INTO r;
 RETURN private.fiscal_owner_program_balance_result(r,false);
EXCEPTION WHEN OTHERS THEN RAISE LOG 'program source preparation failed stage % SQLSTATE %',stage,SQLSTATE;
 RETURN jsonb_build_object('success',false,'error','FISCAL_PROGRAM_SOURCE_PREPARATION_FAILED','stage',stage,'ready',false,'receipt_created',false);
END $$;
REVOKE ALL ON FUNCTION public.prepare_fiscal_owner_program_balances(uuid,uuid,text,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.prepare_fiscal_owner_program_balances(uuid,uuid,text,uuid) TO authenticated;

CREATE FUNCTION public.get_fiscal_owner_program_balance_page(p_branch_id uuid,p_scope_id uuid,p_scope_digest text,p_bundle_id uuid,p_bundle_digest text,p_keys text[])
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE h private.fiscal_owner_holdings_evidence_scope%ROWTYPE;r private.fiscal_owner_program_balance_bundle%ROWTYPE;coord jsonb;k text;out_rows jsonb:='[]';pp private.fiscal_late_party_obligation_pin%ROWTYPE;n int;q int;v int;status text;amount numeric;current_amount numeric;
BEGIN
 h:=private.fiscal_owner_holdings_scope_for_owner(p_branch_id,p_scope_id,p_scope_digest);
 IF h.id IS NULL OR NOT private.fiscal_late_coordinate_permissions() THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROGRAM_OWNER_SCOPE_REQUIRED'); END IF;
 SELECT * INTO r FROM private.fiscal_owner_program_balance_bundle WHERE id=p_bundle_id AND source_digest=p_bundle_digest AND scope_id=h.id AND scope_digest=h.scope_digest AND owner_id=auth.uid() AND organization_id=h.organization_id;
 IF NOT FOUND OR p_keys IS NULL OR cardinality(p_keys) NOT BETWEEN 1 AND 50 OR cardinality(p_keys)<>(SELECT count(DISTINCT x) FROM unnest(p_keys)x)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROGRAM_PAGE_INVALID'); END IF;
 FOREACH k IN ARRAY p_keys LOOP
  SELECT x INTO coord FROM jsonb_array_elements(h.coordinates)x WHERE md5(h.id::text||':'||(x->>'kind')||':'||(x->>'branch_id')||':'||(x->>'id'))=k;
  IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROGRAM_COORDINATE_UNKNOWN'); END IF;
  status:='program_source_unresolved';amount:=NULL;current_amount:=NULL;n:=NULL;q:=NULL;v:=NULL;
  IF coord->>'scope_valid' IS DISTINCT FROM 'true' THEN status:='program_scope_unresolved';
  ELSIF coord->>'kind' IN('customer','supplier') THEN
   SELECT * INTO pp FROM private.fiscal_late_party_obligation_pin WHERE projection_id=r.party_id AND branch_id=(coord->>'branch_id')::uuid AND party_kind=coord->>'kind' AND party_id=(coord->>'id')::uuid;
   IF FOUND THEN status:=pp.status;IF pp.status='recorded_book_reconciled' THEN amount:=pp.recorded_old_book_candidate;current_amount:=pp.recorded_current_document_debt;END IF; END IF;
  ELSIF coord->>'kind'='warehouse' THEN
   SELECT count(*)::int,count(*) FILTER(WHERE quantity_status='recorded_quantity_reconciled')::int,count(*) FILTER(WHERE value_status='recorded_approved_price_candidate')::int INTO n,q,v
   FROM private.fiscal_late_stock_carry_pin WHERE projection_id=r.stock_id AND branch_id=(coord->>'branch_id')::uuid AND warehouse_id=(coord->>'id')::uuid;
   IF n=0 THEN status:='no_recorded_stock_coordinate';ELSIF v=n AND q=n THEN status:='recorded_stock_candidate';ELSIF q=n THEN status:='recorded_stock_quantity_only';END IF;
  ELSIF coord->>'kind' IN('treasury','settlement') THEN status:='external_document_required';
  END IF;
  out_rows:=out_rows||jsonb_build_array(jsonb_build_object('key',k,'status',status,'recorded_old_book_candidate',amount,'recorded_current_document_debt',current_amount,'stock_coordinates',n,'stock_quantity_known',q,'stock_value_known',v));
 END LOOP;
 RETURN jsonb_build_object('success',true,'scope_reference',h.id,'bundle_reference',r.id,'bundle_digest',r.source_digest,'rows',out_rows,'recorded_candidate_only',true,'historically_certified',false,'operational_balance_changed',false,'ready',false);
END $$;
REVOKE ALL ON FUNCTION public.get_fiscal_owner_program_balance_page(uuid,uuid,text,uuid,text,text[]) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_fiscal_owner_program_balance_page(uuid,uuid,text,uuid,text,text[]) TO authenticated;

CREATE TABLE private.fiscal_owner_final_review_binding(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,owner_id uuid NOT NULL,
 plan_id uuid NOT NULL REFERENCES private.fiscal_owner_reporting_opening_plan(id),plan_digest text NOT NULL,
 program_bundle_id uuid NOT NULL REFERENCES private.fiscal_owner_program_balance_bundle(id),program_digest text NOT NULL,
 card_candidate_id uuid NOT NULL REFERENCES private.owner_period_card_settlement_candidate(id),card_choices_digest text NOT NULL,card_scope_digest text NOT NULL,
 preview_digest text NOT NULL CHECK(preview_digest~'^[0-9a-f]{32}$'),request_id uuid NOT NULL,reviewed_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 UNIQUE(plan_id,request_id)
);
ALTER TABLE private.fiscal_owner_final_review_binding ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_owner_final_review_binding FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_owner_final_review_binding_immutable BEFORE UPDATE OR DELETE ON private.fiscal_owner_final_review_binding FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

CREATE FUNCTION private.fiscal_owner_final_review_preview(p_branch uuid,p_plan uuid,p_digest text)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE p private.fiscal_owner_reporting_opening_plan%ROWTYPE;h private.fiscal_owner_holdings_evidence_scope%ROWTYPE;b private.fiscal_owner_program_balance_bundle%ROWTYPE;c private.owner_period_card_settlement_candidate%ROWTYPE;recheck jsonb;card jsonb;digest text;can_bind boolean;
BEGIN
 SELECT * INTO p FROM private.fiscal_owner_reporting_opening_plan WHERE id=p_plan AND owner_id=auth.uid() AND line_manifest_digest=p_digest;
 IF NOT FOUND OR NOT private.fiscal_stage_owner(p.organization_id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_REVIEW_OWNER_REQUIRED'); END IF;
 h:=private.fiscal_owner_holdings_scope_for_owner(p_branch,p.scope_id,(SELECT scope_digest FROM private.fiscal_owner_holdings_evidence_scope WHERE id=p.scope_id));
 IF h.id IS NULL OR h.source_class<>'late_coordinate_review' OR h.source_review_id IS DISTINCT FROM p.source_review_id THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_REVIEW_OWNER_REQUIRED'); END IF;
 recheck:=private.fiscal_owner_holdings_review_source(p_branch,h.source_class,h.source_review_id,h.source_digest);
 IF recheck->>'success' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_REVIEW_SOURCE_CHANGED'); END IF;
 SELECT * INTO b FROM private.fiscal_owner_program_balance_bundle WHERE scope_id=h.id AND scope_digest=h.scope_digest AND review_id=p.source_review_id AND review_digest=h.source_digest AND owner_id=auth.uid() ORDER BY prepared_at DESC,id DESC LIMIT 1;
 card:=private.owner_period_card_settlement_scope(p_branch,p.period_start,p.through_date);
 IF card->>'success'='true' AND card->'latest'->>'scope_current'='true' THEN
  SELECT * INTO c FROM private.owner_period_card_settlement_candidate WHERE id=(card->'latest'->>'reference')::uuid AND organization_id=p.organization_id AND owner_id=auth.uid() AND scope_digest=card->>'scope_digest' AND account_scope_digest=card->>'account_scope_digest';
 END IF;
 can_bind:=b.id IS NOT NULL AND c.id IS NOT NULL AND c.scope_complete;
 digest:=md5(jsonb_build_object('plan',p.id,'plan_digest',p.line_manifest_digest,'scope',h.scope_digest,'program',b.id,'program_digest',b.source_digest,'card',c.id,'card_choices_digest',c.choices_digest,'card_scope',c.scope_digest)::text);
 RETURN jsonb_build_object('success',true,'plan_reference',p.id,'plan_digest',p.line_manifest_digest,'preview_digest',digest,
  'program_bundle_available',b.id IS NOT NULL,'program_bundle_reference',b.id,'program_bundle_digest',b.source_digest,'program_summary',b.summary,
  'card_proposal_available',c.id IS NOT NULL,'card_proposal_complete',coalesce(c.scope_complete,false),'card_scope_mode',c.scope_mode,'card_documented_count',c.documented_count,'card_expected_count',c.expected_count,'card_choices',c.choices,
  'card_candidate_reference',c.id,'card_choices_digest',c.choices_digest,'card_scope_digest',c.scope_digest,'can_bind_review',can_bind,
  'review_only',true,'historically_certified',false,'operational_balance_changed',false,'ready',false,'period_sealed',false,'receipt_created',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_owner_final_review_preview(uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.get_fiscal_owner_final_review_preview(p_branch_id uuid,p_plan_id uuid,p_plan_digest text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
BEGIN RETURN private.fiscal_owner_final_review_preview(p_branch_id,p_plan_id,p_plan_digest); END $$;
REVOKE ALL ON FUNCTION public.get_fiscal_owner_final_review_preview(uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_fiscal_owner_final_review_preview(uuid,uuid,text) TO authenticated;

CREATE FUNCTION public.bind_fiscal_owner_final_review(p_branch_id uuid,p_plan_id uuid,p_plan_digest text,p_preview_digest text,p_request_id uuid,p_reviewed boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE m jsonb;p private.fiscal_owner_reporting_opening_plan%ROWTYPE;r private.fiscal_owner_final_review_binding%ROWTYPE;
BEGIN
 IF p_reviewed IS DISTINCT FROM true OR p_request_id IS NULL OR p_preview_digest IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_REVIEW_CONFIRMATION_REQUIRED'); END IF;
 m:=private.fiscal_owner_final_review_preview(p_branch_id,p_plan_id,p_plan_digest);
 IF m->>'success' IS DISTINCT FROM 'true' THEN RETURN m; END IF;
 IF m->>'preview_digest' IS DISTINCT FROM p_preview_digest OR m->>'can_bind_review' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_REVIEW_EVIDENCE_CHANGED_OR_MISSING'); END IF;
 SELECT * INTO p FROM private.fiscal_owner_reporting_opening_plan WHERE id=p_plan_id AND owner_id=auth.uid() AND line_manifest_digest=p_plan_digest;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_REVIEW_OWNER_REQUIRED'); END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(p.id::text||':final-review:'||p_request_id::text,0));
 SELECT * INTO r FROM private.fiscal_owner_final_review_binding WHERE plan_id=p.id AND request_id=p_request_id;
 IF FOUND THEN
  IF r.owner_id IS DISTINCT FROM auth.uid() OR r.preview_digest IS DISTINCT FROM p_preview_digest THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_REVIEW_REQUEST_CONFLICT'); END IF;
 ELSE
  INSERT INTO private.fiscal_owner_final_review_binding(organization_id,owner_id,plan_id,plan_digest,program_bundle_id,program_digest,card_candidate_id,card_choices_digest,card_scope_digest,preview_digest,request_id)
  VALUES(p.organization_id,auth.uid(),p.id,p.line_manifest_digest,(m->>'program_bundle_reference')::uuid,m->>'program_bundle_digest',(m->>'card_candidate_reference')::uuid,m->>'card_choices_digest',m->>'card_scope_digest',p_preview_digest,p_request_id) RETURNING * INTO r;
 END IF;
 RETURN jsonb_build_object('success',true,'binding_reference',r.id,'preview_digest',r.preview_digest,'bound_card_candidate',r.card_candidate_id,'bound_program_bundle',r.program_bundle_id,
  'review_bound_only',true,'ready',false,'historically_certified',false,'operational_balance_changed',false,'period_sealed',false,'receipt_created',false);
END $$;
REVOKE ALL ON FUNCTION public.bind_fiscal_owner_final_review(uuid,uuid,text,text,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.bind_fiscal_owner_final_review(uuid,uuid,text,text,uuid,boolean) TO authenticated;

ALTER TABLE private.fiscal_prospective_receipt ADD COLUMN late_owner_final_review_binding_id uuid REFERENCES private.fiscal_owner_final_review_binding(id);
CREATE OR REPLACE FUNCTION private.fiscal_late_owner_plan_final_gate(p_branch uuid,p_plan uuid,p_digest text)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE p private.fiscal_owner_reporting_opening_plan%ROWTYPE;d private.fiscal_owner_atomic_dry_run%ROWTYPE;h private.fiscal_owner_holdings_evidence_scope%ROWTYPE;rechecked jsonb;revisions jsonb;adoption_observation uuid;core_projection uuid;cash_reconciliation uuid;party_projection uuid;stock_projection uuid;preview jsonb;binding private.fiscal_owner_final_review_binding%ROWTYPE;program private.fiscal_owner_program_balance_bundle%ROWTYPE;
BEGIN
 SELECT * INTO p FROM private.fiscal_owner_reporting_opening_plan WHERE id=p_plan AND owner_id=auth.uid() AND line_manifest_digest=p_digest;
 IF NOT FOUND OR NOT private.fiscal_stage_owner(p.organization_id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_OWNER_PLAN_UNKNOWN'); END IF;
 SELECT * INTO d FROM private.fiscal_owner_atomic_dry_run WHERE id=p.dry_run_id AND owner_id=auth.uid() AND organization_id=p.organization_id AND manifest_digest=p.dry_run_digest;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_OWNER_PLAN_UNKNOWN'); END IF;
 h:=private.fiscal_owner_holdings_scope_for_owner(p_branch,d.scope_id,d.scope_digest);
 IF h.id IS NULL OR h.source_class<>'late_coordinate_review' OR h.branch_scope IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_OWNER_PLAN_UNKNOWN'); END IF;
 rechecked:=public.prepare_fiscal_owner_reporting_openings(p_branch,d.id,d.manifest_digest,p.request_id);
 IF rechecked->>'success' IS DISTINCT FROM 'true' OR rechecked->>'replay' IS DISTINCT FROM 'true' OR rechecked->>'plan_reference' IS DISTINCT FROM p.id::text
  OR rechecked->>'line_manifest_digest' IS DISTINCT FROM p.line_manifest_digest
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_OWNER_PLAN_STALE'); END IF;
 revisions:=private.fiscal_scope_revisions(p.organization_id,h.branch_scope);
 preview:=private.fiscal_owner_final_review_preview(p_branch,p.id,p.line_manifest_digest);
 IF preview->>'success' IS DISTINCT FROM 'true' OR preview->>'can_bind_review' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_COMPREHENSIVE_EVIDENCE_REQUIRED','ready',false,'receipt_created',false,'opening_applied',false,'known_obligations_preserved',true); END IF;
 SELECT * INTO binding FROM private.fiscal_owner_final_review_binding r WHERE r.plan_id=p.id AND r.plan_digest=p.line_manifest_digest AND r.owner_id=auth.uid() AND r.organization_id=p.organization_id
  AND r.preview_digest=preview->>'preview_digest' AND r.program_bundle_id=(preview->>'program_bundle_reference')::uuid AND r.program_digest=preview->>'program_bundle_digest'
  AND r.card_candidate_id=(preview->>'card_candidate_reference')::uuid AND r.card_choices_digest=preview->>'card_choices_digest' AND r.card_scope_digest=preview->>'card_scope_digest'
 ORDER BY r.reviewed_at DESC,r.id DESC LIMIT 1;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_COMPREHENSIVE_EVIDENCE_REQUIRED','ready',false,'receipt_created',false,'opening_applied',false,'known_obligations_preserved',true); END IF;
 SELECT * INTO program FROM private.fiscal_owner_program_balance_bundle WHERE id=binding.program_bundle_id AND source_digest=binding.program_digest AND scope_id=h.id AND scope_digest=h.scope_digest AND review_id=p.source_review_id AND owner_id=auth.uid();
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_COMPREHENSIVE_EVIDENCE_REQUIRED','ready',false,'receipt_created',false,'opening_applied',false,'known_obligations_preserved',true); END IF;
 SELECT o.id INTO adoption_observation FROM private.fiscal_late_coordinate_review r JOIN private.fiscal_late_existing_event_observation o ON o.archive_id=r.archive_id
 WHERE r.id=p.source_review_id AND r.owner_id=auth.uid() AND o.id=program.observation_id AND o.owner_id=auth.uid() AND o.organization_id=p.organization_id AND o.source_financial_complete AND o.unresolved_count=0;
 SELECT c.id INTO core_projection FROM private.fiscal_late_existing_core_projection c WHERE c.id=program.core_id AND c.observation_id=adoption_observation AND c.owner_id=auth.uid() AND c.organization_id=p.organization_id
  AND c.unresolved_count=0 AND c.quantity_only_count=0 AND c.verified_journal_count+c.verified_inventory_count=c.source_count;
 SELECT c.id INTO cash_reconciliation FROM private.fiscal_late_cash_reconciliation c WHERE c.id=program.cash_id AND c.observation_id=adoption_observation AND c.owner_id=auth.uid() AND c.organization_id=p.organization_id
  AND c.unresolved_count=0 AND c.verified_count=c.source_count;
 SELECT q.id INTO party_projection FROM private.fiscal_late_party_obligation_projection q WHERE q.id=program.party_id AND q.observation_id=adoption_observation AND q.core_projection_id=core_projection AND q.owner_id=auth.uid() AND q.organization_id=p.organization_id AND q.scope_blockers=0 AND q.unresolved_count=0 AND q.reconciled_count+q.no_recorded_obligation_count=q.party_count;
 SELECT q.id INTO stock_projection FROM private.fiscal_late_stock_carry_projection q WHERE q.id=program.stock_id AND q.observation_id=adoption_observation AND q.core_projection_id=core_projection AND q.owner_id=auth.uid() AND q.organization_id=p.organization_id AND q.scope_issue_count=0 AND q.quantity_known_count=q.coordinate_count AND q.value_known_count=q.coordinate_count;
 IF stock_projection IS NULL OR party_projection IS NULL OR cash_reconciliation IS NULL OR core_projection IS NULL OR adoption_observation IS NULL OR private.fiscal_late_existing_event_admission_ready(p.organization_id,p.source_review_id) IS NOT TRUE OR revisions IS NULL OR revisions IS DISTINCT FROM p.revisions
 OR d.summary->>'registry_revision_scope_complete' IS DISTINCT FROM 'true'
 OR d.summary->>'whole_holdings_assessed' IS DISTINCT FROM 'true'
 OR d.summary->>'archive_complete' IS DISTINCT FROM 'true'
 OR d.summary->>'writer_fence_complete' IS DISTINCT FROM 'true'
 OR p.unresolved_count<>0
 OR private.fiscal_stage_ready(p.organization_id) IS NOT TRUE
 OR private.fiscal_prospective_ready(p.organization_id) IS NOT TRUE
 OR private.fiscal_late_receipt_ready(p.organization_id) IS NOT TRUE
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_COMPREHENSIVE_EVIDENCE_REQUIRED','ready',false,'receipt_created',false,'opening_applied',false,'known_obligations_preserved',true); END IF;
 RETURN jsonb_build_object('success',true,'ready',true,'plan_reference',p.id,'scope_reference',h.id,'revisions',revisions,'event_observation_reference',adoption_observation,'core_projection_reference',core_projection,'cash_reconciliation_reference',cash_reconciliation,'party_projection_reference',party_projection,'stock_projection_reference',stock_projection,'final_review_binding_reference',binding.id);
END; $$;
CREATE OR REPLACE FUNCTION private.fiscal_confirm_late_owner_reporting_plan(p_branch uuid,p_plan uuid,p_digest text,p_request uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE gate jsonb;p private.fiscal_owner_reporting_opening_plan%ROWTYPE;h private.fiscal_owner_holdings_evidence_scope%ROWTYPE;
 d private.fiscal_owner_atomic_dry_run%ROWTYPE;late private.fiscal_late_coordinate_review%ROWTYPE;
 a private.fiscal_late_observed_archive%ROWTYPE;proposal private.fiscal_late_coordinate_proposal%ROWTYPE;
 prior private.fiscal_prospective_receipt%ROWTYPE;existing private.fiscal_prospective_receipt%ROWTYPE;c private.fiscal_late_observed_close%ROWTYPE;
 b uuid;boundaries jsonb:='{}';receipt_id uuid;changed integer;
BEGIN
 IF p_request IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_REQUEST_REQUIRED'); END IF;
 -- Exact committed replay is allowed after later source activity only with
 -- current real owner and historical receipt scope still authorized.
 SELECT * INTO p FROM private.fiscal_owner_reporting_opening_plan WHERE id=p_plan AND owner_id=auth.uid() AND line_manifest_digest=p_digest;
 IF NOT FOUND OR NOT private.fiscal_stage_owner(p.organization_id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_OWNER_PLAN_UNKNOWN'); END IF;
 SELECT * INTO existing FROM private.fiscal_prospective_receipt WHERE organization_id=p.organization_id AND request_id=p_request;
 IF FOUND THEN
  IF existing.owner_reporting_opening_plan_id IS DISTINCT FROM p.id OR existing.owner_id IS DISTINCT FROM auth.uid()
   OR NOT public.can_review_fiscal_period(p_branch) OR NOT private.fiscal_receipt_history_scope_valid(p_branch,existing.id)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_REQUEST_CONFLICT'); END IF;
  RETURN jsonb_build_object('success',true,'receipt_id',existing.id,'replay',true,'historically_certified',false);
 END IF;
 gate:=private.fiscal_late_owner_plan_final_gate(p_branch,p_plan,p_digest);
 IF gate->>'success' IS DISTINCT FROM 'true' OR gate->>'ready' IS DISTINCT FROM 'true' THEN RETURN gate; END IF;
 SELECT * INTO STRICT p FROM private.fiscal_owner_reporting_opening_plan WHERE id=p_plan AND owner_id=auth.uid() AND line_manifest_digest=p_digest;
 SELECT * INTO STRICT d FROM private.fiscal_owner_atomic_dry_run WHERE id=p.dry_run_id AND owner_id=auth.uid() AND organization_id=p.organization_id;
 h:=private.fiscal_owner_holdings_scope_for_owner(p_branch,d.scope_id,d.scope_digest);
 IF h.id IS NULL OR NOT private.fiscal_stage_owner(p.organization_id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_OWNER_PLAN_UNKNOWN'); END IF;
 SELECT * INTO STRICT late FROM private.fiscal_late_coordinate_review WHERE id=p.source_review_id AND owner_id=auth.uid() AND manifest_digest=h.source_digest;
 SELECT * INTO STRICT a FROM private.fiscal_late_observed_archive WHERE id=late.archive_id AND organization_id=p.organization_id AND owner_id=auth.uid() AND source_digest=late.archive_digest AND branch_scope=h.branch_scope;
 SELECT * INTO STRICT proposal FROM private.fiscal_late_coordinate_proposal WHERE id=p.proposal_id AND review_id=late.id AND owner_id=auth.uid() AND proposal_digest=p.proposal_digest;
 SELECT * INTO prior FROM private.fiscal_period_current_receipt(p.organization_id);
 IF prior.id IS NOT NULL AND (private.fiscal_multi_period_model_ready(p.organization_id) IS NOT TRUE OR prior.period_start IS NULL OR prior.through_date+1<>p.period_start)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_PREDECESSOR_REQUIRED'); END IF;
 -- Late receipt is deliberately not a reconstructed pre-cutoff capture.
 -- Preserve exact terminal archived statuses and original immutable identities.
 FOREACH b IN ARRAY h.branch_scope LOOP
  SELECT * INTO c FROM private.fiscal_late_observed_close WHERE archive_id=a.id AND branch_id=b AND business_date=a.through_date;
  IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_TERMINAL_SOURCE_UNKNOWN'); END IF;
  boundaries:=boundaries||jsonb_build_object(b::text,jsonb_build_object('confirmed_new_start',a.through_date+1,'late_archive_id',a.id,'late_archive_digest',a.source_digest,
   'terminal_status',c.source_status,'terminal_source_id',c.source_id,'terminal_source_digest',c.source_digest));
 END LOOP;
 -- Same locked transaction as final gate. No cash, debt, inventory or GL
 -- movements are written here; new reporting openings are the separate plan.
 INSERT INTO private.fiscal_prospective_receipt(organization_id,capture_id,request_id,owner_id,through_date,final_revisions,final_boundaries,choices,reporting_openings,
  receipt_class,period_start,receipt_scope,previous_receipt_id,late_archive_id,late_coordinate_review_id,late_coordinate_proposal_id,late_archive_digest,late_manifest_digest,owner_reporting_opening_plan_id,late_existing_event_observation_id,late_existing_core_projection_id,late_cash_reconciliation_id,late_party_obligation_projection_id,late_stock_carry_projection_id,late_owner_final_review_binding_id)
 VALUES(p.organization_id,NULL,p_request,auth.uid(),p.through_date,p.revisions,boundaries,proposal.choices,'{}'::jsonb,
  'late_observed_incomplete',p.period_start,h.branch_scope,prior.id,a.id,late.id,proposal.id,a.source_digest,late.manifest_digest,p.id,(gate->>'event_observation_reference')::uuid,(gate->>'core_projection_reference')::uuid,(gate->>'cash_reconciliation_reference')::uuid,(gate->>'party_projection_reference')::uuid,(gate->>'stock_projection_reference')::uuid,(gate->>'final_review_binding_reference')::uuid) RETURNING id INTO receipt_id;
 UPDATE private.fiscal_period_registry r SET evidence_revision=evidence_revision+1 WHERE r.organization_id=p.organization_id AND r.branch_id=ANY(h.branch_scope)
 AND r.evidence_revision=(p.revisions->>r.branch_id::text)::bigint;
 GET DIAGNOSTICS changed=ROW_COUNT;
 IF changed<>cardinality(h.branch_scope) THEN RAISE EXCEPTION 'FISCAL_FINAL_REVISION_CHANGED'; END IF;
 RETURN jsonb_build_object('success',true,'receipt_id',receipt_id,'replay',false,'historically_certified',false,'operational_balance_changed',false);
EXCEPTION WHEN OTHERS THEN RAISE LOG 'late owner reporting confirmation SQLSTATE %',SQLSTATE;RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_OWNER_CONFIRM_FAILED');
END; $$;

CREATE FUNCTION private.fiscal_late_owner_final_review_binding_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF NEW.owner_reporting_opening_plan_id IS NULL AND NEW.late_owner_final_review_binding_id IS NULL THEN RETURN NEW; END IF;
 IF NEW.owner_reporting_opening_plan_id IS NULL OR NEW.late_owner_final_review_binding_id IS NULL OR NOT EXISTS(
 SELECT 1 FROM private.fiscal_owner_final_review_binding r JOIN private.fiscal_owner_program_balance_bundle b ON b.id=r.program_bundle_id AND b.source_digest=r.program_digest
 JOIN private.owner_period_card_settlement_candidate c ON c.id=r.card_candidate_id AND c.choices_digest=r.card_choices_digest AND c.scope_digest=r.card_scope_digest AND c.scope_complete
 WHERE r.id=NEW.late_owner_final_review_binding_id AND r.plan_id=NEW.owner_reporting_opening_plan_id AND r.organization_id=NEW.organization_id AND r.owner_id=NEW.owner_id
 AND b.organization_id=NEW.organization_id AND b.owner_id=NEW.owner_id AND b.observation_id=NEW.late_existing_event_observation_id AND b.core_id=NEW.late_existing_core_projection_id
 AND b.cash_id=NEW.late_cash_reconciliation_id AND b.party_id=NEW.late_party_obligation_projection_id AND b.stock_id=NEW.late_stock_carry_projection_id
 AND c.organization_id=NEW.organization_id AND c.owner_id=NEW.owner_id AND c.through_date=NEW.through_date)
 THEN RAISE EXCEPTION 'FISCAL_FINAL_EXACT_OWNER_REVIEW_BINDING_REQUIRED'; END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_owner_final_review_binding_guard() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_late_owner_final_review_binding_guard BEFORE INSERT ON private.fiscal_prospective_receipt FOR EACH ROW EXECUTE FUNCTION private.fiscal_late_owner_final_review_binding_guard();
COMMIT;
