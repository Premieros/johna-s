-- Current open work classified from original saved boundaries; no historical-status or offline certification.
BEGIN;
CREATE FUNCTION private.fiscal_late_open_work_boundary(h private.fiscal_owner_holdings_evidence_scope,b private.fiscal_owner_program_balance_bundle,p_branch uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE o private.fiscal_late_existing_event_observation%ROWTYPE;w jsonb;cutoff timestamptz;n bigint;old_n int;new_n int;unresolved_n int;refs jsonb;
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
 RETURN jsonb_build_object('success',true,'current_source_count',n,'old_origin_count',old_n,'new_origin_count',new_n,'unresolved_count',unresolved_n,
  'source_manifest_digest',md5(refs::text),'terminal_digest',w->>'terminal_digest','historical_status_verified',false,'offline_queue_verified',false,'writer_fence_proven',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_open_work_boundary(private.fiscal_owner_holdings_evidence_scope,private.fiscal_owner_program_balance_bundle,uuid) FROM PUBLIC,anon,authenticated,service_role;
CREATE OR REPLACE FUNCTION private.fiscal_owner_coordinate_coverage(h private.fiscal_owner_holdings_evidence_scope,p private.fiscal_owner_reporting_opening_plan,b private.fiscal_owner_program_balance_bundle,c private.owner_period_card_settlement_candidate)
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
   open_work:=private.fiscal_late_open_work_boundary(h,b,v_branch);
   proof:=open_work;
   reason:=CASE WHEN open_work->>'success' IS DISTINCT FROM 'true' THEN 'OPEN_WORK_SOURCE_UNVERIFIED'
    WHEN (open_work->>'old_origin_count')::int>0 THEN 'OLD_PERIOD_OPEN_WORK_REQUIRES_RESOLUTION'
    WHEN (open_work->>'unresolved_count')::int>0 THEN 'OPEN_WORK_BOUNDARY_UNVERIFIED'
    ELSE 'OPEN_WORK_OR_OFFLINE_WRITER_FENCE_UNVERIFIED' END;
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
COMMIT;
