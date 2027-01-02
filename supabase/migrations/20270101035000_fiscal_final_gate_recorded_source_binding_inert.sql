-- Bind completed recorded-source evidence to the actual owner final review and
-- final receipt guard. This deliberately leaves every old activation gate false.
BEGIN;
ALTER TABLE private.fiscal_owner_final_review_binding
 ADD COLUMN recorded_source_readiness_digest text CHECK(recorded_source_readiness_digest IS NULL OR recorded_source_readiness_digest ~ '^[0-9a-f]{32}$'),
 ADD COLUMN recorded_source_complete_candidate boolean NOT NULL DEFAULT false,
 ADD CHECK(NOT recorded_source_complete_candidate OR recorded_source_readiness_digest IS NOT NULL);
DO $bind$
DECLARE f regprocedure:='public.bind_fiscal_owner_final_review(uuid,uuid,text,text,uuid,boolean)'::regprocedure;d text;x record;
BEGIN
 SELECT pg_get_functiondef(f) INTO d;
 IF md5(d)<>'9ef837a27638c5f1c1fcea207563a348' THEN RAISE EXCEPTION 'FISCAL_FINAL_SOURCE_BINDING_DRIFT';END IF;
 FOR x IN SELECT * FROM (VALUES
 ($m$coverage jsonb;$m$,$m$coverage jsonb;source_readiness jsonb;$m$),
 ($m$PERFORM pg_advisory_xact_lock(hashtextextended(p.id::text||':final-review:'||p_request_id::text,0));$m$,$m$PERFORM pg_advisory_xact_lock(hashtextextended(p.id::text||':final-review:'||p_request_id::text,0));
 source_readiness:=private.fiscal_owner_whole_recorded_source_readiness(h,b,coverage);
 IF source_readiness->>'success' IS DISTINCT FROM 'true' OR source_readiness IS DISTINCT FROM m->'recorded_source_status' OR source_readiness->>'source_readiness_digest' IS NULL OR source_readiness->>'source_readiness_digest' !~ '^[0-9a-f]{32}$' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_REVIEW_EVIDENCE_CHANGED_OR_MISSING');END IF;$m$),
 ($m$r.coverage_digest IS DISTINCT FROM coverage->>'coverage_digest' THEN$m$,$m$r.coverage_digest IS DISTINCT FROM coverage->>'coverage_digest' OR r.recorded_source_readiness_digest IS DISTINCT FROM source_readiness->>'source_readiness_digest' OR r.recorded_source_complete_candidate IS DISTINCT FROM (source_readiness->>'recorded_source_proof_complete_candidate'='true') THEN$m$),
 ($m$coverage_manifest,coverage_count,coverage_unresolved_count)$m$,$m$coverage_manifest,coverage_count,coverage_unresolved_count,recorded_source_readiness_digest,recorded_source_complete_candidate)$m$),
 ($m$(coverage->>'coverage_unresolved_count')::int) RETURNING$m$,$m$(coverage->>'coverage_unresolved_count')::int,source_readiness->>'source_readiness_digest',source_readiness->>'recorded_source_proof_complete_candidate'='true') RETURNING$m$),
 ($m$'coverage_unresolved_count',r.coverage_unresolved_count,'ready',false$m$,$m$'coverage_unresolved_count',r.coverage_unresolved_count,'recorded_source_readiness_digest',r.recorded_source_readiness_digest,'recorded_source_complete_candidate',r.recorded_source_complete_candidate,'ready',false$m$)
 )v(marker,replacement) LOOP
  IF (length(d)-length(replace(d,x.marker,'')))/length(x.marker)<>1 THEN RAISE EXCEPTION 'FISCAL_FINAL_SOURCE_BINDING_DRIFT';END IF;d:=replace(d,x.marker,x.replacement);
 END LOOP;
 EXECUTE d;
END $bind$;
DO $gate$
DECLARE f regprocedure:='private.fiscal_late_owner_plan_final_gate(uuid,uuid,text)'::regprocedure;d text;x record;
BEGIN
 SELECT pg_get_functiondef(f) INTO d;
 IF md5(d)<>'8a38fe4321c348fbe6fe98c539110698' THEN RAISE EXCEPTION 'FISCAL_FINAL_SOURCE_GATE_DRIFT';END IF;
 FOR x IN SELECT * FROM (VALUES
 ($m$preview jsonb;$m$,$m$preview jsonb;source_readiness jsonb;$m$),
 ($m$SELECT o.id INTO adoption_observation$m$,$m$source_readiness:=private.fiscal_owner_whole_recorded_source_readiness(h,program,NULL);
 IF source_readiness->>'success' IS DISTINCT FROM 'true' OR source_readiness IS DISTINCT FROM preview->'recorded_source_status' OR binding.recorded_source_readiness_digest IS NULL OR binding.recorded_source_readiness_digest IS DISTINCT FROM source_readiness->>'source_readiness_digest' OR binding.recorded_source_complete_candidate IS DISTINCT FROM (source_readiness->>'recorded_source_proof_complete_candidate'='true') THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_COMPREHENSIVE_EVIDENCE_REQUIRED','ready',false,'receipt_created',false,'opening_applied',false,'known_obligations_preserved',true);END IF;
 IF source_readiness->>'recorded_source_proof_complete_candidate' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_COMPREHENSIVE_EVIDENCE_REQUIRED','source_readiness_digest',binding.recorded_source_readiness_digest,'source_blockers',source_readiness->'blockers','ready',false,'receipt_created',false,'opening_applied',false,'known_obligations_preserved',true);END IF;
 SELECT o.id INTO adoption_observation$m$),
 ($m$'final_review_binding_reference',binding.id)$m$,$m$'final_review_binding_reference',binding.id,'source_readiness_digest',binding.recorded_source_readiness_digest)$m$)
 )v(marker,replacement) LOOP
  IF (length(d)-length(replace(d,x.marker,'')))/length(x.marker)<>1 THEN RAISE EXCEPTION 'FISCAL_FINAL_SOURCE_GATE_DRIFT';END IF;d:=replace(d,x.marker,x.replacement);
 END LOOP;
 EXECUTE d;
END $gate$;
DO $receipt$
DECLARE f regprocedure:='private.fiscal_late_owner_final_review_binding_guard()'::regprocedure;d text;needle text:=$m$AND r.coverage_unresolved_count=0$m$;
BEGIN
 SELECT pg_get_functiondef(f) INTO d;
 IF md5(d)<>'f5f018b0d3c8f96ed322152966a29a45' OR (length(d)-length(replace(d,needle,'')))/length(needle)<>1 THEN RAISE EXCEPTION 'FISCAL_FINAL_SOURCE_RECEIPT_GUARD_DRIFT';END IF;
 EXECUTE replace(d,needle,$m$AND r.coverage_unresolved_count=0 AND r.recorded_source_complete_candidate AND r.recorded_source_readiness_digest IS NOT NULL$m$);
END $receipt$;
COMMIT;
