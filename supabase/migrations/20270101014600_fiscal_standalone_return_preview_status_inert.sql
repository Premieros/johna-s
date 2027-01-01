-- Inactive private standalone return preview/status. No public route,
-- grants or write/activation. Consistent with bounded 055700 executor.
BEGIN;
CREATE FUNCTION private.fiscal_standalone_return_fingerprint(p_org uuid,p_branch uuid,p_actor uuid,p_purchase uuid,p_operation uuid,p_request jsonb)
RETURNS text LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog AS $$
 SELECT encode(sha256(convert_to(jsonb_build_object('organization_id',p_org,'branch_id',p_branch,
  'actor_id',p_actor,'purchase_id',p_purchase,'operation_id',p_operation,'request',p_request)::text,'UTF8')),'hex')
$$;

-- Authoritative current source quantities; never certifies inventory
-- availability or a prior historical close. Stable read snapshot only.
CREATE FUNCTION private.fiscal_standalone_return_eligible(p_purchase uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE actor uuid:=auth.uid(); p public.purchases%ROWTYPE; org uuid; work_date date;
 revision bigint; original_journal uuid; original_hash text; lines jsonb; fingerprint text; count_j integer;
BEGIN
 IF actor IS NULL OR NOT EXISTS(SELECT 1 FROM public.users u WHERE u.id=actor AND u.is_active)
  OR NOT public.can_permission('purchases.manage')
 THEN RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_RETURN_SOURCE_UNVERIFIED'); END IF;
 SELECT * INTO p FROM public.purchases WHERE id=p_purchase;
 IF NOT FOUND OR NOT public.user_may_access_branch(p.branch_id)
 THEN RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_RETURN_SOURCE_UNVERIFIED'); END IF;
 SELECT b.organization_id INTO org FROM public.branches b JOIN public.organizations o ON o.id=b.organization_id
 WHERE b.id=p.branch_id AND b.is_active AND o.is_active;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_RETURN_SOURCE_UNVERIFIED'); END IF;
 SELECT r.evidence_revision INTO revision FROM private.fiscal_period_registry r
 WHERE r.organization_id=org AND r.branch_id=p.branch_id;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_RETURN_PREVIEW_REVISION_UNVERIFIED'); END IF;
 work_date:=private.fiscal_stage_current_fixed_date(org,p.branch_id);
 IF work_date IS NULL OR work_date IS DISTINCT FROM CURRENT_DATE
 THEN RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_RETURN_DATE_UNVERIFIED'); END IF;
 -- This read must not turn a frozen/unknown prospective date into a usable
 -- preview. No row lock or readiness claim is needed for this observation.
 IF EXISTS(SELECT 1 FROM private.fiscal_period_registry r WHERE r.organization_id=org AND r.branch_id=p.branch_id
   AND r.sealed_through IS NOT NULL AND work_date<=r.sealed_through)
 OR EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt r WHERE r.organization_id=org
   AND (NOT r.final_boundaries ? p.branch_id::text OR work_date<=r.through_date))
 THEN RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_RETURN_DATE_UNVERIFIED'); END IF;
 IF p.status IS DISTINCT FROM 'completed' OR p.payment_method IS DISTINCT FROM 'credit'
  OR p.paid_amount IS DISTINCT FROM 0 OR p.tax_amount IS DISTINCT FROM 0 OR p.discount_amount IS DISTINCT FROM 0
  OR p.total IS NULL OR p.total<=0
  OR NOT EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=p.warehouse_id AND w.branch_id=p.branch_id AND w.is_active)
  OR NOT EXISTS(SELECT 1 FROM public.suppliers s WHERE s.id=p.supplier_id AND s.branch_id=p.branch_id)
  OR EXISTS(SELECT 1 FROM public.purchase_items i WHERE i.purchase_id=p_purchase AND
   (i.product_id IS NOT NULL OR i.raw_material_id IS NULL OR i.quantity IS NULL OR i.quantity<=0
    OR i.returned_quantity IS NULL OR i.returned_quantity<0 OR i.returned_quantity>i.quantity
    OR NULLIF(btrim(i.unit_name),'') IS NULL OR NOT EXISTS(
      SELECT 1 FROM public.raw_materials m WHERE m.id=i.raw_material_id AND m.branch_id=p.branch_id)))
 THEN RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_RETURN_SOURCE_UNSUPPORTED'); END IF;
 SELECT count(*) INTO count_j FROM public.journal_entries j WHERE j.branch_id=p.branch_id
 AND j.reference_type='purchase' AND j.reference_id=p_purchase;
 IF count_j<>1 THEN RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_RETURN_ORIGINAL_JOURNAL_UNVERIFIED'); END IF;
 SELECT j.id,encode(sha256(convert_to(jsonb_build_object('header',to_jsonb(j),'lines',
   (SELECT COALESCE(jsonb_agg(to_jsonb(l) ORDER BY l.id),'[]'::jsonb) FROM public.journal_entry_lines l WHERE l.journal_entry_id=j.id))::text,'UTF8')),'hex')
 INTO original_journal,original_hash FROM public.journal_entries j WHERE j.branch_id=p.branch_id AND j.reference_type='purchase' AND j.reference_id=p_purchase;
 SELECT COALESCE(jsonb_agg(jsonb_build_object('purchase_item_id',i.id,'raw_material_id',i.raw_material_id,
   'unit_name',i.unit_name,'quantity',i.quantity,'returned_quantity',i.returned_quantity,
   'remaining_quantity',i.quantity-i.returned_quantity) ORDER BY i.id),'[]'::jsonb)
 INTO lines FROM public.purchase_items i WHERE i.purchase_id=p_purchase AND i.quantity>i.returned_quantity;
 IF jsonb_array_length(lines)=0 THEN RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_RETURN_NO_ELIGIBLE_LINES'); END IF;
 fingerprint:=encode(sha256(convert_to(jsonb_build_object('organization_id',org,'branch_id',p.branch_id,'actor_id',actor,
  'purchase',to_jsonb(p),'all_lines',(SELECT COALESCE(jsonb_agg(to_jsonb(i) ORDER BY i.id),'[]'::jsonb) FROM public.purchase_items i WHERE i.purchase_id=p_purchase),
  'original_journal_hash',original_hash,'revision',revision,'work_date',work_date)::text,'UTF8')),'hex');
 RETURN jsonb_build_object('success',true,'eligible',true,'ready',false,'observed_only',true,
  'execution_stage_enabled',private.fiscal_stage_ready(org) AND private.fiscal_standalone_return_ready(org),
  'inventory_availability_verified',false,'organization_id',org,'branch_id',p.branch_id,
  'purchase_id',p.id,'invoice_number',p.invoice_number,'work_date',work_date,'revision',revision,
  'source_fingerprint',fingerprint,'lines',lines);
END;
$$;

-- Exact would-be payload fingerprint, bound to actor/scope and request UUID.
-- Prior source fingerprint is optionally rechecked for a read-only stale
-- refusal. Actual executor still needs a future trusted preview admission
-- under its lock; this observation is not authorization to execute.
CREATE FUNCTION private.fiscal_standalone_return_preview(p_operation uuid,p_purchase uuid,p_items jsonb,p_reason text,p_expected_source_fingerprint text)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE src jsonb; actor uuid:=auth.uid(); req jsonb; normalized jsonb; payload_fingerprint text;
BEGIN
 src:=private.fiscal_standalone_return_eligible(p_purchase);
 IF src->>'success' IS DISTINCT FROM 'true' THEN RETURN src; END IF;
 IF p_expected_source_fingerprint IS NOT NULL AND
 (p_expected_source_fingerprint !~ '^[0-9a-f]{64}$' OR p_expected_source_fingerprint IS DISTINCT FROM src->>'source_fingerprint')
 THEN RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_RETURN_PREVIEW_STALE'); END IF;
 IF p_operation IS NULL THEN RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_RETURN_OPERATION_ID_REQUIRED'); END IF;
 IF EXISTS(SELECT 1 FROM private.fiscal_standalone_return_receipt r WHERE r.operation_id=p_operation AND r.actor_id=actor
  AND r.organization_id=(src->>'organization_id')::uuid AND r.branch_id=(src->>'branch_id')::uuid AND r.purchase_id=p_purchase)
 THEN RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_RETURN_OPERATION_STATUS_REQUIRED'); END IF;
 IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' THEN
  RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_EXPLICIT_RETURN_LINES_REQUIRED'); END IF;
 IF jsonb_array_length(p_items)=0 OR jsonb_array_length(p_items)>1000
 THEN RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_EXPLICIT_RETURN_LINES_REQUIRED'); END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_items) a WHERE jsonb_typeof(a) IS DISTINCT FROM 'object'
  OR NOT COALESCE(pg_input_is_valid(a->>'purchase_item_id','uuid'),false)
  OR jsonb_typeof(a->'quantity') IS DISTINCT FROM 'number'
  OR CASE WHEN jsonb_typeof(a->'quantity')='number' THEN (a->>'quantity')::numeric<=0 ELSE true END
  OR (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(CASE WHEN jsonb_typeof(a)='object' THEN a ELSE '{}'::jsonb END) k)
    IS DISTINCT FROM ARRAY['purchase_item_id','quantity']::text[])
 THEN RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_RETURN_LINES_INVALID'); END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_items) a GROUP BY (a->>'purchase_item_id')::uuid HAVING count(*)<>1)
 THEN RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_RETURN_LINES_INVALID'); END IF;
 SELECT jsonb_agg(jsonb_build_object('purchase_item_id',(a->>'purchase_item_id')::uuid,'quantity',(a->>'quantity')::numeric)
 ORDER BY (a->>'purchase_item_id')::uuid) INTO normalized FROM jsonb_array_elements(p_items) a;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(normalized) a WHERE NOT EXISTS(
   SELECT 1 FROM jsonb_array_elements(src->'lines') l WHERE l->>'purchase_item_id'=a->>'purchase_item_id'
      AND (a->>'quantity')::numeric<=(l->>'remaining_quantity')::numeric))
 THEN RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_RETURN_LINES_STALE'); END IF;
 req:=jsonb_build_object('items',normalized,'reason',p_reason);
 payload_fingerprint:=private.fiscal_standalone_return_fingerprint((src->>'organization_id')::uuid,
  (src->>'branch_id')::uuid,actor,p_purchase,p_operation,req);
 RETURN src||jsonb_build_object('operation_id',p_operation,'payload_fingerprint',payload_fingerprint,
  'explicit_items',normalized,'preview_only',true,'ready',false);
END;
$$;

-- Read-only durable receipt lookup across reauthenticated sessions. No
-- distinction between missing, stale, foreign receipt or unauthorized scope.
-- Unknown status never authorizes a new operation or automatic retry.
CREATE FUNCTION private.fiscal_standalone_return_receipt_status(p_operation uuid,p_purchase uuid,p_expected_payload_fingerprint text)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE actor uuid:=auth.uid(); old private.fiscal_standalone_return_receipt%ROWTYPE; actual text;
 unknown_result constant jsonb:='{"success":false,"known":false,"ready":false,"error":"FISCAL_RETURN_RECEIPT_UNVERIFIED"}'::jsonb;
BEGIN
 IF p_operation IS NULL OR p_purchase IS NULL OR p_expected_payload_fingerprint IS NULL
 OR p_expected_payload_fingerprint !~ '^[0-9a-f]{64}$'
 OR actor IS NULL OR NOT EXISTS(SELECT 1 FROM public.users u WHERE u.id=actor AND u.is_active)
 OR NOT public.can_permission('purchases.manage') THEN RETURN unknown_result; END IF;
 SELECT r.* INTO old FROM private.fiscal_standalone_return_receipt r
 JOIN public.purchases p ON p.id=r.purchase_id AND p.branch_id=r.branch_id
 JOIN public.branches b ON b.id=r.branch_id AND b.organization_id=r.organization_id AND b.is_active
 JOIN public.organizations o ON o.id=r.organization_id AND o.is_active
 WHERE r.operation_id=p_operation AND r.purchase_id=p_purchase AND r.actor_id=actor;
 IF NOT FOUND OR NOT public.user_may_access_branch(old.branch_id) THEN RETURN unknown_result; END IF;
 actual:=private.fiscal_standalone_return_fingerprint(old.organization_id,old.branch_id,old.actor_id,
 old.purchase_id,old.operation_id,old.request);
 IF actual IS DISTINCT FROM p_expected_payload_fingerprint THEN RETURN unknown_result; END IF;
 RETURN jsonb_build_object('success',true,'known',true,'committed',true,'ready',false,
  'operation_id',old.operation_id,'purchase_id',old.purchase_id,'payload_fingerprint',actual,
  'work_date',old.work_date,'journal_id',old.journal_id,'ledger_ids',old.ledger_ids,
  'committed_revision',old.committed_revision,'result',old.result);
END;
$$;
REVOKE ALL ON FUNCTION private.fiscal_standalone_return_fingerprint(uuid,uuid,uuid,uuid,uuid,jsonb),
 private.fiscal_standalone_return_eligible(uuid),
 private.fiscal_standalone_return_preview(uuid,uuid,jsonb,text,text),
 private.fiscal_standalone_return_receipt_status(uuid,uuid,text)
 FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
