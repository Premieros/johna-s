-- Bound event evidence coverage, not authority to post or seal.
BEGIN;
CREATE FUNCTION private.fiscal_owner_event_coverage(h private.fiscal_owner_holdings_evidence_scope,b private.fiscal_owner_program_balance_bundle,p_branch uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE o private.fiscal_late_existing_event_observation%ROWTYPE;rows jsonb;n int;verified int;unknown int;
BEGIN
 IF h.owner_id IS DISTINCT FROM auth.uid() OR b.owner_id IS DISTINCT FROM auth.uid() OR h.id IS DISTINCT FROM b.scope_id OR h.organization_id IS DISTINCT FROM b.organization_id OR h.scope_digest IS DISTINCT FROM b.scope_digest OR NOT COALESCE(p_branch=ANY(h.branch_scope),false) OR NOT private.fiscal_stage_owner(h.organization_id) OR NOT private.fiscal_late_coordinate_permissions() THEN RETURN jsonb_build_object('success',false,'error','FISCAL_EVENT_COVERAGE_SCOPE_REQUIRED'); END IF;
 SELECT * INTO o FROM private.fiscal_late_existing_event_observation WHERE id=b.observation_id AND organization_id=b.organization_id AND owner_id=b.owner_id AND archive_id=b.archive_id AND archive_digest=b.archive_digest;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_EVENT_COVERAGE_OBSERVATION_UNKNOWN'); END IF;
 WITH treasury_source AS MATERIALIZED (
 SELECT source_id,md5(jsonb_agg(jsonb_build_array(branch_id,source_role,source_digest) ORDER BY branch_id,source_role)::text) digest
 FROM private.fiscal_late_existing_event WHERE observation_id=o.id AND source_kind='treasury' GROUP BY source_id
 ), drawer_group AS MATERIALIZED (
 SELECT pin.pin_digest,pin.payload,pin.status,pin.source_digest,src.digest,src.ids
 FROM private.fiscal_late_cash_reconciliation_pin pin
 CROSS JOIN LATERAL (SELECT md5(jsonb_agg(jsonb_build_array(e.source_id,e.source_digest) ORDER BY e.source_id)::text) digest,array_agg(e.source_id) ids FROM private.fiscal_late_existing_event e WHERE e.observation_id=o.id AND e.source_kind='drawer' AND e.source_id IN(SELECT jsonb_array_elements_text(pin.payload->'source_ids')))src
 WHERE pin.reconciliation_id=b.cash_id AND pin.family='drawer' AND pin.status='verified' AND src.digest=pin.source_digest AND cardinality(src.ids)=jsonb_array_length(pin.payload->'source_ids')
 ), drawer_members AS MATERIALIZED (
 SELECT source_id, min(g.pin_digest) pin_digest, (array_agg(g.payload))[1] payload
 FROM drawer_group g CROSS JOIN LATERAL unnest(g.ids)source_id GROUP BY source_id HAVING count(*)=1
 ), party_sources AS MATERIALIZED (
 SELECT pp.branch_id,pp.pin_digest,CASE pp.party_kind WHEN 'customer' THEN 'customer_payment' ELSE 'supplier_payment' END kind,item->>0 source_id,item->>1 source_digest
 FROM private.fiscal_late_party_obligation_pin pp CROSS JOIN LATERAL jsonb_array_elements(pp.source_manifest->'payment_sources')item WHERE pp.projection_id=b.party_id AND pp.status='recorded_book_reconciled'
 UNION ALL SELECT pp.branch_id,pp.pin_digest,'supplier_payment_allocation',item->>0,item->>1 FROM private.fiscal_late_party_obligation_pin pp CROSS JOIN LATERAL jsonb_array_elements(pp.source_manifest->'allocation_sources')item WHERE pp.projection_id=b.party_id AND pp.party_kind='supplier' AND pp.status='recorded_book_reconciled'
 UNION ALL SELECT pp.branch_id,pp.pin_digest,item->>0,item->>1,item->>2 FROM private.fiscal_late_party_obligation_pin pp CROSS JOIN LATERAL jsonb_array_elements(pp.source_manifest->'document_sources')item WHERE pp.projection_id=b.party_id AND pp.status='recorded_book_reconciled' AND item->>0 IN('employee_receivable','supplier_opening')
 ), party_unique AS MATERIALIZED (
 SELECT branch_id,kind,source_id,source_digest,min(pin_digest) pin_digest FROM party_sources GROUP BY branch_id,kind,source_id,source_digest HAVING count(*)=1
 ), classified AS (
 SELECT e.*,COALESCE(k.pin_digest,t.pin_digest,x.pin_digest,d.pin_digest,pp.pin_digest) pin_digest,CASE
 WHEN e.recognition_status NOT IN('recognized_new','recognized_lifecycle') THEN 'DATE_OR_SCOPE_UNRESOLVED'
 WHEN e.source_kind='journal' AND k.proof_status='verified_journal' THEN 'RECORDED_JOURNAL_EFFECT_BOUND'
 WHEN e.source_kind='inventory' AND k.proof_status='verified_inventory' AND EXISTS (SELECT 1 FROM private.fiscal_late_stock_carry_pin s CROSS JOIN LATERAL jsonb_array_elements(COALESCE(s.payload->'source_manifest'->'new_movement_sources','[]'::jsonb)) m WHERE s.projection_id=b.stock_id AND s.branch_id=e.branch_id AND s.quantity_status='recorded_quantity_reconciled' AND m->>0=e.source_id AND m->>1=e.source_digest AND m->>2=k.pin_digest) THEN 'RECORDED_INVENTORY_EFFECT_BOUND'
 WHEN e.source_kind='treasury' AND t.status='verified' AND t.payload->>'transaction_id'=e.source_id AND EXISTS(SELECT 1 FROM jsonb_array_elements(t.payload->'effects') effect WHERE effect->>'branch_id'=e.branch_id::text AND effect->>'work_date'=e.effective_date::text AND (e.source_role='record' OR effect->>'direction'=e.source_role)) THEN 'RECORDED_TREASURY_EFFECT_BOUND'
 WHEN e.source_kind='expense' AND x.status='verified' AND x.payload->>'expense_id'=e.source_id AND EXISTS(SELECT 1 FROM jsonb_array_elements(x.payload->'effects') effect WHERE effect->>'branch_id'=e.branch_id::text AND effect->>'work_date'=e.effective_date::text) THEN 'RECORDED_EXPENSE_EFFECT_BOUND'
 WHEN e.source_kind='drawer' AND d.pin_digest IS NOT NULL AND d.payload->>'work_date'=e.effective_date::text AND d.payload->>'classification' NOT IN('drawer_boundary_only','recorded_drawer_only') THEN 'RECORDED_LINKED_DRAWER_EFFECT_BOUND'
 WHEN pp.pin_digest IS NOT NULL THEN 'RECORDED_PARTY_OBLIGATION_EFFECT_BOUND'
 ELSE 'LIFECYCLE_OR_VALUATION_UNRESOLVED' END proof_status
 FROM private.fiscal_late_existing_event e LEFT JOIN private.fiscal_late_existing_core_pin k ON k.projection_id=b.core_id AND k.branch_id=e.branch_id AND k.source_kind=e.source_kind AND k.source_id=e.source_id AND k.effective_date=e.effective_date AND k.source_digest=e.source_digest
 LEFT JOIN treasury_source g ON e.source_kind='treasury' AND g.source_id=e.source_id
 LEFT JOIN private.fiscal_late_cash_reconciliation_pin t ON t.reconciliation_id=b.cash_id AND t.family='treasury' AND t.source_key=g.source_id AND t.source_digest=g.digest
 LEFT JOIN private.fiscal_late_cash_reconciliation_pin x ON e.source_kind='expense' AND x.reconciliation_id=b.cash_id AND x.family='expense' AND x.source_key=e.source_id AND x.source_digest=e.source_digest
 LEFT JOIN drawer_members d ON e.source_kind='drawer' AND e.source_id=d.source_id AND d.payload->>'branch_id'=e.branch_id::text
 LEFT JOIN party_unique pp ON pp.branch_id=e.branch_id AND pp.kind=e.source_kind AND pp.source_id=e.source_id AND pp.source_digest=e.source_digest
 WHERE e.observation_id=o.id AND e.branch_id=p_branch)
 SELECT count(*)::int,count(*) FILTER(WHERE proof_status IN('RECORDED_JOURNAL_EFFECT_BOUND','RECORDED_INVENTORY_EFFECT_BOUND','RECORDED_TREASURY_EFFECT_BOUND','RECORDED_EXPENSE_EFFECT_BOUND','RECORDED_LINKED_DRAWER_EFFECT_BOUND','RECORDED_PARTY_OBLIGATION_EFFECT_BOUND'))::int,count(*) FILTER(WHERE proof_status NOT IN('RECORDED_JOURNAL_EFFECT_BOUND','RECORDED_INVENTORY_EFFECT_BOUND','RECORDED_TREASURY_EFFECT_BOUND','RECORDED_EXPENSE_EFFECT_BOUND','RECORDED_LINKED_DRAWER_EFFECT_BOUND','RECORDED_PARTY_OBLIGATION_EFFECT_BOUND'))::int,
 COALESCE(jsonb_agg(jsonb_build_array(source_kind,source_id,source_role,source_digest,window_digest,effective_date,recognition_status,proof_status,pin_digest) ORDER BY source_kind,source_id,source_role),'[]'::jsonb)
 INTO n,verified,unknown,rows FROM classified;
 RETURN jsonb_build_object('success',true,'event_count',n,'recorded_effect_count',verified,'event_unresolved_count',unknown,'event_coverage_digest',md5(jsonb_build_object('observation',o.manifest_digest,'program',b.source_digest,'branch',p_branch,'rows',rows)::text),'financial_complete',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_owner_event_coverage(private.fiscal_owner_holdings_evidence_scope,private.fiscal_owner_program_balance_bundle,uuid) FROM PUBLIC,anon,authenticated,service_role;
CREATE OR REPLACE FUNCTION private.fiscal_late_open_work_boundary(h private.fiscal_owner_holdings_evidence_scope,b private.fiscal_owner_program_balance_bundle,p_branch uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE o private.fiscal_late_existing_event_observation%ROWTYPE;w jsonb;cutoff timestamptz;n bigint;old_n int;new_n int;unresolved_n int;refs jsonb;event_coverage jsonb;
BEGIN
 IF h.owner_id IS DISTINCT FROM auth.uid() OR b.owner_id IS DISTINCT FROM auth.uid() OR h.id IS DISTINCT FROM b.scope_id
 OR h.organization_id IS DISTINCT FROM b.organization_id OR h.scope_digest IS DISTINCT FROM b.scope_digest OR NOT (p_branch=ANY(h.branch_scope))
 OR NOT private.fiscal_stage_owner(h.organization_id) OR NOT private.fiscal_late_coordinate_permissions()
 OR NOT COALESCE(public.can_permission('pos.view') AND public.can_permission('pos.kds_view') AND public.can_permission('shifts.view') AND public.can_permission('inventory.view') AND public.can_permission('warehouses.view') AND public.can_permission('waste.view') AND public.can_permission('approvals.review') AND public.can_permission('purchases.view') AND public.can_permission('purchases.requests') AND public.can_permission('purchases.rfq') AND public.can_permission('purchases.receiving') AND public.can_permission('production.manage'),false)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPEN_WORK_OWNER_SCOPE_REQUIRED'); END IF;
 SELECT * INTO o FROM private.fiscal_late_existing_event_observation WHERE id=b.observation_id AND archive_id=b.archive_id AND archive_digest=b.archive_digest AND owner_id=b.owner_id AND organization_id=b.organization_id;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPEN_WORK_OBSERVATION_UNKNOWN'); END IF;
 SELECT x INTO w FROM jsonb_array_elements(o.window_manifest)x WHERE x->>'branch'=p_branch::text AND x->>'terminal_valid'='true';
 cutoff:=(w->>'cutoff')::timestamptz;
 IF cutoff IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPEN_WORK_TERMINAL_UNKNOWN'); END IF;
 WITH sources AS MATERIALIZED (
 SELECT 'shift' family,s.id,s.opened_at origin,md5(to_jsonb(s)::text) digest,NULL::uuid other_branch,true scope_ok,NULL::date declared_date
 FROM public.shifts s WHERE s.branch_id=p_branch AND s.status IS DISTINCT FROM 'closed'
 UNION ALL SELECT 'order',s.id,s.created_at,md5(to_jsonb(s)::text),NULL,true,NULL FROM public.orders s WHERE s.branch_id=p_branch AND s.status IN('open','held')
 UNION ALL SELECT 'stock_count',s.id,s.created_at,md5(to_jsonb(s)::text),NULL,EXISTS(SELECT 1 FROM public.warehouses z WHERE z.id=s.warehouse_id AND z.branch_id=p_branch),NULL FROM public.stock_counts s WHERE s.branch_id=p_branch AND s.status NOT IN('applied','rejected')
 UNION ALL SELECT 'waste',s.id,s.created_at,md5(to_jsonb(s)::text),NULL,EXISTS(SELECT 1 FROM public.warehouses z WHERE z.id=s.warehouse_id AND z.branch_id=p_branch),NULL FROM public.waste_entries s WHERE s.branch_id=p_branch AND s.status='pending'
 UNION ALL SELECT 'approval',s.id,s.created_at,md5(to_jsonb(s)::text),NULL,true,NULL FROM public.approval_requests s WHERE s.branch_id=p_branch AND s.status IN('pending','approved')
 UNION ALL SELECT 'purchase',s.id,s.created_at,md5(to_jsonb(s)::text),NULL,EXISTS(SELECT 1 FROM public.warehouses z WHERE z.id=s.warehouse_id AND z.branch_id=p_branch),NULL FROM public.purchases s WHERE s.branch_id=p_branch AND s.status NOT IN('completed','returned','cancelled')
 UNION ALL SELECT 'purchase_request',s.id,s.created_at,md5(to_jsonb(s)::text),NULL,true,NULL FROM public.purchase_requests s WHERE s.branch_id=p_branch AND s.status NOT IN('ordered','rejected','cancelled')
 UNION ALL SELECT 'rfq',s.id,s.created_at,md5(to_jsonb(s)::text),NULL,true,NULL FROM public.rfqs s WHERE s.branch_id=p_branch AND s.status NOT IN('awarded','cancelled')
 UNION ALL SELECT 'retired_production',s.id,s.created_at,md5(to_jsonb(s)::text),NULL,false,NULL FROM public.production_orders s WHERE s.branch_id=p_branch AND s.status IN('planned','in_progress')
 UNION ALL SELECT 'warehouse_transfer',s.id,s.created_at,md5(to_jsonb(s)::text),CASE WHEN s.branch_id=p_branch THEN s.to_branch_id ELSE s.branch_id END,
  s.branch_id=ANY(h.branch_scope) AND s.to_branch_id=ANY(h.branch_scope)
  AND EXISTS(SELECT 1 FROM public.warehouses z WHERE z.id=s.from_warehouse_id AND z.branch_id=s.branch_id) AND EXISTS(SELECT 1 FROM public.warehouses z WHERE z.id=s.to_warehouse_id AND z.branch_id=s.to_branch_id),NULL
 FROM public.warehouse_transfers s WHERE (s.branch_id=p_branch OR s.to_branch_id=p_branch) AND s.status NOT IN('approved','rejected')
 UNION ALL SELECT 'bank_reconciliation',s.id,s.created_at,md5(to_jsonb(s)::text),NULL,
  EXISTS(SELECT 1 FROM public.treasury_accounts t WHERE t.id=s.treasury_account_id AND t.branch_id=p_branch AND t.organization_id=h.organization_id AND t.account_type='bank'),s.statement_date
 FROM public.bank_reconciliations s WHERE s.branch_id=p_branch AND s.status='open'
 ), bounded AS MATERIALIZED (SELECT * FROM sources LIMIT 10001), classified AS (
 SELECT s.*,CASE
  WHEN s.origin IS NULL OR s.scope_ok IS DISTINCT FROM true OR s.origin>o.observed_at THEN 'unresolved'
  WHEN s.origin<cutoff OR s.declared_date<=h.through_date THEN 'old_origin'
  WHEN s.other_branch IS NOT NULL AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(o.window_manifest)x WHERE x->>'branch'=s.other_branch::text AND x->>'terminal_valid'='true') THEN 'unresolved'
  WHEN s.other_branch IS NOT NULL AND EXISTS(SELECT 1 FROM jsonb_array_elements(o.window_manifest)x WHERE x->>'branch'=s.other_branch::text AND s.origin<(x->>'cutoff')::timestamptz) THEN 'old_origin'
  WHEN private.fiscal_late_cash_window(o,p_branch,s.origin) IS NULL OR (s.other_branch IS NOT NULL AND private.fiscal_late_cash_window(o,s.other_branch,s.origin) IS NULL) THEN 'unresolved'
  ELSE 'new_origin' END source_class
 FROM bounded s
 )
 SELECT count(*),count(*) FILTER(WHERE source_class='old_origin'),count(*) FILTER(WHERE source_class='new_origin'),count(*) FILTER(WHERE source_class='unresolved'),
 coalesce(jsonb_agg(jsonb_build_array(family,id,digest,source_class) ORDER BY family,id),'[]'::jsonb)
 INTO n,old_n,new_n,unresolved_n,refs FROM classified;
 IF n>10000 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPEN_WORK_SOURCE_LIMIT'); END IF;
 event_coverage:=private.fiscal_owner_event_coverage(h,b,p_branch);
 IF event_coverage->>'success' IS DISTINCT FROM 'true' THEN RETURN event_coverage; END IF;
 RETURN jsonb_build_object('event_coverage',event_coverage,'success',true,'current_source_count',n,'old_origin_count',old_n,'new_origin_count',new_n,'unresolved_count',unresolved_n,
  'source_manifest_digest',md5(refs::text),'terminal_digest',w->>'terminal_digest','historical_status_verified',false,'offline_queue_verified',false,'writer_fence_proven',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_open_work_boundary(private.fiscal_owner_holdings_evidence_scope,private.fiscal_owner_program_balance_bundle,uuid) FROM PUBLIC,anon,authenticated,service_role;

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
  'open_work_boundaries',(SELECT coalesce(jsonb_agg(jsonb_build_object('branch_id',x->>'branch_id','available',x->'proof'->>'success'='true','old_origin_count',x->'proof'->'old_origin_count','new_origin_count',x->'proof'->'new_origin_count','unresolved_count',x->'proof'->'unresolved_count','offline_queue_verified',false,'event_count',x->'proof'->'event_coverage'->'event_count','recorded_effect_count',x->'proof'->'event_coverage'->'recorded_effect_count','event_unresolved_count',x->'proof'->'event_coverage'->'event_unresolved_count') ORDER BY x->>'branch_id'),'[]'::jsonb) FROM jsonb_array_elements(coverage->'rows')x WHERE x->>'kind'='open_work'),
  'review_only',true,'historically_certified',false,'operational_balance_changed',false,'ready',false,'period_sealed',false,'receipt_created',false);
END $$;
COMMIT;
