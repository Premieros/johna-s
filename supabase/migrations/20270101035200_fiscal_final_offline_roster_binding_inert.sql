-- Actual owner final review and receipt admission bind the immutable device
-- roster/acknowledgment proof. No legacy device or offline lease is certified.
BEGIN;
ALTER TABLE private.fiscal_offline_drain_barrier ADD COLUMN barrier_seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE;
REVOKE ALL ON SEQUENCE private.fiscal_offline_drain_barrier_barrier_seq_seq FROM PUBLIC,anon,authenticated,service_role;
ALTER TABLE private.fiscal_owner_final_review_binding
 ADD COLUMN offline_drain_readiness_digest text CHECK(offline_drain_readiness_digest IS NULL OR offline_drain_readiness_digest ~ '^[0-9a-f]{32}$'),
 ADD COLUMN offline_drain_complete_candidate boolean NOT NULL DEFAULT false,
 ADD CHECK(NOT offline_drain_complete_candidate OR offline_drain_readiness_digest IS NOT NULL);
CREATE FUNCTION private.fiscal_owner_offline_drain_summary(h private.fiscal_owner_holdings_evidence_scope)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE b private.fiscal_offline_drain_barrier%ROWTYPE;current_roster jsonb;acks jsonb;ack_count int;clear_count int;unresolved int;unverified int;expected int;result jsonb;blockers jsonb;
BEGIN
 IF h.id IS NULL OR h.owner_id IS DISTINCT FROM auth.uid() OR NOT private.fiscal_stage_owner(h.organization_id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OFFLINE_OWNER_SCOPE_REQUIRED');END IF;
 current_roster:=private.fiscal_offline_registry_manifest(h.organization_id,h.branch_scope);
 SELECT * INTO b FROM private.fiscal_offline_drain_barrier WHERE scope_id=h.id AND scope_digest=h.scope_digest AND organization_id=h.organization_id AND owner_id=h.owner_id AND branch_scope=h.branch_scope AND period_start=h.period_start AND through_date=h.through_date ORDER BY barrier_seq DESC LIMIT 1;
 expected:=coalesce(jsonb_array_length(b.registry_manifest),jsonb_array_length(current_roster));
 SELECT coalesce(jsonb_agg(jsonb_build_array(x.device_id,x.evidence_digest,x.ack_seq,x.unresolved_count,x.receipt_candidate_count,x.verified_receipt_count,x.local_candidate_clear) ORDER BY x.device_id),'[]'::jsonb),count(*)::int,count(*) FILTER(WHERE x.local_candidate_clear)::int,coalesce(sum(x.unresolved_count),0)::int,coalesce(sum(x.receipt_candidate_count-x.verified_receipt_count),0)::int INTO acks,ack_count,clear_count,unresolved,unverified FROM(SELECT DISTINCT ON(a.device_id) a.* FROM private.fiscal_offline_drain_ack a WHERE a.barrier_id=b.id AND EXISTS(SELECT 1 FROM jsonb_array_elements(b.registry_manifest)m WHERE m->>0=a.device_id::text) ORDER BY a.device_id,a.ack_seq DESC)x;
 blockers:=jsonb_build_array('LEGACY_CLIENT_COVERAGE_UNKNOWN','OFFLINE_LEASE_NOT_ENFORCED','LOCAL_QUEUES_NOT_FROZEN','OPERATION_PAYLOAD_RECEIPTS_NOT_PROVEN');
 IF b.id IS NULL THEN blockers:=blockers||jsonb_build_array('DEVICE_ROSTER_NOT_PREPARED');ELSIF b.registry_manifest IS DISTINCT FROM current_roster THEN blockers:=blockers||jsonb_build_array('DEVICE_ROSTER_CHANGED');END IF;
 IF ack_count<>expected OR clear_count<>expected THEN blockers:=blockers||jsonb_build_array('DEVICE_ACKNOWLEDGMENTS_INCOMPLETE');END IF;
 result:=jsonb_build_object('success',true,'barrier_available',b.id IS NOT NULL,'registered_device_count',expected,'current_registered_device_count',jsonb_array_length(current_roster),'acknowledged_device_count',ack_count,'local_clear_candidate_count',clear_count,'observed_unresolved_count',unresolved,'unverified_receipt_count',unverified,'roster_changed',b.id IS NOT NULL AND b.registry_manifest IS DISTINCT FROM current_roster,'legacy_unknown_clients',true,'offline_lease_enforced',false,'local_queues_frozen',false,'receipt_payload_verified',false,'whole_branch_verified',false,'ready',false,'blockers',blockers);
 RETURN result||jsonb_build_object('offline_drain_readiness_digest',md5(jsonb_build_object('scope',h.id,'scope_digest',h.scope_digest,'current_roster',current_roster,'barrier',b.id,'registered_roster',b.registry_digest,'acknowledgments',acks,'result',result)::text));
END $$;
REVOKE ALL ON FUNCTION private.fiscal_owner_offline_drain_summary(private.fiscal_owner_holdings_evidence_scope) FROM PUBLIC,anon,authenticated,service_role;
DO $device_routes$
DECLARE f regprocedure;d text;x record;
BEGIN
 FOR x IN SELECT * FROM (VALUES
 ('public.ack_fiscal_offline_drain(uuid,uuid,text,uuid,uuid,integer[],text[])','d6c2563efc307eb8d2dd566041251d15',$m$IF NOT FOUND OR b.registry_manifest IS DISTINCT FROM private.fiscal_offline_registry_manifest(org,b.branch_scope)$m$,$m$IF NOT FOUND OR EXISTS(SELECT 1 FROM private.fiscal_offline_drain_barrier newer WHERE newer.scope_id=b.scope_id AND newer.barrier_seq>b.barrier_seq) OR b.registry_manifest IS DISTINCT FROM private.fiscal_offline_registry_manifest(org,b.branch_scope)$m$),
 ('public.get_fiscal_offline_device_barriers(uuid,uuid,text)','f3c4d0d9d05a34d41d5d939b58cda176',$m$AND EXISTS(SELECT 1 FROM jsonb_array_elements(b.registry_manifest)m WHERE m->>0=d.id::text) ORDER BY b.created_at DESC,b.id DESC LIMIT 12$m$,$m$AND EXISTS(SELECT 1 FROM jsonb_array_elements(b.registry_manifest)m WHERE m->>0=d.id::text) AND NOT EXISTS(SELECT 1 FROM private.fiscal_offline_drain_barrier newer WHERE newer.scope_id=b.scope_id AND newer.barrier_seq>b.barrier_seq) ORDER BY b.barrier_seq DESC LIMIT 12$m$),
 ('public.get_fiscal_owner_offline_barrier_status(uuid,uuid,text,uuid)','23d061f4befb3bdd277d1b3632265d86',$m$'roster_changed',current_manifest IS DISTINCT FROM b.registry_manifest$m$,$m$'roster_changed',(current_manifest IS DISTINCT FROM b.registry_manifest OR EXISTS(SELECT 1 FROM private.fiscal_offline_drain_barrier newer WHERE newer.scope_id=b.scope_id AND newer.barrier_seq>b.barrier_seq))$m$)
 )v(signature,expected,marker,replacement) LOOP
  f:=x.signature::regprocedure;SELECT pg_get_functiondef(f) INTO d;
  IF md5(d)<>x.expected OR (length(d)-length(replace(d,x.marker,'')))/length(x.marker)<>1 THEN RAISE EXCEPTION 'FISCAL_OFFLINE_BARRIER_ROUTE_DRIFT';END IF;
  d:=replace(d,x.marker,x.replacement);IF x.signature NOT LIKE 'public.get_fiscal_offline_device_barriers%' THEN IF (length(d)-length(replace(d,$m$'whole_branch_verified',false$m$,'')))/length($m$'whole_branch_verified',false$m$)<>1 THEN RAISE EXCEPTION 'FISCAL_OFFLINE_BARRIER_ROUTE_DRIFT';END IF;d:=replace(d,$m$'whole_branch_verified',false$m$,$m$'whole_branch_verified',false,'receipt_payload_verified',false$m$);END IF;EXECUTE d;
 END LOOP;
END $device_routes$;
DO $preview$
DECLARE f regprocedure:='private.fiscal_owner_final_review_preview(uuid,uuid,text)'::regprocedure;d text;x record;
BEGIN
 SELECT pg_get_functiondef(f) INTO d;
 IF md5(d)<>'e6e1ab9fe47977af87f178cb259acf0a' THEN RAISE EXCEPTION 'FISCAL_OFFLINE_FINAL_PREVIEW_DRIFT';END IF;
 FOR x IN SELECT * FROM (VALUES
 ($m$recorded_source_status jsonb;$m$,$m$recorded_source_status jsonb;offline_status jsonb;$m$),
 ($m$can_bind:=b.id IS NOT NULL$m$,$m$offline_status:=private.fiscal_owner_offline_drain_summary(h);
 IF offline_status->>'success' IS DISTINCT FROM 'true' OR offline_status->>'offline_drain_readiness_digest' IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OFFLINE_FINAL_REVIEW_UNAVAILABLE');END IF;
 can_bind:=b.id IS NOT NULL$m$),
 ($m$'source_readiness',recorded_source_status->>'source_readiness_digest')::text)$m$,$m$'source_readiness',recorded_source_status->>'source_readiness_digest','offline_drain_readiness',offline_status->>'offline_drain_readiness_digest')::text)$m$),
 ($m$'recorded_source_status',recorded_source_status,$m$,$m$'recorded_source_status',recorded_source_status,'offline_drain_status',offline_status,$m$)
 )v(marker,replacement) LOOP
  IF (length(d)-length(replace(d,x.marker,'')))/length(x.marker)<>1 THEN RAISE EXCEPTION 'FISCAL_OFFLINE_FINAL_PREVIEW_DRIFT';END IF;d:=replace(d,x.marker,x.replacement);
 END LOOP;EXECUTE d;
END $preview$;
DO $bind$
DECLARE f regprocedure:='public.bind_fiscal_owner_final_review(uuid,uuid,text,text,uuid,boolean)'::regprocedure;d text;x record;
BEGIN
 SELECT pg_get_functiondef(f) INTO d;
 IF md5(d)<>'9da254ed2ebd5f8ff2c009f3ef1fc7ad' THEN RAISE EXCEPTION 'FISCAL_OFFLINE_FINAL_BIND_DRIFT';END IF;
 FOR x IN SELECT * FROM (VALUES
 ($m$source_readiness jsonb;$m$,$m$source_readiness jsonb;offline_status jsonb;$m$),
 ($m$SELECT * INTO r FROM private.fiscal_owner_final_review_binding WHERE plan_id=p.id AND request_id=p_request_id;$m$,$m$PERFORM pg_advisory_xact_lock(hashtextextended(h.organization_id::text||':fiscal-offline-roster',0));
 offline_status:=private.fiscal_owner_offline_drain_summary(h);
 IF offline_status->>'success' IS DISTINCT FROM 'true' OR offline_status IS DISTINCT FROM m->'offline_drain_status' OR offline_status->>'offline_drain_readiness_digest' IS NULL OR offline_status->>'offline_drain_readiness_digest' !~ '^[0-9a-f]{32}$' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_REVIEW_EVIDENCE_CHANGED_OR_MISSING');END IF;
 SELECT * INTO r FROM private.fiscal_owner_final_review_binding WHERE plan_id=p.id AND request_id=p_request_id;$m$),
 ($m$r.recorded_source_complete_candidate IS DISTINCT FROM (source_readiness->>'recorded_source_proof_complete_candidate'='true') THEN$m$,$m$r.recorded_source_complete_candidate IS DISTINCT FROM (source_readiness->>'recorded_source_proof_complete_candidate'='true') OR r.offline_drain_readiness_digest IS DISTINCT FROM offline_status->>'offline_drain_readiness_digest' OR r.offline_drain_complete_candidate IS DISTINCT FROM (offline_status->>'whole_branch_verified'='true') THEN$m$),
 ($m$recorded_source_readiness_digest,recorded_source_complete_candidate)$m$,$m$recorded_source_readiness_digest,recorded_source_complete_candidate,offline_drain_readiness_digest,offline_drain_complete_candidate)$m$),
 ($m$source_readiness->>'recorded_source_proof_complete_candidate'='true') RETURNING$m$,$m$source_readiness->>'recorded_source_proof_complete_candidate'='true',offline_status->>'offline_drain_readiness_digest',offline_status->>'whole_branch_verified'='true') RETURNING$m$),
 ($m$'recorded_source_complete_candidate',r.recorded_source_complete_candidate,'ready',false$m$,$m$'recorded_source_complete_candidate',r.recorded_source_complete_candidate,'offline_drain_readiness_digest',r.offline_drain_readiness_digest,'offline_drain_complete_candidate',r.offline_drain_complete_candidate,'ready',false$m$)
 )v(marker,replacement) LOOP
  IF (length(d)-length(replace(d,x.marker,'')))/length(x.marker)<>1 THEN RAISE EXCEPTION 'FISCAL_OFFLINE_FINAL_BIND_DRIFT';END IF;d:=replace(d,x.marker,x.replacement);
 END LOOP;EXECUTE d;
END $bind$;
DO $gate$
DECLARE f regprocedure:='private.fiscal_late_owner_plan_final_gate(uuid,uuid,text)'::regprocedure;d text;x record;
BEGIN
 SELECT pg_get_functiondef(f) INTO d;
 IF md5(d)<>'88bcc5413458d9f33e956512f0f9ea87' THEN RAISE EXCEPTION 'FISCAL_OFFLINE_FINAL_GATE_DRIFT';END IF;
 FOR x IN SELECT * FROM (VALUES
 ($m$source_readiness jsonb;$m$,$m$source_readiness jsonb;offline_status jsonb;$m$),
 ($m$source_readiness:=private.fiscal_owner_whole_recorded_source_readiness(h,program,NULL);$m$,$m$PERFORM pg_advisory_xact_lock(hashtextextended(h.organization_id::text||':fiscal-offline-roster',0));
 offline_status:=private.fiscal_owner_offline_drain_summary(h);
 IF offline_status->>'success' IS DISTINCT FROM 'true' OR offline_status IS DISTINCT FROM preview->'offline_drain_status' OR binding.offline_drain_readiness_digest IS NULL OR binding.offline_drain_readiness_digest IS DISTINCT FROM offline_status->>'offline_drain_readiness_digest' OR binding.offline_drain_complete_candidate IS DISTINCT FROM (offline_status->>'whole_branch_verified'='true') THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_COMPREHENSIVE_EVIDENCE_REQUIRED','ready',false,'receipt_created',false,'opening_applied',false,'known_obligations_preserved',true);END IF;
 source_readiness:=private.fiscal_owner_whole_recorded_source_readiness(h,program,NULL);$m$),
 ($m$'source_blockers',source_readiness->'blockers','ready',false$m$,$m$'source_blockers',source_readiness->'blockers','offline_drain_readiness_digest',binding.offline_drain_readiness_digest,'offline_drain_blockers',offline_status->'blockers','ready',false$m$),
 ($m$SELECT o.id INTO adoption_observation$m$,$m$IF offline_status->>'whole_branch_verified' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_COMPREHENSIVE_EVIDENCE_REQUIRED','source_readiness_digest',binding.recorded_source_readiness_digest,'offline_drain_readiness_digest',binding.offline_drain_readiness_digest,'offline_drain_blockers',offline_status->'blockers','ready',false,'receipt_created',false,'opening_applied',false,'known_obligations_preserved',true);END IF;
 SELECT o.id INTO adoption_observation$m$),
 ($m$'source_readiness_digest',binding.recorded_source_readiness_digest);$m$,$m$'source_readiness_digest',binding.recorded_source_readiness_digest,'offline_drain_readiness_digest',binding.offline_drain_readiness_digest);$m$)
 )v(marker,replacement) LOOP
  IF (length(d)-length(replace(d,x.marker,'')))/length(x.marker)<>1 THEN RAISE EXCEPTION 'FISCAL_OFFLINE_FINAL_GATE_DRIFT';END IF;d:=replace(d,x.marker,x.replacement);
 END LOOP;EXECUTE d;
END $gate$;
DO $receipt$
DECLARE f regprocedure:='private.fiscal_late_owner_final_review_binding_guard()'::regprocedure;d text;needle text:=$m$AND r.recorded_source_complete_candidate AND r.recorded_source_readiness_digest IS NOT NULL$m$;
BEGIN
 SELECT pg_get_functiondef(f) INTO d;
 IF md5(d)<>'4b8ec31c3cbe375c7209cb56cf55baa5' OR (length(d)-length(replace(d,needle,'')))/length(needle)<>1 THEN RAISE EXCEPTION 'FISCAL_OFFLINE_FINAL_RECEIPT_GUARD_DRIFT';END IF;
 EXECUTE replace(d,needle,$m$AND r.recorded_source_complete_candidate AND r.recorded_source_readiness_digest IS NOT NULL AND r.offline_drain_complete_candidate AND r.offline_drain_readiness_digest IS NOT NULL$m$);
END $receipt$;
COMMIT;
