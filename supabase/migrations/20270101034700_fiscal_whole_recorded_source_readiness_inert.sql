-- Whole recorded source gate evidence, independent of external card/cash evidence.
-- Candidate status is not the final financial-complete or writer/seal gate.
BEGIN;
-- Canonical timestamp serialization for source digests only; business dates
-- remain the original recorded branch workday windows.
ALTER FUNCTION private.fiscal_owner_event_coverage(private.fiscal_owner_holdings_evidence_scope,private.fiscal_owner_program_balance_bundle,uuid) SET timezone TO 'UTC';
CREATE FUNCTION private.fiscal_owner_whole_recorded_source_readiness(h private.fiscal_owner_holdings_evidence_scope,b private.fiscal_owner_program_balance_bundle,coverage jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE o private.fiscal_late_existing_event_observation%ROWTYPE;a private.fiscal_late_observed_archive%ROWTYPE;c private.fiscal_late_existing_core_projection%ROWTYPE;cash private.fiscal_late_cash_reconciliation%ROWTYPE;party private.fiscal_late_party_obligation_projection%ROWTYPE;stock private.fiscal_late_stock_carry_projection%ROWTYPE;
 br uuid;v jsonb;rows jsonb:='[]';issues jsonb:='[]';family jsonb;expected int;events int:=0;effects int:=0;metadata int:=0;unresolved int:=0;cnt int;sum_total int;sum_effect int;sum_meta int;sum_unknown int;expected_days int;actual_days int;consistent_days int;result jsonb;
BEGIN
 IF h.id IS NULL OR b.id IS NULL OR h.owner_id IS DISTINCT FROM auth.uid() OR b.owner_id IS DISTINCT FROM auth.uid() OR b.scope_id IS DISTINCT FROM h.id OR b.scope_digest IS DISTINCT FROM h.scope_digest OR b.organization_id IS DISTINCT FROM h.organization_id OR NOT private.fiscal_stage_owner(h.organization_id) OR NOT private.fiscal_late_coordinate_permissions() THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SOURCE_READINESS_SCOPE_REQUIRED'); END IF;
 SELECT * INTO o FROM private.fiscal_late_existing_event_observation WHERE id=b.observation_id AND organization_id=b.organization_id AND owner_id=b.owner_id AND archive_id=b.archive_id AND archive_digest=b.archive_digest;
 SELECT * INTO a FROM private.fiscal_late_observed_archive WHERE id=b.archive_id AND organization_id=b.organization_id AND owner_id=b.owner_id AND source_digest=b.archive_digest AND branch_scope=h.branch_scope AND period_start=h.period_start AND through_date=h.through_date;
 SELECT * INTO c FROM private.fiscal_late_existing_core_projection WHERE id=b.core_id AND observation_id=o.id AND observation_digest=o.manifest_digest AND organization_id=b.organization_id AND owner_id=b.owner_id;
 SELECT * INTO cash FROM private.fiscal_late_cash_reconciliation WHERE id=b.cash_id AND observation_id=o.id AND observation_digest=o.manifest_digest AND organization_id=b.organization_id AND owner_id=b.owner_id;
 SELECT * INTO party FROM private.fiscal_late_party_obligation_projection WHERE id=b.party_id AND observation_id=o.id AND observation_digest=o.manifest_digest AND core_projection_id=c.id AND core_digest=c.projection_digest AND organization_id=b.organization_id AND owner_id=b.owner_id;
 SELECT * INTO stock FROM private.fiscal_late_stock_carry_projection WHERE id=b.stock_id AND observation_id=o.id AND observation_digest=o.manifest_digest AND core_projection_id=c.id AND core_digest=c.projection_digest AND organization_id=b.organization_id AND owner_id=b.owner_id;
 IF o.id IS NULL OR a.id IS NULL OR c.id IS NULL OR cash.id IS NULL OR party.id IS NULL OR stock.id IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SOURCE_READINESS_LINEAGE_REQUIRED'); END IF;
 IF c.source_count IS DISTINCT FROM (SELECT count(*)::int FROM private.fiscal_late_existing_event e WHERE e.observation_id=o.id AND e.source_kind IN('journal','inventory')) OR c.source_count IS DISTINCT FROM (SELECT count(*)::int FROM private.fiscal_late_existing_core_pin x WHERE x.projection_id=c.id) OR cash.source_count IS DISTINCT FROM (SELECT count(*)::int FROM private.fiscal_late_cash_reconciliation_pin x WHERE x.reconciliation_id=cash.id) OR party.party_count IS DISTINCT FROM (SELECT count(*)::int FROM private.fiscal_late_party_obligation_pin x WHERE x.projection_id=party.id) OR stock.coordinate_count IS DISTINCT FROM (SELECT count(*)::int FROM private.fiscal_late_stock_carry_pin x WHERE x.projection_id=stock.id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SOURCE_READINESS_SOURCE_COUNT_MISMATCH');END IF;
 expected_days:=cardinality(h.branch_scope)*(h.through_date-h.period_start+1);
 SELECT count(*)::int,count(*) FILTER(WHERE x.source_status='recorded_consistent' AND x.original_row IS NOT NULL AND md5(x.original_row::text)=x.source_digest)::int INTO actual_days,consistent_days FROM private.fiscal_late_observed_close x WHERE x.archive_id=a.id AND x.branch_id=ANY(h.branch_scope) AND x.business_date BETWEEN h.period_start AND h.through_date;
 IF actual_days<>expected_days OR consistent_days<>expected_days THEN issues:=issues||jsonb_build_array('OLD_SAVED_CLOSINGS_INCOMPLETE'); END IF;
 IF o.unresolved_count<>0 THEN issues:=issues||jsonb_build_array('ORIGINAL_EVENT_DATES_UNRESOLVED'); END IF;
 IF c.unresolved_count<>0 OR c.quantity_only_count<>0 THEN issues:=issues||jsonb_build_array('JOURNAL_STOCK_EFFECTS_UNRESOLVED'); END IF;
 IF cash.unresolved_count<>0 THEN issues:=issues||jsonb_build_array('TREASURY_DRAWER_UNRESOLVED'); END IF;
 IF party.unresolved_count<>0 OR party.scope_blockers<>0 THEN issues:=issues||jsonb_build_array('RECORDED_PARTY_OBLIGATIONS_UNRESOLVED'); END IF;
 IF stock.scope_issue_count<>0 OR stock.quantity_known_count<>stock.coordinate_count OR stock.value_known_count<>stock.coordinate_count THEN issues:=issues||jsonb_build_array('RECORDED_STOCK_CARRY_UNRESOLVED'); END IF;
 FOREACH br IN ARRAY h.branch_scope LOOP
  IF coverage IS NULL THEN v:=private.fiscal_owner_event_coverage(h,b,br);
  ELSE
   SELECT count(*)::int,(jsonb_agg(x->'proof'->'event_coverage')->0) INTO cnt,v FROM jsonb_array_elements(coverage->'rows')x WHERE x->>'kind'='open_work' AND x->>'branch_id'=br::text;
   IF cnt<>1 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SOURCE_READINESS_SCOPE_REQUIRED');END IF;
  END IF;
  SELECT count(*)::int INTO expected FROM private.fiscal_late_existing_event e WHERE e.observation_id=o.id AND e.branch_id=br;
  IF v->>'success' IS DISTINCT FROM 'true' OR v->>'financial_complete' IS DISTINCT FROM 'false' OR (v->>'event_count')::int IS DISTINCT FROM expected OR v->>'event_coverage_digest' IS NULL OR v->>'event_coverage_digest' !~ '^[0-9a-f]{32}$' OR jsonb_typeof(v->'family_summary') IS DISTINCT FROM 'object' OR (v->>'recorded_effect_count')::int<0 OR (v->>'recorded_metadata_count')::int<0 OR (v->>'event_unresolved_count')::int<0 OR ((v->>'recorded_effect_count')::int+(v->>'recorded_metadata_count')::int+(v->>'event_unresolved_count')::int) IS DISTINCT FROM expected THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SOURCE_READINESS_EVENT_COVERAGE_INVALID');END IF;
  SELECT coalesce(sum((x->>'total')::int),0),coalesce(sum((x->>'recorded_effect_count')::int),0),coalesce(sum((x->>'recorded_metadata_count')::int),0),coalesce(sum((x->>'unresolved_count')::int),0)
  INTO sum_total,sum_effect,sum_meta,sum_unknown FROM jsonb_each(v->'family_summary')f(k,x);
  IF sum_total IS DISTINCT FROM expected OR sum_effect IS DISTINCT FROM (v->>'recorded_effect_count')::int OR sum_meta IS DISTINCT FROM (v->>'recorded_metadata_count')::int OR sum_unknown IS DISTINCT FROM (v->>'event_unresolved_count')::int THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SOURCE_READINESS_EVENT_COVERAGE_INVALID');END IF;
  SELECT coalesce(jsonb_object_agg(k,(x->>'unresolved_count')::int),'{}'::jsonb) INTO family FROM jsonb_each(v->'family_summary')f(k,x) WHERE (x->>'unresolved_count')::int>0;
  rows:=rows||jsonb_build_array(jsonb_build_object('branch_id',br,'event_count',expected,'recorded_effect_count',sum_effect,'recorded_metadata_count',sum_meta,'unresolved_count',sum_unknown,'unresolved_families',family,'coverage_digest',v->>'event_coverage_digest'));
  events:=events+expected;effects:=effects+sum_effect;metadata:=metadata+sum_meta;unresolved:=unresolved+sum_unknown;
 END LOOP;
 IF events IS DISTINCT FROM o.event_count THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SOURCE_READINESS_EVENT_COVERAGE_INVALID');END IF;
 IF unresolved<>0 THEN issues:=issues||jsonb_build_array('ACTIVE_SOURCE_EFFECTS_UNRESOLVED');END IF;
 result:=jsonb_build_object('success',true,'recorded_source_proof_complete_candidate',jsonb_array_length(issues)=0,'old_expected_days',expected_days,'old_consistent_days',consistent_days,'event_count',events,'recorded_effect_count',effects,'recorded_metadata_count',metadata,'unresolved_event_count',unresolved,'branch_rows',rows,'blockers',issues,'historical_physical_balances_verified',false,'external_documents_assessed',false,'writer_fence_proven',false,'source_financial_complete',false,'owner_confirmation_available',false,'ready',false);
 RETURN result||jsonb_build_object('source_readiness_digest',md5(jsonb_build_object('program',b.id,'program_digest',b.source_digest,'archive',a.source_digest,'observation',o.manifest_digest,'core',c.projection_digest,'cash',cash.reconciliation_digest,'party',party.projection_digest,'stock',stock.projection_digest,'result',result)::text));
END $$;
REVOKE ALL ON FUNCTION private.fiscal_owner_whole_recorded_source_readiness(private.fiscal_owner_holdings_evidence_scope,private.fiscal_owner_program_balance_bundle,jsonb) FROM PUBLIC,anon,authenticated,service_role;
DO $preview$
DECLARE f regprocedure:='private.fiscal_owner_final_review_preview(uuid,uuid,text)'::regprocedure;d text;updated text;x record;
BEGIN
 SELECT pg_get_functiondef(f) INTO d;
 IF md5(d)<>'f45e3772a6d3dab57989b5f985f13ed1' THEN RAISE EXCEPTION 'FISCAL_SOURCE_READINESS_PREVIEW_DRIFT';END IF;
 updated:=d;
 FOR x IN SELECT * FROM (VALUES
 ('can_bind boolean;coverage jsonb;','can_bind boolean;coverage jsonb;recorded_source_status jsonb;'),
 ($m$can_bind:=b.id IS NOT NULL$m$,$m$IF b.id IS NOT NULL THEN recorded_source_status:=private.fiscal_owner_whole_recorded_source_readiness(h,b,coverage);
 IF recorded_source_status->>'success' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_SOURCE_READINESS_UNAVAILABLE');END IF;END IF;
 can_bind:=b.id IS NOT NULL$m$),
 ($m$'coordinate_coverage',coverage->>'coverage_digest')::text)$m$,$m$'coordinate_coverage',coverage->>'coverage_digest','source_readiness',recorded_source_status->>'source_readiness_digest')::text)$m$),
 ($m$'program_summary',b.summary,$m$,$m$'program_summary',b.summary,'recorded_source_status',recorded_source_status,$m$)
 )v(marker,replacement)LOOP
  IF (length(updated)-length(replace(updated,x.marker,'')))/length(x.marker)<>1 THEN RAISE EXCEPTION 'FISCAL_SOURCE_READINESS_PREVIEW_DRIFT';END IF;
  updated:=replace(updated,x.marker,x.replacement);
 END LOOP;
 EXECUTE updated;
END $preview$;
COMMIT;
