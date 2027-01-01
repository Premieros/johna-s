
-- Exact coordinate-level owner coverage, preserving unresolved and recorded
-- obligations. A treasury-only count never substitutes for whole-scope proof.
BEGIN;
ALTER TABLE private.fiscal_owner_final_review_binding ADD COLUMN coverage_digest text NOT NULL CHECK(coverage_digest~'^[0-9a-f]{32}$'),ADD COLUMN coverage_manifest jsonb NOT NULL CHECK(jsonb_typeof(coverage_manifest)='array'),ADD COLUMN coverage_count int NOT NULL,ADD COLUMN coverage_unresolved_count int NOT NULL CHECK(coverage_unresolved_count BETWEEN 0 AND coverage_count);

CREATE FUNCTION private.fiscal_owner_recorded_gl_coordinate(p_bundle private.fiscal_owner_program_balance_bundle,p_branch uuid,p_through date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE o private.fiscal_late_existing_event_observation%ROWTYPE;c private.fiscal_late_existing_core_projection%ROWTYPE;cutoff timestamptz;w jsonb;n bigint;bad bigint;proof jsonb;amounts jsonb;scope_digest text;
BEGIN
 SELECT * INTO o FROM private.fiscal_late_existing_event_observation WHERE id=p_bundle.observation_id AND organization_id=p_bundle.organization_id AND owner_id=auth.uid();
 IF NOT FOUND THEN RETURN jsonb_build_object('covered',false,'reason','GL_OBSERVATION_UNKNOWN'); END IF;
 SELECT * INTO c FROM private.fiscal_late_existing_core_projection WHERE id=p_bundle.core_id AND observation_id=o.id AND owner_id=auth.uid();
 IF NOT FOUND THEN RETURN jsonb_build_object('covered',false,'reason','GL_CORE_UNKNOWN'); END IF;
 SELECT x INTO w FROM jsonb_array_elements(o.window_manifest)x WHERE x->>'branch'=p_branch::text;
 cutoff:=(w->>'cutoff')::timestamptz;
 IF w IS NULL OR w->>'terminal_valid' IS DISTINCT FROM 'true' OR cutoff IS NULL THEN RETURN jsonb_build_object('covered',false,'reason','GL_TERMINAL_UNKNOWN'); END IF;
 SELECT count(*) INTO n FROM (SELECT l.id FROM public.journal_entries j JOIN public.journal_entry_lines l ON l.journal_entry_id=j.id WHERE j.branch_id=p_branch LIMIT 20001)q;
 IF n>20000 THEN RETURN jsonb_build_object('covered',false,'reason','GL_SOURCE_LIMIT'); END IF;
 WITH headers AS MATERIALIZED (
  SELECT j.* FROM public.journal_entries j WHERE j.branch_id=p_branch LIMIT 20001
 ), line_facts AS MATERIALIZED (
  SELECT j.id,j.created_at,j.entry_date,md5(to_jsonb(j)::text) header_digest,
   md5(jsonb_build_array(to_jsonb(j),coalesce(jsonb_agg(to_jsonb(l) ORDER BY l.id) FILTER(WHERE l.id IS NOT NULL),'[]'::jsonb))::text) source_digest,
   count(l.id) line_count,sum(l.debit) dr,sum(l.credit) cr,
   bool_or(l.id IS NULL OR l.debit IS NULL OR l.credit IS NULL OR l.debit<0 OR l.credit<0 OR (l.debit>0 AND l.credit>0) OR (l.debit=0 AND l.credit=0)
    OR l.created_at IS DISTINCT FROM j.created_at OR coa.id IS NULL OR coa.branch_id IS DISTINCT FROM p_branch
    OR (l.customer_id IS NOT NULL AND (cu.id IS NULL OR cu.branch_id IS DISTINCT FROM p_branch))
    OR (l.supplier_id IS NOT NULL AND (su.id IS NULL OR su.branch_id IS DISTINCT FROM p_branch))
    OR (l.customer_id IS NOT NULL AND l.supplier_id IS NOT NULL)) invalid
  FROM headers j LEFT JOIN public.journal_entry_lines l ON l.journal_entry_id=j.id LEFT JOIN public.chart_of_accounts coa ON coa.id=l.account_id
  LEFT JOIN public.customers cu ON cu.id=l.customer_id LEFT JOIN public.suppliers su ON su.id=l.supplier_id
  GROUP BY j.id,j.created_at,j.entry_date,to_jsonb(j)
 ), facts AS MATERIALIZED (
  SELECT j.id,j.header_digest,j.source_digest,
   CASE WHEN j.line_count>=2 AND j.invalid IS FALSE AND j.dr>0 AND j.dr=j.cr AND j.created_at<cutoff AND j.entry_date<=p_through THEN 'old_recorded_book'
    WHEN j.line_count>=2 AND j.invalid IS FALSE AND j.dr>0 AND j.dr=j.cr AND j.created_at>=cutoff AND j.created_at<=o.observed_at AND j.entry_date>p_through
     AND k.proof_status='verified_journal' AND k.source_digest=j.source_digest AND k.effective_date=j.entry_date THEN 'new_verified_movement' END proof_class
  FROM line_facts j LEFT JOIN private.fiscal_late_existing_core_pin k ON k.projection_id=c.id AND k.branch_id=p_branch AND k.source_kind='journal' AND k.source_id=j.id::text
 ), sources AS MATERIALIZED (
  SELECT count(*) total,count(*) FILTER(WHERE proof_class IS NULL) unresolved,
   coalesce(jsonb_agg(jsonb_build_array(id,header_digest,source_digest,proof_class) ORDER BY id),'[]'::jsonb) refs FROM facts
 ), book AS (
  SELECT l.account_id,sum(l.debit-l.credit) FILTER(WHERE f.proof_class='old_recorded_book') old_amount,
    sum(l.debit-l.credit) FILTER(WHERE f.proof_class='new_verified_movement') new_amount
  FROM facts f JOIN public.journal_entry_lines l ON l.journal_entry_id=f.id WHERE f.proof_class IS NOT NULL GROUP BY l.account_id
 )
 SELECT s.total,s.unresolved,s.refs,(SELECT coalesce(jsonb_agg(jsonb_build_object('account_id',b.account_id,'recorded_old_book_amount',b.old_amount,'verified_new_movement',b.new_amount) ORDER BY b.account_id),'[]'::jsonb) FROM book b)
 INTO n,bad,proof,amounts FROM sources s;
 IF n>20000 THEN RETURN jsonb_build_object('covered',false,'reason','GL_SOURCE_LIMIT'); END IF;
 SELECT md5(coalesce(jsonb_agg(jsonb_build_array(x.id,md5(to_jsonb(x)::text)) ORDER BY x.id),'[]'::jsonb)::text) INTO scope_digest FROM public.chart_of_accounts x WHERE x.branch_id=p_branch;
 RETURN jsonb_build_object('covered',bad=0,'reason',CASE WHEN bad=0 THEN 'RECORDED_BOOK_SOURCE' ELSE 'GL_SOURCE_OR_DATE_UNVERIFIED' END,
  'journal_count',n,'unresolved_journals',bad,'account_scope_digest',scope_digest,'journal_source_digest',md5(proof::text),
  'known_recorded_book_rows',amounts,'full_historical_balance_certified',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_owner_recorded_gl_coordinate(private.fiscal_owner_program_balance_bundle,uuid,date) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.fiscal_owner_coordinate_coverage(h private.fiscal_owner_holdings_evidence_scope,p private.fiscal_owner_reporting_opening_plan,b private.fiscal_owner_program_balance_bundle,c private.owner_period_card_settlement_candidate)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE x jsonb;k text;v_kind text;v_branch uuid;covered boolean;reason text;proof jsonb;rows jsonb:='[]';line private.fiscal_owner_reporting_opening_plan_line%ROWTYPE;party private.fiscal_late_party_obligation_pin%ROWTYPE;
 stock private.fiscal_late_stock_carry_projection%ROWTYPE;cash private.fiscal_late_cash_reconciliation%ROWTYPE;open_work jsonb;stock_n int;stock_q int;stock_v int;source_issue boolean;card_row jsonb;gl jsonb;
 total int:=0;unresolved int:=0;summary jsonb;
BEGIN
 IF h.id IS DISTINCT FROM p.scope_id OR h.id IS DISTINCT FROM b.scope_id OR h.owner_id IS DISTINCT FROM auth.uid() OR p.owner_id IS DISTINCT FROM auth.uid()
 OR b.owner_id IS DISTINCT FROM auth.uid() OR c.owner_id IS DISTINCT FROM auth.uid() OR h.organization_id IS DISTINCT FROM b.organization_id OR h.organization_id IS DISTINCT FROM c.organization_id
 OR h.through_date IS DISTINCT FROM c.through_date OR h.period_start IS DISTINCT FROM c.period_start OR b.scope_digest IS DISTINCT FROM h.scope_digest
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_COORDINATE_COVERAGE_SCOPE_UNKNOWN'); END IF;
 SELECT * INTO stock FROM private.fiscal_late_stock_carry_projection WHERE id=b.stock_id AND owner_id=auth.uid();
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_COORDINATE_COVERAGE_STOCK_UNKNOWN'); END IF;
 SELECT * INTO cash FROM private.fiscal_late_cash_reconciliation WHERE id=b.cash_id AND owner_id=auth.uid();
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_COORDINATE_COVERAGE_CASH_UNKNOWN'); END IF;
 open_work:=private.fiscal_inspect_open_work(h.organization_id,h.through_date);
 FOR x IN SELECT q FROM jsonb_array_elements(h.coordinates)q ORDER BY q->>'branch_id',q->>'kind',q->>'id' LOOP
  v_kind:=x->>'kind';v_branch:=(x->>'branch_id')::uuid;k:=md5(h.id::text||':'||v_kind||':'||v_branch::text||':'||(x->>'id'));
  total:=total+1;covered:=false;reason:='SOURCE_UNRESOLVED';proof:='{}'::jsonb;
  IF x->>'scope_valid' IS DISTINCT FROM 'true' THEN reason:='SCOPE_CONTRADICTION';
  ELSIF v_kind='treasury' THEN
   SELECT * INTO line FROM private.fiscal_owner_reporting_opening_plan_line WHERE plan_id=p.id AND coordinate_key=k AND branch_id=v_branch AND treasury_account_id=(x->>'id')::uuid AND account_digest=x->>'digest' AND opening_date=h.through_date+1;
   IF FOUND THEN covered:=true;reason:=CASE WHEN line.source_mode='owner_missing_terminal_reporting_zero' THEN 'OWNER_NEW_REPORTING_ZERO_BOUND' ELSE 'OWNER_EXTERNAL_DOCUMENT_BOUND' END;
    proof:=jsonb_build_object('line_digest',line.line_digest,'choice_digest',line.choice_digest,'submission_digest',line.submission_digest,'source_mode',line.source_mode,'reporting_amount',line.reporting_amount);
   ELSE reason:='EXTERNAL_ACCOUNT_OPENING_UNRESOLVED'; END IF;
  ELSIF v_kind IN('customer','supplier') THEN
   SELECT * INTO party FROM private.fiscal_late_party_obligation_pin WHERE projection_id=b.party_id AND branch_id=v_branch AND party_kind=v_kind AND party_id=(x->>'id')::uuid;
   IF FOUND THEN
    covered:=party.status IN('recorded_book_reconciled','no_recorded_obligation');reason:=CASE WHEN party.status='recorded_book_reconciled' THEN 'RECORDED_PARTY_BOOK_BOUND' WHEN party.status='no_recorded_obligation' THEN 'NO_RECORDED_OBLIGATION_NOT_ZERO' ELSE coalesce(party.reason,'PARTY_SOURCE_UNRESOLVED') END;
    proof:=jsonb_build_object('pin_digest',party.pin_digest,'recorded_old_book_candidate',party.recorded_old_book_candidate,'recorded_current_document_debt',party.recorded_current_document_debt);
   ELSE reason:='PARTY_PROOF_UNKNOWN'; END IF;
  ELSIF v_kind IN('warehouse','unscoped_stock') THEN
   SELECT count(*)::int,count(*) FILTER(WHERE quantity_status='recorded_quantity_reconciled')::int,count(*) FILTER(WHERE value_status='recorded_approved_price_candidate')::int,
    jsonb_build_object('pin_manifest_digest',md5(coalesce(jsonb_agg(jsonb_build_array(coordinate_key,pin_digest) ORDER BY coordinate_key),'[]'::jsonb)::text))
   INTO stock_n,stock_q,stock_v,proof FROM private.fiscal_late_stock_carry_pin WHERE projection_id=b.stock_id AND branch_id=v_branch
    AND CASE WHEN v_kind='warehouse' THEN warehouse_id=(x->>'id')::uuid ELSE private.fiscal_late_stock_carry_pin.kind='raw' END;
   source_issue:=EXISTS(SELECT 1 FROM jsonb_array_elements(stock.scope_issues)issue WHERE issue->>'branch'=v_branch::text);
   proof:=proof||jsonb_build_object('coordinates',stock_n,'quantity_proven',stock_q,'value_proven',stock_v,'scope_issue',source_issue);
   IF source_issue THEN reason:='STOCK_SCOPE_UNRESOLVED';
   ELSIF v_kind='unscoped_stock' AND EXISTS(SELECT 1 FROM public.raw_fifo_debts z WHERE z.branch_id=v_branch) THEN reason:='RAW_FIFO_DEBT_SETTLEMENT_SOURCE_REMAINS';
   ELSIF stock_n=0 AND (x->>'record_count')::int=0 THEN covered:=true;reason:='NO_RECORDED_STOCK_SOURCE_NOT_ZERO';
   ELSIF stock_n>0 AND stock_q=stock_n AND stock_v=stock_n THEN covered:=true;reason:='RECORDED_STOCK_CANDIDATE_BOUND';
   ELSIF stock_n>0 AND stock_q=stock_n THEN reason:='STOCK_VALUE_SOURCE_UNVERIFIED';
   ELSE reason:='STOCK_QUANTITY_SOURCE_UNVERIFIED'; END IF;
  ELSIF v_kind='settlement' THEN
   SELECT v INTO card_row FROM jsonb_array_elements(c.choices)v WHERE c.scope_mode='organization' OR v->>'branch_id'=v_branch::text;
   proof:=jsonb_build_object('card_choices_digest',c.choices_digest,'card_scope_mode',c.scope_mode,'external_candidate_present',FOUND,'cash_unresolved_count',cash.unresolved_count);
   IF NOT FOUND OR NOT c.scope_complete OR card_row->>'mode' NOT IN('statements','documented_none') THEN reason:='EXTERNAL_CARD_DOCUMENT_MISSING';
   ELSIF EXISTS(SELECT 1 FROM public.bank_reconciliations z WHERE z.branch_id=v_branch AND z.status='open') OR cash.unresolved_count<>0
     OR EXISTS(SELECT 1 FROM jsonb_array_elements(h.coordinates)cc WHERE cc->>'kind'='treasury' AND cc->>'branch_id'=v_branch::text AND cc->>'document_type'='bank_statement'
       AND NOT EXISTS(SELECT 1 FROM private.fiscal_owner_reporting_opening_plan_line l WHERE l.plan_id=p.id AND l.coordinate_key=md5(h.id::text||':treasury:'||v_branch::text||':'||(cc->>'id')) AND l.account_type='bank' AND l.source_mode='owner_document_reporting_opening'))
   THEN reason:='CARD_DOCUMENT_BOUND_BANK_OR_RECORDED_SOURCE_UNRESOLVED';
   ELSE covered:=true;reason:=CASE WHEN c.scope_mode='organization' THEN 'OWNER_ORGANIZATION_SETTLEMENT_BOUND_NO_BRANCH_ALLOCATION' ELSE 'OWNER_EXTERNAL_SETTLEMENT_BOUND' END; END IF;
  ELSIF v_kind='gl' THEN
   gl:=private.fiscal_owner_recorded_gl_coordinate(b,v_branch,h.through_date);covered:=coalesce((gl->>'covered')::boolean,false);reason:=coalesce(gl->>'reason','GL_SOURCE_UNRESOLVED');proof:=gl-'covered'-'reason';
  ELSIF v_kind='open_work' THEN
   proof:=jsonb_build_object('current_sources_digest',md5(coalesce(open_work->'current_sources','[]'::jsonb)::text),'open_work_source_available',coalesce(open_work->>'success'='true',false),'historical_status_verified',false);
   reason:='OPEN_WORK_OR_OFFLINE_WRITER_FENCE_UNVERIFIED';
  ELSE reason:='UNALLOCATED_SOURCE_SCOPE_UNVERIFIED'; END IF;
  IF NOT covered THEN unresolved:=unresolved+1; END IF;
  rows:=rows||jsonb_build_array(jsonb_build_object('key',k,'kind',v_kind,'branch_id',v_branch,'coordinate_digest',x->>'digest','linked_digest',x->>'linked_digest','covered',covered,'status',reason,'proof',proof));
 END LOOP;
 SELECT coalesce(jsonb_object_agg(z.kind,z.stats),'{}'::jsonb) INTO summary FROM (
  SELECT q->>'kind' kind,jsonb_build_object('total',count(*),'covered',count(*) FILTER(WHERE q->>'covered'='true'),'unresolved',count(*) FILTER(WHERE q->>'covered' IS DISTINCT FROM 'true')) stats
  FROM jsonb_array_elements(rows)q GROUP BY q->>'kind')z;
 RETURN jsonb_build_object('success',true,'coverage_count',total,'coverage_unresolved_count',unresolved,'coverage_digest',md5(jsonb_build_object('scope',h.scope_digest,'plan',p.line_manifest_digest,'program',b.source_digest,'card',c.choices_digest,'rows',rows)::text),'coverage_summary',summary,'rows',rows,'historical_certification',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_owner_coordinate_coverage(private.fiscal_owner_holdings_evidence_scope,private.fiscal_owner_reporting_opening_plan,private.fiscal_owner_program_balance_bundle,private.owner_period_card_settlement_candidate) FROM PUBLIC,anon,authenticated,service_role;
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
  'review_only',true,'historically_certified',false,'operational_balance_changed',false,'ready',false,'period_sealed',false,'receipt_created',false);
END $$;
CREATE OR REPLACE FUNCTION public.bind_fiscal_owner_final_review(p_branch_id uuid,p_plan_id uuid,p_plan_digest text,p_preview_digest text,p_request_id uuid,p_reviewed boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE m jsonb;p private.fiscal_owner_reporting_opening_plan%ROWTYPE;r private.fiscal_owner_final_review_binding%ROWTYPE;h private.fiscal_owner_holdings_evidence_scope%ROWTYPE;b private.fiscal_owner_program_balance_bundle%ROWTYPE;c private.owner_period_card_settlement_candidate%ROWTYPE;coverage jsonb;
BEGIN
 IF p_reviewed IS DISTINCT FROM true OR p_request_id IS NULL OR p_preview_digest IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_REVIEW_CONFIRMATION_REQUIRED'); END IF;
 m:=private.fiscal_owner_final_review_preview(p_branch_id,p_plan_id,p_plan_digest);
 IF m->>'success' IS DISTINCT FROM 'true' THEN RETURN m; END IF;
 IF m->>'preview_digest' IS DISTINCT FROM p_preview_digest OR m->>'can_bind_review' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_REVIEW_EVIDENCE_CHANGED_OR_MISSING'); END IF;
 SELECT * INTO p FROM private.fiscal_owner_reporting_opening_plan WHERE id=p_plan_id AND owner_id=auth.uid() AND line_manifest_digest=p_plan_digest;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_REVIEW_OWNER_REQUIRED'); END IF;
 SELECT * INTO h FROM private.fiscal_owner_holdings_evidence_scope WHERE id=p.scope_id AND owner_id=auth.uid();
 SELECT * INTO b FROM private.fiscal_owner_program_balance_bundle WHERE id=(m->>'program_bundle_reference')::uuid AND source_digest=m->>'program_bundle_digest' AND owner_id=auth.uid();
 SELECT * INTO c FROM private.owner_period_card_settlement_candidate WHERE id=(m->>'card_candidate_reference')::uuid AND choices_digest=m->>'card_choices_digest' AND scope_digest=m->>'card_scope_digest' AND owner_id=auth.uid();
 coverage:=private.fiscal_owner_coordinate_coverage(h,p,b,c);
 IF coverage->>'success' IS DISTINCT FROM 'true' OR coverage->>'coverage_digest' IS DISTINCT FROM m->>'coverage_digest' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_REVIEW_EVIDENCE_CHANGED_OR_MISSING'); END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(p.id::text||':final-review:'||p_request_id::text,0));
 SELECT * INTO r FROM private.fiscal_owner_final_review_binding WHERE plan_id=p.id AND request_id=p_request_id;
 IF FOUND THEN
  IF r.owner_id IS DISTINCT FROM auth.uid() OR r.preview_digest IS DISTINCT FROM p_preview_digest OR r.coverage_digest IS DISTINCT FROM coverage->>'coverage_digest' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_REVIEW_REQUEST_CONFLICT'); END IF;
 ELSE
  INSERT INTO private.fiscal_owner_final_review_binding(organization_id,owner_id,plan_id,plan_digest,program_bundle_id,program_digest,card_candidate_id,card_choices_digest,card_scope_digest,preview_digest,request_id,coverage_digest,coverage_manifest,coverage_count,coverage_unresolved_count)
  VALUES(p.organization_id,auth.uid(),p.id,p.line_manifest_digest,(m->>'program_bundle_reference')::uuid,m->>'program_bundle_digest',(m->>'card_candidate_reference')::uuid,m->>'card_choices_digest',m->>'card_scope_digest',p_preview_digest,p_request_id,coverage->>'coverage_digest',coverage->'rows',(coverage->>'coverage_count')::int,(coverage->>'coverage_unresolved_count')::int) RETURNING * INTO r;
 END IF;
 RETURN jsonb_build_object('success',true,'binding_reference',r.id,'preview_digest',r.preview_digest,'bound_card_candidate',r.card_candidate_id,'bound_program_bundle',r.program_bundle_id,
  'review_bound_only',true,'coverage_digest',r.coverage_digest,'coverage_count',r.coverage_count,'coverage_unresolved_count',r.coverage_unresolved_count,'ready',false,'historically_certified',false,'operational_balance_changed',false,'period_sealed',false,'receipt_created',false);
END $$;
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
  AND r.preview_digest=preview->>'preview_digest' AND r.coverage_digest=preview->>'coverage_digest' AND r.coverage_count=(preview->>'coverage_count')::int AND r.coverage_unresolved_count=(preview->>'coverage_unresolved_count')::int AND r.program_bundle_id=(preview->>'program_bundle_reference')::uuid AND r.program_digest=preview->>'program_bundle_digest'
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
 OR binding.coverage_count<>jsonb_array_length(h.coordinates) OR binding.coverage_unresolved_count<>0 OR d.summary->>'treasury_choices_unresolved' IS DISTINCT FROM '0' OR d.summary->>'invalid_scope_coordinates' IS DISTINCT FROM '0'
 OR private.fiscal_stage_ready(p.organization_id) IS NOT TRUE
 OR private.fiscal_prospective_ready(p.organization_id) IS NOT TRUE
 OR private.fiscal_late_receipt_ready(p.organization_id) IS NOT TRUE
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_COMPREHENSIVE_EVIDENCE_REQUIRED','ready',false,'receipt_created',false,'opening_applied',false,'known_obligations_preserved',true); END IF;
 RETURN jsonb_build_object('success',true,'ready',true,'plan_reference',p.id,'scope_reference',h.id,'revisions',revisions,'event_observation_reference',adoption_observation,'core_projection_reference',core_projection,'cash_reconciliation_reference',cash_reconciliation,'party_projection_reference',party_projection,'stock_projection_reference',stock_projection,'final_review_binding_reference',binding.id);
END; $$;
CREATE OR REPLACE FUNCTION private.fiscal_late_owner_final_review_binding_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF NEW.owner_reporting_opening_plan_id IS NULL AND NEW.late_owner_final_review_binding_id IS NULL THEN RETURN NEW; END IF;
 IF NEW.owner_reporting_opening_plan_id IS NULL OR NEW.late_owner_final_review_binding_id IS NULL OR NOT EXISTS(
 SELECT 1 FROM private.fiscal_owner_final_review_binding r JOIN private.fiscal_owner_program_balance_bundle b ON b.id=r.program_bundle_id AND b.source_digest=r.program_digest
 JOIN private.owner_period_card_settlement_candidate c ON c.id=r.card_candidate_id AND c.choices_digest=r.card_choices_digest AND c.scope_digest=r.card_scope_digest AND c.scope_complete
 WHERE r.id=NEW.late_owner_final_review_binding_id AND r.plan_id=NEW.owner_reporting_opening_plan_id AND r.organization_id=NEW.organization_id AND r.owner_id=NEW.owner_id AND r.coverage_unresolved_count=0 AND r.coverage_count=jsonb_array_length(r.coverage_manifest)
 AND b.organization_id=NEW.organization_id AND b.owner_id=NEW.owner_id AND b.observation_id=NEW.late_existing_event_observation_id AND b.core_id=NEW.late_existing_core_projection_id
 AND b.cash_id=NEW.late_cash_reconciliation_id AND b.party_id=NEW.late_party_obligation_projection_id AND b.stock_id=NEW.late_stock_carry_projection_id
 AND c.organization_id=NEW.organization_id AND c.owner_id=NEW.owner_id AND c.through_date=NEW.through_date)
 THEN RAISE EXCEPTION 'FISCAL_FINAL_EXACT_OWNER_REVIEW_BINDING_REQUIRED'; END IF;
 RETURN NEW;
END $$;
COMMIT;
