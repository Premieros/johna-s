-- Explicit owner-documented late opening decision draft, bound to immutable
-- original closing archive. This is not assessed physical cash or a fiscal
-- confirmation. No known stock, AR/AP or unsettled tender is altered.
BEGIN;
CREATE TABLE private.fiscal_late_opening_proposal(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),archive_id uuid NOT NULL REFERENCES private.fiscal_late_observed_archive(id),
 owner_id uuid NOT NULL REFERENCES public.users(id),request_id uuid NOT NULL,source_digest text NOT NULL,
 choices jsonb NOT NULL CHECK(jsonb_typeof(choices)='object'),proposal_digest text NOT NULL CHECK(proposal_digest~'^[0-9a-f]{32}$'),
 submitted_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 UNIQUE(archive_id,request_id)
);
ALTER TABLE private.fiscal_late_opening_proposal ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_late_opening_proposal FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_late_opening_proposal_immutable BEFORE UPDATE OR DELETE ON private.fiscal_late_opening_proposal FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

CREATE FUNCTION private.fiscal_late_archive_for_owner(p_branch uuid,p_archive uuid,p_digest text)
RETURNS private.fiscal_late_observed_archive LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE a private.fiscal_late_observed_archive%ROWTYPE;v_digest text;n integer;
BEGIN
 IF NOT public.can_review_fiscal_period(p_branch) OR p_archive IS NULL OR p_digest IS NULL THEN RETURN NULL; END IF;
 SELECT x.* INTO a FROM private.fiscal_late_observed_archive x JOIN public.branches b ON b.organization_id=x.organization_id AND b.id=p_branch AND b.is_active
 WHERE x.id=p_archive AND x.owner_id=auth.uid() AND x.source_digest=p_digest;
 IF NOT FOUND OR NOT private.fiscal_stage_owner(a.organization_id) OR NOT p_branch=ANY(a.branch_scope)
 OR a.branch_scope IS DISTINCT FROM (SELECT array_agg(b.id ORDER BY b.id) FROM public.branches b WHERE b.organization_id=a.organization_id)
 OR EXISTS(SELECT 1 FROM public.branches b WHERE b.organization_id=a.organization_id AND (NOT b.is_active OR NOT public.can_review_fiscal_period(b.id)))
 THEN RETURN NULL; END IF;
 SELECT count(*)::int,md5(jsonb_agg(jsonb_build_array(c.branch_id,c.business_date,c.source_id,c.source_digest,c.source_status) ORDER BY c.branch_id,c.business_date)::text)
 INTO n,v_digest FROM private.fiscal_late_observed_close c WHERE c.archive_id=a.id;
 IF n<>cardinality(a.branch_scope)*(a.through_date-a.period_start+1) OR v_digest IS DISTINCT FROM a.source_digest
 OR EXISTS(SELECT 1 FROM private.fiscal_late_observed_close c WHERE c.archive_id=a.id AND c.source_status<>'missing' AND md5(c.original_row::text) IS DISTINCT FROM c.source_digest)
 THEN RETURN NULL; END IF;
 RETURN a;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_late_archive_for_owner(uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.get_fiscal_late_opening_basis(p_branch_id uuid,p_archive_id uuid,p_source_digest text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE a private.fiscal_late_observed_archive%ROWTYPE;v_rows jsonb;p private.fiscal_late_opening_proposal%ROWTYPE;
BEGIN
 a:=private.fiscal_late_archive_for_owner(p_branch_id,p_archive_id,p_source_digest);
 IF a.id IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_ARCHIVE_SOURCE_UNKNOWN'); END IF;
 WITH coverage AS (
  SELECT c.branch_id,count(*)::int expected_days,count(*) FILTER(WHERE c.source_status='recorded_consistent')::int consistent_days,
  count(*) FILTER(WHERE c.source_status='missing')::int missing_days,
  count(*) FILTER(WHERE c.source_status IN('saved_unverified','saved_conflicting'))::int unresolved_days
  FROM private.fiscal_late_observed_close c WHERE c.archive_id=a.id GROUP BY c.branch_id
 ), terminal AS (
  SELECT c.branch_id,c.source_status,c.original_row->'report_snapshot' snapshot
  FROM private.fiscal_late_observed_close c WHERE c.archive_id=a.id AND c.business_date=a.through_date
 )
 SELECT jsonb_object_agg(v.branch_id::text,jsonb_build_object(
  'expected_days',v.expected_days,'consistent_days',v.consistent_days,'missing_days',v.missing_days,'unresolved_days',v.unresolved_days,
  'terminal_status',t.source_status,
  -- A saved daily cash movement is NOT a physical or carried balance.
  'recorded_terminal_cash_net',CASE WHEN t.source_status='recorded_consistent' AND jsonb_typeof(t.snapshot->'cash_after_outflows')='number' THEN t.snapshot->'cash_after_outflows' END,
  'recorded_terminal_card_sales',CASE WHEN t.source_status='recorded_consistent' AND jsonb_typeof(t.snapshot->'payment_methods')='array'
   THEN (SELECT CASE WHEN count(*)=1 AND count(*) FILTER(WHERE jsonb_typeof(x->'sales_total')='number')=1 THEN jsonb_agg(x->'sales_total')->0 END
    FROM jsonb_array_elements(t.snapshot->'payment_methods') x WHERE x->>'method'='card') END,
  'historical_holdings_assessed',false,'operational_obligations_protected',true
 )) INTO v_rows FROM coverage v JOIN terminal t USING(branch_id);
 IF v_rows IS NULL OR (SELECT count(*) FROM jsonb_object_keys(v_rows))<>cardinality(a.branch_scope) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_ARCHIVE_SOURCE_UNKNOWN'); END IF;
 SELECT * INTO p FROM private.fiscal_late_opening_proposal WHERE archive_id=a.id AND owner_id=auth.uid() ORDER BY submitted_at DESC,id DESC LIMIT 1;
 RETURN jsonb_build_object('success',true,'archive_class','late_observed_saved_closes','archive_reference',a.id,'source_digest',a.source_digest,
 'opening_date',a.through_date+1,'branches',v_rows,'previous_proposal_digest',p.proposal_digest,'previous_choices',p.choices,
 'ready',false,'owner_confirmation_available',false,'historically_certified',false,'whole_holdings_assessed',false,'opening_applied',false,'receipt_created',false);
END; $$;

CREATE FUNCTION public.save_fiscal_late_opening_proposal(p_branch_id uuid,p_archive_id uuid,p_source_digest text,p_request_id uuid,p_choices jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE a private.fiscal_late_observed_archive%ROWTYPE;p private.fiscal_late_opening_proposal%ROWTYPE;branch uuid;entry jsonb;choice jsonb;category text;mode text;amount numeric;
 documents integer:=0;deferred integer:=0;preserved integer:=0;zeros integer:=0;
BEGIN
 a:=private.fiscal_late_archive_for_owner(p_branch_id,p_archive_id,p_source_digest);
 IF a.id IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_ARCHIVE_SOURCE_UNKNOWN'); END IF;
 IF p_request_id IS NULL OR jsonb_typeof(p_choices) IS DISTINCT FROM 'object' OR octet_length(p_choices::text)>65536
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_OPENING_PROPOSAL_INVALID'); END IF;
 PERFORM 1 FROM public.organizations WHERE id=a.organization_id AND is_active FOR UPDATE NOWAIT;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED'); END IF;
 a:=private.fiscal_late_archive_for_owner(p_branch_id,p_archive_id,p_source_digest);
 IF a.id IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_ARCHIVE_SOURCE_UNKNOWN'); END IF;
 IF EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=a.organization_id)
 OR EXISTS(SELECT 1 FROM private.fiscal_period_registry WHERE organization_id=a.organization_id AND sealed_through IS NOT NULL)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PERIOD_ALREADY_BOUND'); END IF;
 IF (SELECT array_agg(x ORDER BY x) FROM jsonb_object_keys(p_choices) x) IS DISTINCT FROM (SELECT array_agg(b::text ORDER BY b::text) FROM unnest(a.branch_scope) b)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_OPENING_SCOPE_INVALID'); END IF;
 FOREACH branch IN ARRAY a.branch_scope LOOP
  entry:=p_choices->branch::text;
  IF jsonb_typeof(entry) IS DISTINCT FROM 'object' OR (SELECT array_agg(x ORDER BY x) FROM jsonb_object_keys(entry) x) IS DISTINCT FROM ARRAY['bank','card','cash']
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_OPENING_SCOPE_INVALID'); END IF;
  FOREACH category IN ARRAY ARRAY['cash','bank','card'] LOOP
   choice:=entry->category;mode:=choice->>'mode';
   IF jsonb_typeof(choice) IS DISTINCT FROM 'object' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_OPENING_PROPOSAL_INVALID'); END IF;
   IF mode='defer_unverified' AND (SELECT array_agg(x ORDER BY x) FROM jsonb_object_keys(choice) x)=ARRAY['mode'] THEN deferred:=deferred+1;
   ELSIF mode='carry_known' AND (SELECT array_agg(x ORDER BY x) FROM jsonb_object_keys(choice) x)=ARRAY['mode'] THEN preserved:=preserved+1;
   ELSIF mode='owner_document_candidate' AND (SELECT array_agg(x ORDER BY x) FROM jsonb_object_keys(choice) x)=ARRAY['amount','mode','opening_date','reference']
   AND jsonb_typeof(choice->'amount')='number' AND jsonb_typeof(choice->'reference')='string'
   AND length(btrim(choice->>'reference')) BETWEEN 3 AND 512 AND choice->>'opening_date'=(a.through_date+1)::text THEN
    amount:=(choice->>'amount')::numeric;
    IF amount<0 OR amount>999999999999.99 OR round(amount,2)<>amount THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_OPENING_AMOUNT_INVALID'); END IF;
    documents:=documents+1;
   ELSIF mode='default_zero_unverified' AND category='cash'
    AND (SELECT array_agg(x ORDER BY x) FROM jsonb_object_keys(choice) x)=ARRAY['amount','mode','reason']
    AND choice->'amount'='0'::jsonb AND jsonb_typeof(choice->'reason')='string' AND length(btrim(choice->>'reason')) BETWEEN 3 AND 512
    AND EXISTS(SELECT 1 FROM private.fiscal_late_observed_close c WHERE c.archive_id=a.id AND c.branch_id=branch AND c.business_date=a.through_date AND c.source_status='missing') THEN
    -- Explicit new REPORTING zero candidate only if no terminal saved
    -- close was observed. Never certify that old/physical cash was zero.
    zeros:=zeros+1;
   ELSE RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_OPENING_DECISION_UNSUPPORTED'); END IF;
  END LOOP;
 END LOOP;
 SELECT * INTO p FROM private.fiscal_late_opening_proposal WHERE archive_id=a.id AND request_id=p_request_id;
 IF FOUND THEN
  IF p.owner_id<>auth.uid() OR p.source_digest<>a.source_digest OR p.choices<>p_choices THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REQUEST_CONFLICT'); END IF;
 ELSE
  INSERT INTO private.fiscal_late_opening_proposal(archive_id,owner_id,request_id,source_digest,choices,proposal_digest)
  VALUES(a.id,auth.uid(),p_request_id,a.source_digest,p_choices,md5(jsonb_build_object('archive',a.id,'source',a.source_digest,'owner',auth.uid(),'choices',p_choices)::text)) RETURNING * INTO p;
 END IF;
 RETURN jsonb_build_object('success',true,'proposal_digest',p.proposal_digest,'submitted_at',p.submitted_at,'opening_date',a.through_date+1,
 'document_candidates',documents,'deferred_unknown',deferred,'preserve_known',preserved,'explicit_reporting_zero_candidates',zeros,
 'operational_obligations_protected',true,'owner_document_candidates_verified',false,'ready',false,'historically_certified',false,'whole_holdings_assessed',false,
 'owner_confirmation_available',false,'opening_applied',false,'receipt_created',false);
EXCEPTION WHEN lock_not_available THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SOURCE_SCOPE_BUSY');
WHEN OTHERS THEN RAISE LOG 'late opening proposal failure SQLSTATE %',SQLSTATE;RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_OPENING_PROPOSAL_FAILED');
END; $$;
REVOKE ALL ON FUNCTION public.get_fiscal_late_opening_basis(uuid,uuid,text),public.save_fiscal_late_opening_proposal(uuid,uuid,text,uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_fiscal_late_opening_basis(uuid,uuid,text),public.save_fiscal_late_opening_proposal(uuid,uuid,text,uuid,jsonb) TO authenticated;
COMMIT;
