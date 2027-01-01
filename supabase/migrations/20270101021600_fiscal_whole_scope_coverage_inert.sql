-- Private, immutable whole-scope source coverage observation. No settlement,
-- opening, historical certification, public materializer, or ready gate.
BEGIN;
CREATE TABLE private.fiscal_whole_scope_coverage (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 organization_id uuid NOT NULL REFERENCES public.organizations(id),
 owner_id uuid NOT NULL,
 through_date date NOT NULL,
 request_id uuid NOT NULL,
 capture_id uuid REFERENCES private.fiscal_prospective_capture(id),
 revisions jsonb NOT NULL CHECK(jsonb_typeof(revisions)='object'),
 observation_digest text NOT NULL CHECK(observation_digest ~ '^[0-9a-f]{32}$'),
 coverage_digest text NOT NULL CHECK(coverage_digest ~ '^[0-9a-f]{32}$'),
 coordinate_manifest jsonb NOT NULL CHECK(jsonb_typeof(coordinate_manifest)='array'),
 party_source_manifest jsonb NOT NULL CHECK(jsonb_typeof(party_source_manifest)='array'),
 inventory_source_manifest jsonb NOT NULL CHECK(jsonb_typeof(inventory_source_manifest)='array'),
 recorded_gl_archive jsonb NOT NULL CHECK(jsonb_typeof(recorded_gl_archive)='object'),
 summary jsonb NOT NULL CHECK(jsonb_typeof(summary)='object'),
 created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 UNIQUE(organization_id,request_id)
);
ALTER TABLE private.fiscal_whole_scope_coverage ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_whole_scope_coverage FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_whole_scope_coverage_immutable BEFORE UPDATE OR DELETE ON private.fiscal_whole_scope_coverage
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

-- Capture recorded journal amounts and exact source identity only after a
-- real final pin and observed next workday, in the same existing scope lock.
-- This is not certification of historical completeness, or GL opening balance.
CREATE FUNCTION private.fiscal_observe_recorded_gl_archive(p_org uuid,p_capture uuid,p_scope uuid[])
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE cap private.fiscal_prospective_capture%ROWTYPE; pin private.fiscal_prospective_old_daily_close_pin%ROWTYPE;
 c public.daily_closes%ROWTYPE; b uuid; cutoff timestamptz; result jsonb:='{}'; rows jsonb; n bigint; conflicts bigint; budget bigint:=20000;
BEGIN
 SELECT * INTO cap FROM private.fiscal_prospective_capture WHERE id=p_capture AND organization_id=p_org AND owner_id=auth.uid();
 IF NOT FOUND THEN RETURN '{}'::jsonb; END IF;
 FOREACH b IN ARRAY p_scope LOOP
  SELECT * INTO pin FROM private.fiscal_prospective_old_daily_close_pin WHERE capture_id=p_capture AND branch_id=b AND business_date=cap.through_date;
  IF NOT FOUND OR NOT COALESCE(pg_input_is_valid(cap.boundaries->b::text->>'cutoff_at','timestamp with time zone'),false) THEN
   result:=result||jsonb_build_object(b::text,jsonb_build_object('available',false,'blocker','FISCAL_GL_FINAL_PIN_REQUIRED'));CONTINUE; END IF;
  cutoff:=(cap.boundaries->b::text->>'cutoff_at')::timestamptz;
  SELECT * INTO c FROM public.daily_closes WHERE id=pin.daily_close_id AND branch_id=b AND business_date=cap.through_date AND status='closed';
  IF NOT FOUND OR pin.source_digest IS DISTINCT FROM md5(to_jsonb(c)::text) OR pin.report_snapshot IS DISTINCT FROM c.report_snapshot
   OR c.report_snapshot->>'window_end' IS NULL OR (c.report_snapshot->>'window_end')::timestamptz IS DISTINCT FROM cutoff
   OR statement_timestamp()<cutoff
   OR NOT EXISTS(SELECT 1 FROM private.fiscal_manual_day_close_source src WHERE src.daily_close_id=c.id AND src.branch_id=b
      AND src.effective_date=cap.through_date AND src.snapshot_digest=md5(c.report_snapshot::text) AND src.window_end=cutoff)
   OR NOT EXISTS(SELECT 1 FROM public.business_day_state WHERE branch_id=b AND business_date=cap.through_date+1 AND started_at=cutoff)
   OR EXISTS(SELECT 1 FROM public.shifts WHERE branch_id=b AND status='open')
   OR EXISTS(SELECT 1 FROM public.orders WHERE branch_id=b AND status IN('open','held'))
  THEN result:=result||jsonb_build_object(b::text,jsonb_build_object('available',false,'blocker','FISCAL_GL_FINAL_PIN_CONFLICT'));CONTINUE; END IF;
  SELECT count(*) INTO conflicts FROM public.journal_entries j WHERE j.branch_id=b AND
   ((j.entry_date<=cap.through_date AND j.created_at>=cutoff) OR (j.entry_date>cap.through_date AND j.created_at<cutoff)
    OR j.entry_date IS NULL OR j.created_at IS NULL);
  IF EXISTS(SELECT 1 FROM public.journal_entries j WHERE j.branch_id=b AND j.entry_date<=cap.through_date AND j.created_at<cutoff
   AND (NOT EXISTS(SELECT 1 FROM public.journal_entry_lines l WHERE l.journal_entry_id=j.id)
    OR (SELECT sum(l.debit) FROM public.journal_entry_lines l WHERE l.journal_entry_id=j.id) IS DISTINCT FROM
       (SELECT sum(l.credit) FROM public.journal_entry_lines l WHERE l.journal_entry_id=j.id)
    OR EXISTS(SELECT 1 FROM public.journal_entry_lines l LEFT JOIN public.chart_of_accounts a ON a.id=l.account_id AND a.branch_id=b
      WHERE l.journal_entry_id=j.id AND (a.id IS NULL OR l.debit IS NULL OR l.credit IS NULL OR l.debit<0 OR l.credit<0))))
  THEN result:=result||jsonb_build_object(b::text,jsonb_build_object('available',false,'blocker','FISCAL_GL_SOURCE_CONTRADICTION'));CONTINUE; END IF;
  WITH bounded AS (
   SELECT j.id journal_id,j.entry_number,j.entry_date,j.created_at,md5(to_jsonb(j)::text) journal_digest,
    l.id line_id,md5(to_jsonb(l)::text) line_digest,l.debit,l.credit,a.id account_id,a.code account_code,a.name account_name,md5(to_jsonb(a)::text) account_digest
   FROM public.journal_entries j JOIN public.journal_entry_lines l ON l.journal_entry_id=j.id
   JOIN public.chart_of_accounts a ON a.id=l.account_id AND a.branch_id=b
   WHERE j.branch_id=b AND j.entry_date<=cap.through_date AND j.created_at<cutoff
   LIMIT (budget+1)
  ) SELECT count(*),CASE WHEN count(*)<=budget THEN COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.entry_date,x.entry_number,x.line_id),'[]') END
   INTO n,rows FROM bounded x;
  IF n>budget THEN result:=result||jsonb_build_object(b::text,jsonb_build_object('available',false,'blocker','FISCAL_GL_ARCHIVE_LIMIT'));CONTINUE; END IF;
  budget:=budget-n;
  result:=result||jsonb_build_object(b::text,jsonb_build_object('available',true,'historically_certified',false,'posting_dates_only',true,
   'cutoff_pin_id',pin.daily_close_id,'cutoff_pin_digest',pin.source_digest,'date_conflicts',conflicts,'rows',rows));
 END LOOP;
 RETURN result;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_observe_recorded_gl_archive(uuid,uuid,uuid[]) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.fiscal_materialize_whole_scope_coverage(p_org uuid,p_through date,p_request uuid,p_capture uuid,p_revisions jsonb,p_expected_observation text)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_scope uuid[]; revisions jsonb; observation jsonb; sources jsonb; coords jsonb; party_coords jsonb; inventory_coords jsonb; gl_archive jsonb;
 n bigint; summary jsonb; digest text; current_obs text; prior private.fiscal_whole_scope_coverage%ROWTYPE; snapshot_id uuid;
BEGIN
 IF NOT private.fiscal_stage_owner(p_org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED'); END IF;
 IF p_through IS NULL OR p_request IS NULL OR jsonb_typeof(p_revisions) IS DISTINCT FROM 'object'
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_COVERAGE_REQUEST_INVALID'); END IF;
 PERFORM 1 FROM public.organizations WHERE id=p_org AND is_active FOR UPDATE;
 IF NOT FOUND OR NOT private.fiscal_stage_owner(p_org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED'); END IF;
 SELECT array_agg(id ORDER BY id) INTO v_scope FROM public.branches WHERE organization_id=p_org;
 IF v_scope IS NULL OR cardinality(v_scope)>64 OR EXISTS(SELECT 1 FROM public.branches WHERE organization_id=p_org AND is_active IS DISTINCT FROM true)
 OR EXISTS(SELECT 1 FROM unnest(v_scope) b(id) WHERE NOT public.can_review_fiscal_period(b.id)) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN'); END IF;
 IF p_capture IS NOT NULL AND NOT EXISTS(SELECT 1 FROM private.fiscal_prospective_capture c
 WHERE c.id=p_capture AND c.organization_id=p_org AND c.owner_id=auth.uid() AND c.through_date=p_through
 AND (SELECT array_agg(key::uuid ORDER BY key::uuid) FROM jsonb_object_keys(c.boundaries) t(key))=v_scope)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_CAPTURE_UNKNOWN'); END IF;
 revisions:=private.fiscal_scope_revisions(p_org,v_scope);
 IF revisions IS NULL OR revisions IS DISTINCT FROM p_revisions THEN RETURN jsonb_build_object('success',false,'error','FISCAL_COVERAGE_STALE'); END IF;
 IF EXISTS(SELECT 1 FROM private.fiscal_period_registry WHERE organization_id=p_org AND sealed_through IS NOT NULL)
 OR EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=p_org)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_COVERAGE_SEALED'); END IF;
 observation:=private.fiscal_observe_owner_readiness(p_org,p_through);
 IF observation->>'success' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error',observation->>'error'); END IF;
 current_obs:=observation->>'observation_digest';sources:=observation->'observation';
 IF sources->'registry_revisions' IS DISTINCT FROM revisions OR (p_expected_observation IS NOT NULL AND p_expected_observation IS DISTINCT FROM current_obs)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_COVERAGE_SOURCE_CHANGED'); END IF;
 -- Complete current catalog/account coordinate census, separate from source
 -- movements and previous selected proofs. UUIDs/digests remain private.
 WITH raw_coords AS (
 SELECT 'treasury_account' kind,t.id::text id,t.branch_id,md5(to_jsonb(t)::text) row_digest,
 CASE WHEN t.organization_id IS DISTINCT FROM p_org OR g.id IS NULL THEN 'TREASURY_ACCOUNT_SCOPE_CONTRADICTION'
 WHEN t.account_type='bank' AND (SELECT count(*) FROM public.bank_reconciliations r WHERE r.branch_id=t.branch_id AND r.treasury_account_id=t.id AND r.statement_date=p_through AND r.status='completed' AND r.difference=0 AND r.closed_at IS NOT NULL)<>1 THEN 'BANK_STATEMENT_RECONCILIATION_MISSING_OR_AMBIGUOUS'
 WHEN t.account_type='bank' THEN 'BANK_SETTLEMENT_EXTERNAL_EVIDENCE_REQUIRED'
 ELSE 'PHYSICAL_OR_SETTLEMENT_EVIDENCE_REQUIRED' END blocker
 FROM public.treasury_accounts t LEFT JOIN public.chart_of_accounts g ON g.id=t.account_id AND g.branch_id=t.branch_id WHERE t.branch_id=ANY(v_scope)
 UNION ALL SELECT 'gl_account',g.id::text,g.branch_id,md5(to_jsonb(g)::text),'GL_HISTORIC_OPENING_UNVERIFIED' FROM public.chart_of_accounts g WHERE g.branch_id=ANY(v_scope)
 UNION ALL SELECT 'customer',c.id::text,c.branch_id,md5(to_jsonb(c)::text),'PARTY_HISTORIC_ALLOCATION_UNVERIFIED' FROM public.customers c WHERE c.branch_id=ANY(v_scope)
 UNION ALL SELECT 'supplier',s.id::text,s.branch_id,md5(to_jsonb(s)::text),'PARTY_HISTORIC_ALLOCATION_UNVERIFIED' FROM public.suppliers s WHERE s.branch_id=ANY(v_scope)
 UNION ALL SELECT 'warehouse',w.id::text,w.branch_id,md5(to_jsonb(w)::text),'WAREHOUSE_PHYSICAL_COUNT_REQUIRED' FROM public.warehouses w WHERE w.branch_id=ANY(v_scope)
 UNION ALL SELECT 'product',p.id::text,p.branch_id,md5(to_jsonb(p)::text),'PRODUCT_HOLDINGS_UNVERIFIED' FROM public.products p WHERE p.branch_id=ANY(v_scope)
 UNION ALL SELECT 'raw_material',r.id::text,r.branch_id,md5(to_jsonb(r)::text),CASE WHEN r.unit_id IS NULL THEN 'RAW_MEASUREMENT_UNIT_MISSING' ELSE 'RAW_HOLDINGS_UNVERIFIED' END FROM public.raw_materials r WHERE r.branch_id=ANY(v_scope)
 UNION ALL SELECT 'inventory_unit',u.id::text,u.branch_id,md5(to_jsonb(u)::text),'UNIT_HOLDINGS_UNVERIFIED' FROM public.inventory_units u WHERE u.branch_id=ANY(v_scope)
 UNION ALL SELECT 'bank_reconciliation',r.id::text,r.branch_id,md5(to_jsonb(r)::text),CASE WHEN t.id IS NULL THEN 'BANK_RECONCILIATION_ACCOUNT_CONTRADICTION'
 WHEN r.status<>'completed' OR r.difference<>0 OR r.closed_at IS NULL THEN 'BANK_RECONCILIATION_INCOMPLETE'
 ELSE 'BANK_SETTLEMENT_EXTERNAL_EVIDENCE_REQUIRED' END
 FROM public.bank_reconciliations r LEFT JOIN public.treasury_accounts t ON t.id=r.treasury_account_id AND t.branch_id=r.branch_id AND t.organization_id=p_org AND t.account_type='bank'
 WHERE r.branch_id=ANY(v_scope) AND r.statement_date<=p_through
 UNION ALL SELECT 'bank_statement_line',l.id::text,r.branch_id,md5(to_jsonb(l)::text),
 CASE WHEN l.matched_journal_entry_id IS NOT NULL AND j.id IS NULL THEN 'BANK_STATEMENT_JOURNAL_CONTRADICTION'
 WHEN j.id IS NULL THEN 'BANK_STATEMENT_LINE_UNMATCHED'
 ELSE 'BANK_SETTLEMENT_EXTERNAL_EVIDENCE_REQUIRED' END
 FROM public.bank_statement_lines l JOIN public.bank_reconciliations r ON r.id=l.reconciliation_id
 LEFT JOIN public.journal_entries j ON j.id=l.matched_journal_entry_id AND j.branch_id=r.branch_id
 WHERE r.branch_id=ANY(v_scope) AND r.statement_date<=p_through
 ), bounded AS (SELECT * FROM raw_coords LIMIT 20001)
 SELECT count(*),CASE WHEN count(*)<=20000 THEN COALESCE(jsonb_agg(jsonb_build_object('kind',kind,'id',id,'branch_id',branch_id,'digest',row_digest,'blocker',blocker) ORDER BY kind,branch_id,id),'[]'::jsonb) END INTO n,coords FROM bounded;
 IF n>20000 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_COVERAGE_LIMIT_REQUIRES_REVIEW'); END IF;
 -- Retain the exact bounded document/event census from the observed source,
 -- not the amount/identity payload. It is immutable and included in digest.
 SELECT COALESCE(jsonb_agg(jsonb_build_object('kind',x->>'kind','id',x->>'id','branch_id',x->>'branch_id',
 'digest',x->>'digest','blocker',x->>'blocker') ORDER BY x->>'kind',x->>'branch_id',x->>'id'),'[]')
 INTO party_coords FROM jsonb_array_elements(sources->'party'->'sources') x;
 SELECT COALESCE(jsonb_agg(jsonb_build_object('kind',x->>'kind','id',x->>'id','branch_id',x->>'branch_id','item_id',x->>'item_id','warehouse_id',x->>'warehouse_id',
 'digest',x->>'digest','blocker',x->>'blocker') ORDER BY x->>'kind',x->>'branch_id',x->>'id'),'[]')
 INTO inventory_coords FROM jsonb_array_elements(sources->'inventory'->'sources') x;
 gl_archive:=private.fiscal_observe_recorded_gl_archive(p_org,p_capture,v_scope);
 -- Do not assume catalogue entries with no observed activity have zero holdings;
 -- count uncovered candidate records, not outstanding debt/stock quantities.
 SELECT jsonb_build_object(
 'branch_count',cardinality(v_scope),'coordinate_count',n,
 'coordinates_by_kind',(SELECT COALESCE(jsonb_object_agg(kind,cnt),'{}') FROM (SELECT x->>'kind' kind,count(*) cnt FROM jsonb_array_elements(coords) x GROUP BY 1) q),
 'coordinate_blockers',(SELECT COALESCE(jsonb_object_agg(code,cnt),'{}') FROM (SELECT x->>'blocker' code,count(*) cnt FROM jsonb_array_elements(coords) x GROUP BY 1) q),
 'saved_missing_dates',(SELECT COALESCE(sum(jsonb_array_length(x.value->'missing_dates')),0) FROM jsonb_each(sources->'saved_closes'->'branches') x),
 'saved_duplicate_dates',(SELECT COALESCE(sum(jsonb_array_length(x.value->'duplicate_dates')),0) FROM jsonb_each(sources->'saved_closes'->'branches') x),
 'saved_invalid_dates',(SELECT COALESCE(sum(jsonb_array_length(x.value->'invalid_dates')),0) FROM jsonb_each(sources->'saved_closes'->'branches') x),
 'observed_party_sources',jsonb_array_length(sources->'party'->'sources'),
 'observed_inventory_sources',jsonb_array_length(sources->'inventory'->'sources'),
 'observed_treasury_events',jsonb_array_length(sources->'treasury'->'candidate_treasury_events'),
 'observed_open_work',jsonb_array_length(sources->'open_work'->'current_sources'),
 'treasury_coordinates_without_selected_proof',(SELECT count(*) FROM jsonb_array_elements(coords) x WHERE x->>'kind'='treasury_account'
  AND NOT EXISTS(SELECT 1 FROM private.fiscal_recorded_treasury_cutoff_manifest m WHERE m.capture_id=p_capture AND m.branch_id::text=x->>'branch_id' AND m.account_id::text=x->>'id')),
 'party_documents_without_selected_proof',(SELECT count(*) FROM jsonb_array_elements(sources->'party'->'sources') x WHERE x->>'kind' IN('purchase','sale','supplier_opening','employee_historical_entry')
  AND NOT EXISTS(SELECT 1 FROM private.fiscal_selected_obligation_manifest m WHERE m.capture_id=p_capture AND m.branch_id::text=x->>'branch_id' AND m.source_id::text=x->>'id')),
 'current_lots_without_selected_proof',(SELECT count(*) FROM jsonb_array_elements(sources->'inventory'->'sources') x WHERE x->>'kind' IN('product_lot','raw_lot','unit_lot')
  AND NOT EXISTS(SELECT 1 FROM private.fiscal_selected_inventory_holding_manifest m WHERE m.capture_id=p_capture AND m.branch_id::text=x->>'branch_id' AND m.lot_id::text=x->>'id' AND m.kind=CASE x->>'kind' WHEN 'product_lot' THEN 'product' WHEN 'raw_lot' THEN 'raw' ELSE 'unit' END)),
 'physical_cash_verified',false,'bank_settlement_verified',false,'card_merchant_verified',false,'physical_stock_verified',false,'whole_holdings_assessed',false,'archive_complete',false,'committed_fence_complete',false
 ) INTO summary;
 digest:=md5(jsonb_build_object('scope',v_scope,'revisions',revisions,'through',p_through,'capture_id',p_capture,'observation_digest',current_obs,'coordinates',coords,'party_source_manifest',party_coords,'inventory_source_manifest',inventory_coords,'recorded_gl_archive',gl_archive,'summary',summary)::text);
 SELECT * INTO prior FROM private.fiscal_whole_scope_coverage WHERE organization_id=p_org AND request_id=p_request;
 IF FOUND THEN
  IF prior.owner_id=auth.uid() AND prior.coverage_digest=digest AND prior.capture_id IS NOT DISTINCT FROM p_capture AND prior.through_date=p_through THEN
   RETURN jsonb_build_object('success',true,'ready',false,'coverage_id',prior.id,'coverage_digest',digest,'summary',summary,'replay',true);
  END IF;
  RETURN jsonb_build_object('success',false,'error','FISCAL_COVERAGE_REQUEST_CONFLICT');
 END IF;
 INSERT INTO private.fiscal_whole_scope_coverage(organization_id,owner_id,through_date,request_id,capture_id,revisions,observation_digest,coverage_digest,coordinate_manifest,party_source_manifest,inventory_source_manifest,recorded_gl_archive,summary)
 VALUES(p_org,auth.uid(),p_through,p_request,p_capture,revisions,current_obs,digest,coords,party_coords,inventory_coords,gl_archive,summary) RETURNING id INTO snapshot_id;
 RETURN jsonb_build_object('success',true,'ready',false,'coverage_id',snapshot_id,'coverage_digest',digest,'summary',summary,'replay',false);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_materialize_whole_scope_coverage(uuid,date,uuid,uuid,jsonb,text) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
