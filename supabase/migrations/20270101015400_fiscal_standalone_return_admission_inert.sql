-- Inactive trusted preview admission for private bounded standalone return.
-- No public API/grants, no legacy/direct correction changes or activation.
BEGIN;
CREATE TABLE private.fiscal_standalone_return_admission (
 operation_id uuid PRIMARY KEY REFERENCES private.fiscal_standalone_return_receipt(operation_id),
 source_fingerprint text NOT NULL CHECK(source_fingerprint ~ '^[0-9a-f]{64}$'),
 payload_fingerprint text NOT NULL CHECK(payload_fingerprint ~ '^[0-9a-f]{64}$'),
 admitted_revision bigint NOT NULL CHECK(admitted_revision>=0),
 work_date date NOT NULL,
 admitted_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
ALTER TABLE private.fiscal_standalone_return_admission ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_standalone_return_admission FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_standalone_return_admission_immutable
 BEFORE UPDATE OR DELETE ON private.fiscal_standalone_return_admission
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

-- Read-only exact admitted replay. NULL means receipt status unknown, not
-- that a new operation is permitted. A prior non-admitted private receipt
-- is recoverable by status only; cannot be retroactively admitted.
CREATE FUNCTION private.fiscal_existing_admitted_standalone_return(p_operation uuid,p_purchase uuid,p_payload_fingerprint text,p_source_fingerprint text)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE found_status jsonb; a private.fiscal_standalone_return_admission%ROWTYPE;
BEGIN
 found_status:=private.fiscal_standalone_return_receipt_status(p_operation,p_purchase,p_payload_fingerprint);
 IF found_status->>'success' IS DISTINCT FROM 'true' THEN RETURN NULL; END IF;
 SELECT * INTO a FROM private.fiscal_standalone_return_admission WHERE operation_id=p_operation;
 IF NOT FOUND OR a.payload_fingerprint IS DISTINCT FROM p_payload_fingerprint
 OR a.source_fingerprint IS DISTINCT FROM p_source_fingerprint
 OR a.work_date IS DISTINCT FROM (found_status->>'work_date')::date
 OR a.admitted_revision+1 IS DISTINCT FROM (found_status->>'committed_revision')::bigint
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RETURN_ADMISSION_UNVERIFIED'); END IF;
 RETURN found_status||jsonb_build_object('replay',true,'admitted',true,
   'source_fingerprint',a.source_fingerprint,'payload_fingerprint',a.payload_fingerprint);
END;
$$;

CREATE FUNCTION private.fiscal_admit_standalone_return(
 p_operation uuid,p_purchase uuid,p_items jsonb,p_reason text,p_expected_payload_fingerprint text,p_expected_source_fingerprint text)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE actor uuid:=auth.uid(); p public.purchases%ROWTYPE; org uuid; scoped_branch uuid;
 normalized jsonb; req jsonb; actual_payload text; locked jsonb; prior jsonb; observed jsonb;
 outcome jsonb; after_status jsonb; revision bigint; work_date date;
BEGIN
 IF actor IS NULL OR NOT EXISTS(SELECT 1 FROM public.users u WHERE u.id=actor AND u.is_active)
 OR NOT public.can_permission('purchases.manage')
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RETURN_SOURCE_UNVERIFIED'); END IF;
 SELECT * INTO p FROM public.purchases WHERE id=p_purchase;
 IF NOT FOUND OR NOT public.user_may_access_branch(p.branch_id)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RETURN_SOURCE_UNVERIFIED'); END IF;
 scoped_branch:=p.branch_id;
 SELECT b.organization_id INTO org FROM public.branches b JOIN public.organizations o ON o.id=b.organization_id
 WHERE b.id=scoped_branch AND b.is_active AND o.is_active;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RETURN_SOURCE_UNVERIFIED'); END IF;
 IF p_operation IS NULL OR p_expected_payload_fingerprint IS NULL OR p_expected_payload_fingerprint !~ '^[0-9a-f]{64}$'
 OR p_expected_source_fingerprint IS NULL OR p_expected_source_fingerprint !~ '^[0-9a-f]{64}$'
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RETURN_PREVIEW_REQUIRED'); END IF;
 IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_EXPLICIT_RETURN_LINES_REQUIRED'); END IF;
 IF jsonb_array_length(p_items)=0 OR jsonb_array_length(p_items)>1000
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_EXPLICIT_RETURN_LINES_REQUIRED'); END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_items) a WHERE jsonb_typeof(a) IS DISTINCT FROM 'object'
  OR NOT COALESCE(pg_input_is_valid(a->>'purchase_item_id','uuid'),false)
  OR jsonb_typeof(a->'quantity') IS DISTINCT FROM 'number'
  OR CASE WHEN jsonb_typeof(a->'quantity')='number' THEN (a->>'quantity')::numeric<=0 ELSE true END
  OR (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(CASE WHEN jsonb_typeof(a)='object' THEN a ELSE '{}'::jsonb END) k)
   IS DISTINCT FROM ARRAY['purchase_item_id','quantity']::text[])
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RETURN_LINES_INVALID'); END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_items) a GROUP BY (a->>'purchase_item_id')::uuid HAVING count(*)<>1)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RETURN_LINES_INVALID'); END IF;
 SELECT jsonb_agg(jsonb_build_object('purchase_item_id',(a->>'purchase_item_id')::uuid,'quantity',(a->>'quantity')::numeric)
  ORDER BY (a->>'purchase_item_id')::uuid) INTO normalized FROM jsonb_array_elements(p_items) a;
 req:=jsonb_build_object('items',normalized,'reason',p_reason);
 actual_payload:=private.fiscal_standalone_return_fingerprint(org,scoped_branch,actor,p_purchase,p_operation,req);
 IF actual_payload IS DISTINCT FROM p_expected_payload_fingerprint
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RETURN_PAYLOAD_MISMATCH'); END IF;
 -- Same admitted operation can recover read-only after source or stage
 -- changes. No new movement and no status information about another actor.
 prior:=private.fiscal_existing_admitted_standalone_return(p_operation,p_purchase,actual_payload,p_expected_source_fingerprint);
 IF prior IS NOT NULL THEN RETURN prior; END IF;
 IF NOT private.fiscal_stage_ready(org) OR NOT private.fiscal_standalone_return_ready(org)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_STANDALONE_RETURN_NOT_READY'); END IF;
 -- Same existing ordered fence before settings/state, source and its exact
 -- dependent rows. Recompute in a fresh statement snapshot after waiting.
 locked:=private.fiscal_scope_revisions(org,ARRAY[scoped_branch]);
 IF locked IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN'); END IF;
 PERFORM 1 FROM public.branch_settings WHERE branch_id=scoped_branch FOR SHARE;
 PERFORM 1 FROM public.business_day_state WHERE branch_id=scoped_branch FOR SHARE;
 SELECT * INTO p FROM public.purchases WHERE id=p_purchase FOR UPDATE;
 IF NOT FOUND OR p.branch_id IS DISTINCT FROM scoped_branch OR NOT public.user_may_access_branch(scoped_branch)
 OR NOT public.can_permission('purchases.manage') OR NOT EXISTS(SELECT 1 FROM public.users u WHERE u.id=actor AND u.is_active)
 OR NOT EXISTS(SELECT 1 FROM public.branches b JOIN public.organizations o ON o.id=b.organization_id
  WHERE b.id=scoped_branch AND b.organization_id=org AND b.is_active AND o.is_active)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_CHANGED'); END IF;
 -- A competing same request may have committed while we waited.
 prior:=private.fiscal_existing_admitted_standalone_return(p_operation,p_purchase,actual_payload,p_expected_source_fingerprint);
 IF prior IS NOT NULL THEN RETURN prior; END IF;
 PERFORM 1 FROM public.purchase_items i WHERE i.purchase_id=p_purchase ORDER BY i.id FOR UPDATE OF i;
 PERFORM 1 FROM public.journal_entries j WHERE j.branch_id=scoped_branch AND j.reference_type='purchase' AND j.reference_id=p_purchase
  ORDER BY j.id FOR SHARE OF j;
 PERFORM 1 FROM public.journal_entry_lines l JOIN public.journal_entries j ON j.id=l.journal_entry_id
  WHERE j.branch_id=scoped_branch AND j.reference_type='purchase' AND j.reference_id=p_purchase ORDER BY l.id FOR SHARE OF l;
 observed:=private.fiscal_standalone_return_preview(p_operation,p_purchase,normalized,p_reason,p_expected_source_fingerprint);
 IF observed->>'success' IS DISTINCT FROM 'true' THEN RETURN observed; END IF;
 IF observed->>'eligible' IS DISTINCT FROM 'true' OR observed->>'execution_stage_enabled' IS DISTINCT FROM 'true'
 OR observed->>'payload_fingerprint' IS DISTINCT FROM actual_payload
 OR observed->>'source_fingerprint' IS DISTINCT FROM p_expected_source_fingerprint
 OR observed->>'organization_id' IS DISTINCT FROM org::text
 OR observed->>'branch_id' IS DISTINCT FROM scoped_branch::text
 OR observed->>'purchase_id' IS DISTINCT FROM p_purchase::text
 OR observed->>'operation_id' IS DISTINCT FROM p_operation::text
 OR observed->'revision' IS DISTINCT FROM locked->scoped_branch::text
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RETURN_PREVIEW_STALE'); END IF;
 revision:=(observed->>'revision')::bigint;work_date:=(observed->>'work_date')::date;
 IF work_date IS NULL OR private.fiscal_stage_current_fixed_date(org,scoped_branch) IS DISTINCT FROM work_date
 OR work_date IS DISTINCT FROM CURRENT_DATE
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RETURN_DATE_UNVERIFIED'); END IF;
 PERFORM private.fiscal_assert_open_date(org,scoped_branch,work_date);
 outcome:=private.fiscal_execute_standalone_return(p_operation,p_purchase,normalized,p_reason);
 IF outcome->>'success' IS DISTINCT FROM 'true' THEN RETURN outcome; END IF;
 IF outcome->>'replay' IS DISTINCT FROM 'false'
 THEN RAISE EXCEPTION 'FISCAL_RETURN_ADMISSION_UNVERIFIED'; END IF;
 after_status:=private.fiscal_standalone_return_receipt_status(p_operation,p_purchase,actual_payload);
 IF after_status->>'success' IS DISTINCT FROM 'true'
 OR after_status->>'journal_id' IS DISTINCT FROM outcome->>'journal_id'
 OR after_status->'ledger_ids' IS DISTINCT FROM outcome->'ledger_ids'
 OR (after_status->>'work_date')::date IS DISTINCT FROM work_date
 OR (after_status->>'committed_revision')::bigint IS DISTINCT FROM revision+1
 THEN RAISE EXCEPTION 'FISCAL_RETURN_ADMISSION_RECEIPT_MISMATCH'; END IF;
 INSERT INTO private.fiscal_standalone_return_admission(operation_id,source_fingerprint,payload_fingerprint,admitted_revision,work_date)
 VALUES(p_operation,p_expected_source_fingerprint,actual_payload,revision,work_date);
 RETURN outcome||jsonb_build_object('admitted',true,'ready',false,'source_fingerprint',p_expected_source_fingerprint,'payload_fingerprint',actual_payload);
END;
$$;
REVOKE ALL ON FUNCTION private.fiscal_existing_admitted_standalone_return(uuid,uuid,text,text),
 private.fiscal_admit_standalone_return(uuid,uuid,jsonb,text,text,text)
 FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
