-- Owner final review cannot bind a stale recorded-source bundle. No receipt or balance mutation.
BEGIN;
CREATE FUNCTION private.fiscal_owner_program_bundle_current(p_branch uuid,b private.fiscal_owner_program_balance_bundle)
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE a private.fiscal_late_observed_archive%ROWTYPE;o private.fiscal_late_existing_event_observation%ROWTYPE;c private.fiscal_late_existing_core_projection%ROWTYPE;
 cash private.fiscal_late_cash_reconciliation%ROWTYPE;party private.fiscal_late_party_obligation_projection%ROWTYPE;stock private.fiscal_late_stock_carry_projection%ROWTYPE;m jsonb;
BEGIN
 IF b.owner_id IS DISTINCT FROM auth.uid() OR NOT private.fiscal_stage_owner(b.organization_id) OR NOT private.fiscal_late_coordinate_permissions() THEN RETURN false; END IF;
 a:=private.fiscal_late_archive_for_owner(p_branch,b.archive_id,b.archive_digest);
 IF a.id IS NULL OR a.organization_id IS DISTINCT FROM b.organization_id THEN RETURN false; END IF;
 SELECT * INTO STRICT o FROM private.fiscal_late_existing_event_observation WHERE id=b.observation_id AND archive_id=a.id AND archive_digest=a.source_digest AND owner_id=b.owner_id AND organization_id=b.organization_id;
 SELECT * INTO STRICT c FROM private.fiscal_late_existing_core_projection WHERE id=b.core_id AND observation_id=o.id AND observation_digest=o.manifest_digest AND owner_id=b.owner_id;
 SELECT * INTO STRICT cash FROM private.fiscal_late_cash_reconciliation WHERE id=b.cash_id AND observation_id=o.id AND observation_digest=o.manifest_digest AND owner_id=b.owner_id;
 SELECT * INTO STRICT party FROM private.fiscal_late_party_obligation_projection WHERE id=b.party_id AND observation_id=o.id AND core_projection_id=c.id AND observation_digest=o.manifest_digest AND core_digest=c.projection_digest AND owner_id=b.owner_id;
 SELECT * INTO STRICT stock FROM private.fiscal_late_stock_carry_projection WHERE id=b.stock_id AND observation_id=o.id AND core_projection_id=c.id AND observation_digest=o.manifest_digest AND core_digest=c.projection_digest AND owner_id=b.owner_id;
 -- Re-observe at the current instant, then hash the source contents with the
 -- original timestamp: a newly arriving, changed, or removed source invalidates review.
 m:=private.fiscal_late_existing_event_manifest(a,statement_timestamp());
 IF m->>'success' IS DISTINCT FROM 'true' OR md5(jsonb_build_object('archive',a.id,'archive_digest',a.source_digest,'observed_at',o.observed_at,'windows',m->'window_manifest','events',m->'events')::text) IS DISTINCT FROM o.manifest_digest THEN RETURN false; END IF;
 IF private.fiscal_late_existing_core_materialize(o)->>'projection_digest' IS DISTINCT FROM c.projection_digest THEN RETURN false; END IF;
 IF private.fiscal_late_cash_reconciliation_materialize(o)->>'reconciliation_digest' IS DISTINCT FROM cash.reconciliation_digest THEN RETURN false; END IF;
 IF private.fiscal_late_party_obligation_materialize(o,c,a)->>'projection_digest' IS DISTINCT FROM party.projection_digest THEN RETURN false; END IF;
 IF private.fiscal_late_stock_whole_scope_materialize(o,c,a)->>'projection_digest' IS DISTINCT FROM stock.projection_digest THEN RETURN false; END IF;
 RETURN true;
EXCEPTION WHEN OTHERS THEN RETURN false;
END $$;
REVOKE ALL ON FUNCTION private.fiscal_owner_program_bundle_current(uuid,private.fiscal_owner_program_balance_bundle) FROM PUBLIC,anon,authenticated,service_role;
CREATE OR REPLACE FUNCTION private.fiscal_owner_recorded_gl_coordinate(p_bundle private.fiscal_owner_program_balance_bundle,p_branch uuid,p_through date)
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
    WHEN j.line_count>=2 AND j.invalid IS FALSE AND j.dr>0 AND j.dr=j.cr AND j.created_at>=cutoff AND j.created_at<=o.observed_at AND k.effective_date>p_through
     AND k.proof_status='verified_journal' AND k.source_digest=j.source_digest AND (k.effective_date=j.entry_date OR (k.payload->'linked_date_proof'->>'declared_entry_date'=j.entry_date::text AND k.payload->'linked_date_proof'->>'work_date'=k.effective_date::text AND k.payload->'linked_date_proof'->>'date_resolution'='linked_native_calendar_date_not_work_date')) THEN 'new_verified_movement' END proof_class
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
  'review_only',true,'historically_certified',false,'operational_balance_changed',false,'ready',false,'period_sealed',false,'receipt_created',false);
END $$;
COMMIT;
