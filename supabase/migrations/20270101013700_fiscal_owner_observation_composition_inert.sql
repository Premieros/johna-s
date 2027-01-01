BEGIN;
-- Compose exact inactive observations in one STABLE statement snapshot.
-- No certification, lock/fence claim, proposal, packet, receipt or app grant.
CREATE FUNCTION private.fiscal_observe_owner_readiness(p_org uuid,p_end date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE closes jsonb; treasury jsonb; parties jsonb; inventory jsonb; work jsonb;
 scope uuid[]; scope_after uuid[]; branch_map jsonb; registry_before jsonb; registry_after jsonb;
 close_keys jsonb; treasury_keys jsonb; observations jsonb; expected_count integer; actual_count integer;
BEGIN
 -- The first reader enforces exact active owner and all authorized org branches.
 closes:=private.fiscal_inspect_saved_close_evidence(p_org,p_end);
 IF closes->>'success' IS DISTINCT FROM 'true' THEN
   RETURN jsonb_build_object('success',false,'ready',false,'stage','saved_closes','error',closes->>'error');
 END IF;
 branch_map:=closes->'branches';
 IF jsonb_typeof(branch_map) IS DISTINCT FROM 'object' THEN RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_DIAGNOSTIC_STAGE_SHAPE_MISMATCH'); END IF;
 SELECT array_agg(id ORDER BY id) INTO scope FROM public.branches WHERE organization_id=p_org AND is_active;
 expected_count:=cardinality(scope);
 IF expected_count IS NULL OR expected_count=0 OR (SELECT count(*) FROM jsonb_object_keys(branch_map))<>expected_count
   OR EXISTS(SELECT 1 FROM unnest(scope) x(id) WHERE NOT branch_map ? x.id::text) THEN
   RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_DIAGNOSTIC_SCOPE_MISMATCH');
 END IF;
 SELECT count(*),jsonb_object_agg(branch_id::text,evidence_revision) INTO actual_count,registry_before
 FROM private.fiscal_period_registry WHERE organization_id=p_org AND branch_id=ANY(scope);
 IF actual_count<>expected_count OR EXISTS(SELECT 1 FROM jsonb_each(branch_map) x
   WHERE x.value->'revision' IS DISTINCT FROM registry_before->x.key OR x.value->>'candidate_start' IS NULL) THEN
   RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_DIAGNOSTIC_REVISION_UNVERIFIED');
 END IF;
 -- Each unchanged source reader retains its own independent existing authority.
 treasury:=private.fiscal_inspect_treasury_evidence(p_org,p_end);
 IF treasury->>'success' IS DISTINCT FROM 'true' THEN
   RETURN jsonb_build_object('success',false,'ready',false,'stage','treasury','error',treasury->>'error');
 END IF;
 parties:=private.fiscal_inspect_party_evidence(p_org,p_end);
 IF parties->>'success' IS DISTINCT FROM 'true' THEN
   RETURN jsonb_build_object('success',false,'ready',false,'stage','party','error',parties->>'error');
 END IF;
 inventory:=private.fiscal_inspect_inventory_evidence(p_org,p_end);
 IF inventory->>'success' IS DISTINCT FROM 'true' THEN
   RETURN jsonb_build_object('success',false,'ready',false,'stage','inventory','error',inventory->>'error');
 END IF;
 work:=private.fiscal_inspect_open_work(p_org,p_end);
 IF work->>'success' IS DISTINCT FROM 'true' THEN
   RETURN jsonb_build_object('success',false,'ready',false,'stage','open_work','error',work->>'error');
 END IF;
 -- All stages must explicitly be observations, never certified ready.
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(jsonb_build_array(closes,treasury,parties,inventory,work)) a
   WHERE a->'ready' IS DISTINCT FROM 'false'::jsonb OR a->'observed_only' IS DISTINCT FROM 'true'::jsonb) THEN
   RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_DIAGNOSTIC_STAGE_TRUTH_MISMATCH');
 END IF;
 -- Do not interpret a missing response domain as an empty/complete source.
 IF jsonb_typeof(branch_map) IS DISTINCT FROM 'object'
  OR jsonb_typeof(treasury->'branches') IS DISTINCT FROM 'object'
  OR jsonb_typeof(treasury->'recorded_accounts') IS DISTINCT FROM 'array'
  OR jsonb_typeof(treasury->'candidate_treasury_events') IS DISTINCT FROM 'array'
  OR jsonb_typeof(parties->'sources') IS DISTINCT FROM 'array'
  OR jsonb_typeof(inventory->'sources') IS DISTINCT FROM 'array'
  OR jsonb_typeof(inventory->'cutover_observations') IS DISTINCT FROM 'array'
  OR jsonb_typeof(inventory->'debt_observations') IS DISTINCT FROM 'array'
  OR jsonb_typeof(inventory->'debt_settlement_observations') IS DISTINCT FROM 'array'
  OR jsonb_typeof(work->'current_sources') IS DISTINCT FROM 'array'
  OR EXISTS(SELECT 1 FROM jsonb_each(branch_map) x WHERE jsonb_typeof(x.value->'sources') IS DISTINCT FROM 'array')
  OR EXISTS(SELECT 1 FROM jsonb_each(treasury->'branches') x WHERE jsonb_typeof(x.value->'saved_movements') IS DISTINCT FROM 'array') THEN
   RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_DIAGNOSTIC_STAGE_SHAPE_MISMATCH');
 END IF;
 -- Cross-check the canonical saved close IDs/digests repeated by the treasury reader.
 IF (SELECT count(*) FROM jsonb_object_keys(treasury->'branches'))<>expected_count
   OR EXISTS(SELECT 1 FROM jsonb_each(treasury->'branches') x
       WHERE NOT branch_map ? x.key OR x.value->'revision' IS DISTINCT FROM registry_before->x.key) THEN
   RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_DIAGNOSTIC_SCOPE_MISMATCH');
 END IF;
 SELECT COALESCE(jsonb_agg(jsonb_build_array(b.key,s->>'id',s->>'digest') ORDER BY b.key,s->>'id'),'[]'::jsonb)
 INTO close_keys FROM jsonb_each(branch_map) b CROSS JOIN LATERAL jsonb_array_elements(b.value->'sources') s;
 SELECT COALESCE(jsonb_agg(jsonb_build_array(b.key,s->>'daily_close_id',s->>'digest') ORDER BY b.key,s->>'daily_close_id'),'[]'::jsonb)
 INTO treasury_keys FROM jsonb_each(treasury->'branches') b CROSS JOIN LATERAL jsonb_array_elements(b.value->'saved_movements') s;
 IF close_keys IS DISTINCT FROM treasury_keys OR EXISTS(SELECT 1 FROM jsonb_array_elements(close_keys) a GROUP BY a->>0,a->>1 HAVING count(*)<>1)
   OR EXISTS(SELECT 1 FROM jsonb_array_elements(close_keys) a WHERE a->>1 IS NULL OR a->>2 IS NULL) THEN
   RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_DIAGNOSTIC_CLOSE_SOURCE_MISMATCH');
 END IF;
 -- Source IDs/digests are mandatory except intentionally sanitized individual blockers.
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(parties->'sources') x WHERE x->>'id' IS NULL OR x->>'digest' IS NULL)
  OR EXISTS(SELECT 1 FROM jsonb_array_elements(inventory->'sources') x WHERE x->>'id' IS NULL OR x->>'digest' IS NULL)
  OR EXISTS(SELECT 1 FROM jsonb_array_elements(work->'current_sources') x
     WHERE x->>'id' IS NULL OR (x->>'blocker' IS DISTINCT FROM 'TRANSFER_SCOPE_UNVERIFIED' AND x->>'digest' IS NULL))
  OR EXISTS(SELECT 1 FROM jsonb_array_elements(treasury->'candidate_treasury_events') x
     WHERE x->>'id' IS NULL OR (x->>'blocker' IS DISTINCT FROM 'TREASURY_SCOPE_UNVERIFIED' AND x->>'digest' IS NULL)) THEN
   RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_DIAGNOSTIC_SOURCE_IDENTITY_UNVERIFIED');
 END IF;
 -- Do not enlarge source scope. A deliberately sanitized invalid transfer
 -- observation has only its own source ID and blocker, never endpoint data.
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(treasury->'recorded_accounts') x WHERE NOT COALESCE(branch_map ? (x->>'branch_id'),false))
   OR EXISTS(SELECT 1 FROM jsonb_array_elements(treasury->'candidate_treasury_events') x
      WHERE (x->>'blocker' IS DISTINCT FROM 'TREASURY_SCOPE_UNVERIFIED') AND
        ((x->>'from_branch_id' IS NOT NULL AND NOT branch_map ? (x->>'from_branch_id'))
         OR (x->>'to_branch_id' IS NOT NULL AND NOT branch_map ? (x->>'to_branch_id'))))
   OR EXISTS(SELECT 1 FROM jsonb_array_elements(parties->'sources') x WHERE NOT COALESCE(branch_map ? (x->>'branch_id'),false))
   OR EXISTS(SELECT 1 FROM jsonb_array_elements(inventory->'sources') x WHERE NOT COALESCE(branch_map ? (x->>'branch_id'),false))
   OR EXISTS(SELECT 1 FROM jsonb_array_elements(inventory->'cutover_observations') x WHERE NOT COALESCE(branch_map ? (x->>'branch_id'),false))
   OR EXISTS(SELECT 1 FROM jsonb_array_elements(inventory->'debt_observations') x WHERE NOT COALESCE(branch_map ? (x->>'branch_id'),false))
   OR EXISTS(SELECT 1 FROM jsonb_array_elements(inventory->'debt_settlement_observations') x WHERE NOT COALESCE(branch_map ? (x->>'branch_id'),false))
   OR EXISTS(SELECT 1 FROM jsonb_array_elements(work->'current_sources') x
     WHERE x->>'blocker' IS DISTINCT FROM 'TRANSFER_SCOPE_UNVERIFIED'
       AND (NOT COALESCE(branch_map ? (x->>'branch_id'),false)
         OR (x->>'destination_branch_id' IS NOT NULL AND NOT branch_map ? (x->>'destination_branch_id')))) THEN
   RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_DIAGNOSTIC_SOURCE_SCOPE_MISMATCH');
 END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(treasury->'candidate_treasury_events') x GROUP BY x->>'id' HAVING count(*)<>1)
   OR EXISTS(SELECT 1 FROM jsonb_array_elements(parties->'sources') x GROUP BY x->>'kind',x->>'id' HAVING count(*)<>1)
   OR EXISTS(SELECT 1 FROM jsonb_array_elements(inventory->'sources') x GROUP BY x->>'kind',x->>'id' HAVING count(*)<>1)
   OR EXISTS(SELECT 1 FROM jsonb_array_elements(work->'current_sources') x GROUP BY x->>'kind',x->>'id' HAVING count(*)<>1) THEN
   RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_DIAGNOSTIC_DUPLICATE_SOURCE');
 END IF;
 -- Same MVCC snapshot only, not the future committed all-writer fence.
 SELECT array_agg(id ORDER BY id) INTO scope_after FROM public.branches WHERE organization_id=p_org AND is_active;
 SELECT jsonb_object_agg(branch_id::text,evidence_revision) INTO registry_after
 FROM private.fiscal_period_registry WHERE organization_id=p_org AND branch_id=ANY(scope_after);
 IF scope_after IS DISTINCT FROM scope OR registry_after IS DISTINCT FROM registry_before
   OR NOT private.fiscal_stage_owner(p_org)
   OR EXISTS(SELECT 1 FROM unnest(scope_after) x(id) WHERE NOT public.user_may_access_branch(x.id)) THEN
   RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_DIAGNOSTIC_STALE');
 END IF;
 observations:=jsonb_build_object('organization_id',p_org,'period_end',p_end,'branch_scope',scope,
   'registry_revisions',registry_before,'saved_closes',closes,'treasury',treasury,'party',parties,'inventory',inventory,'open_work',work);
 RETURN jsonb_build_object('success',true,'ready',false,'observed_only',true,'observation_digest',md5(observations::text),
  'observation',observations,'blockers',jsonb_build_array(
   'FISCAL_VERIFIED_OPERATING_START_AND_HISTORICAL_NONOPERATION_REQUIRED',
   'FISCAL_VERIFIED_HISTORICAL_SETTINGS_AND_CUTOFF_REQUIRED','FISCAL_VERIFIED_OPENING_AND_PHYSICAL_CASH_REQUIRED',
   'FISCAL_BANK_AND_CARD_SETTLEMENT_RECONCILIATION_REQUIRED','FISCAL_AR_AP_HISTORICAL_ALLOCATION_RECONCILIATION_REQUIRED',
   'FISCAL_PHYSICAL_STOCK_COUNT_UNIT_COST_DEBT_RECONCILIATION_REQUIRED','FISCAL_PENDING_AND_OFFLINE_WORK_RECONCILIATION_REQUIRED',
   'FISCAL_COMMITTED_ALL_WRITER_FENCE_REQUIRED','FISCAL_TRUSTED_OWNER_PROPOSAL_AND_CONFIRMATION_REQUIRED'));
END;
$$;
-- Recompute exact current diagnostic, not a client authority or seal receipt.
CREATE FUNCTION private.fiscal_observation_current(p_org uuid,p_end date,p_expected_digest text)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE observed jsonb;
BEGIN
 observed:=private.fiscal_observe_owner_readiness(p_org,p_end);
 IF observed->>'success' IS DISTINCT FROM 'true' THEN RETURN observed; END IF;
 IF p_expected_digest IS NULL OR p_expected_digest !~ '^[0-9a-f]{32}$'
   OR p_expected_digest IS DISTINCT FROM observed->>'observation_digest' THEN
   RETURN jsonb_build_object('success',false,'ready',false,'current',false,'error','FISCAL_DIAGNOSTIC_STALE');
 END IF;
 RETURN jsonb_build_object('success',true,'ready',false,'observed_only',true,'current',true);
END;
$$;
REVOKE ALL ON FUNCTION private.fiscal_observe_owner_readiness(uuid,date),private.fiscal_observation_current(uuid,date,text)
 FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
