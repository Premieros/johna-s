-- Explicit owner supplied opening observations are proposals only.
-- Known historical evidence stays protected; no opening or receipt applied.
BEGIN;
DO $choice$
DECLARE d text;marker constant text:=$m$OR v_mode NOT IN('carry_known','owner_adjusted','default_zero_unverified') OR v_mode IS NULL$m$;
 proposal_marker constant text:=$m$'proposal',v_choice,'applied',false$m$;
 public_marker constant text:=$m$'source_digest',combined_digest,'proposals',plan->'proposals',$m$;
BEGIN
 d:=pg_get_functiondef('private.fiscal_preview_bound_opening_plan(uuid,uuid,jsonb,text,jsonb)'::regprocedure);
 IF cardinality(string_to_array(d,marker))<>2 OR cardinality(string_to_array(d,proposal_marker))<>2 THEN RAISE EXCEPTION 'FISCAL_OWNER_OBSERVATION_SOURCE_DRIFT'; END IF;
 d:=replace(d,marker,$m$OR v_mode NOT IN('carry_known','owner_adjusted','default_zero_unverified','owner_cash_count_candidate','owner_external_statement_candidate') OR v_mode IS NULL
     OR (v_mode IN('owner_cash_count_candidate','owner_external_statement_candidate') AND (
      (v_mode='owner_cash_count_candidate' AND v_category<>'cash')
      OR (v_mode='owner_external_statement_candidate' AND v_category NOT IN('bank','card'))
      OR (SELECT array_agg(key ORDER BY key) FROM jsonb_object_keys(v_choice) t(key)) IS DISTINCT FROM ARRAY['amount','mode','opening_date','reason']::text[]
      OR jsonb_typeof(v_choice->'amount') IS DISTINCT FROM 'number'
      OR (v_choice->>'amount')::numeric<0 OR (v_choice->>'amount')::numeric>1000000000000
      OR round((v_choice->>'amount')::numeric,2) IS DISTINCT FROM (v_choice->>'amount')::numeric
      OR v_choice->>'opening_date' IS DISTINCT FROM (cap.through_date+1)::text
      OR (v_mode='owner_external_statement_candidate' AND v_known AND (v_choice->>'amount')::numeric=0)
     ))$m$);
 d:=replace(d,proposal_marker,$m$'proposal',v_choice,'owner_observation_verified',false,'known_evidence_preserved',true,'applied',false$m$);
 EXECUTE d;
 d:=pg_get_functiondef('public.preview_fiscal_owner_opening(uuid,date,text,jsonb)'::regprocedure);
 IF cardinality(string_to_array(d,public_marker))<>2 THEN RAISE EXCEPTION 'FISCAL_OWNER_PROPOSAL_DIGEST_SOURCE_DRIFT'; END IF;
 EXECUTE replace(d,public_marker,$m$'source_digest',combined_digest,'proposal_digest',md5(jsonb_build_object('source_digest',combined_digest,'branch',p_branch_id,'owner',auth.uid(),'through',p_through_date,'choices',p_choices)::text),'proposals',plan->'proposals',$m$);
END $choice$;
COMMIT;
