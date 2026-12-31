-- Private disabled future transport boundary; never grant or expose this migration.
BEGIN;
CREATE FUNCTION private.fiscal_standalone_return_transport_ready(p_org uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$;
CREATE FUNCTION private.fiscal_standalone_return_transport_scope(p_branch uuid,p_purchase uuid)
RETURNS uuid LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE a uuid:=auth.uid(); org uuid;
BEGIN
 IF a IS NULL OR p_branch IS NULL OR p_purchase IS NULL
 OR NOT EXISTS(SELECT 1 FROM public.users WHERE id=a AND is_active)
 OR public.can_permission('purchases.manage') IS DISTINCT FROM true
 OR public.user_may_access_branch(p_branch) IS DISTINCT FROM true THEN RETURN NULL; END IF;
 SELECT b.organization_id INTO org FROM public.purchases p
 JOIN public.branches b ON b.id=p.branch_id AND b.is_active
 JOIN public.organizations o ON o.id=b.organization_id AND o.is_active
 WHERE p.id=p_purchase AND p.branch_id=p_branch;
 RETURN org;
END;
$$;

CREATE FUNCTION private.fiscal_standalone_return_transport_preview(p_branch uuid,p_operation uuid,p_purchase uuid,p_items jsonb,p_reason text,p_source text)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE org uuid; v jsonb;
BEGIN
 org:=private.fiscal_standalone_return_transport_scope(p_branch,p_purchase);
 IF org IS NULL THEN RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_RETURN_SOURCE_UNVERIFIED'); END IF;
 v:=private.fiscal_standalone_return_preview(p_operation,p_purchase,p_items,p_reason,p_source);
 IF v->>'success'='true' AND (v->>'branch_id' IS DISTINCT FROM p_branch::text OR v->>'organization_id' IS DISTINCT FROM org::text)
 THEN RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_RETURN_SOURCE_UNVERIFIED'); END IF;
 RETURN v||jsonb_build_object('ready',false,'transport_enabled',false);
END;
$$;

-- Status is intentionally read-only and independent of execution readiness.
-- It does not recover a different source fingerprint, actor, tenant, or an
-- operation never admitted through the trusted preview route.
CREATE FUNCTION private.fiscal_standalone_return_transport_status(p_branch uuid,p_operation uuid,p_purchase uuid,p_payload text,p_source text)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE org uuid; v jsonb;
 unknown_result constant jsonb:='{"success":false,"known":false,"ready":false,"error":"FISCAL_RETURN_RECEIPT_UNVERIFIED"}'::jsonb;
BEGIN
 org:=private.fiscal_standalone_return_transport_scope(p_branch,p_purchase);
 IF org IS NULL OR p_operation IS NULL OR p_source IS NULL OR p_source !~ '^[0-9a-f]{64}$' THEN RETURN unknown_result; END IF;
 v:=private.fiscal_existing_admitted_standalone_return(p_operation,p_purchase,p_payload,p_source);
 IF v->>'success' IS DISTINCT FROM 'true' THEN RETURN unknown_result; END IF;
 RETURN v||jsonb_build_object('ready',false);
END;
$$;

-- The only future dispatch target. A reviewed public transport would need
-- separate rollout and authorization. No public schema function or grants here.
-- All line semantics, stale detection, canonical writer and receipt checks
-- remain in the single reviewed admission path, not duplicated here.
CREATE FUNCTION private.fiscal_standalone_return_transport_execute(p_branch uuid,p_operation uuid,p_purchase uuid,p_items jsonb,p_reason text,p_payload text,p_source text)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE org uuid; v jsonb;
BEGIN
 org:=private.fiscal_standalone_return_transport_scope(p_branch,p_purchase);
 IF org IS NULL THEN RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_RETURN_SOURCE_UNVERIFIED'); END IF;
 IF private.fiscal_standalone_return_transport_ready(org) IS DISTINCT FROM true
 OR private.fiscal_stage_ready(org) IS DISTINCT FROM true OR private.fiscal_standalone_return_ready(org) IS DISTINCT FROM true
 THEN RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_RETURN_TRANSPORT_DISABLED'); END IF;
 IF p_operation IS NULL OR p_payload IS NULL OR p_payload !~ '^[0-9a-f]{64}$'
 OR p_source IS NULL OR p_source !~ '^[0-9a-f]{64}$'
 THEN RETURN jsonb_build_object('success',false,'ready',false,'error','FISCAL_RETURN_PREVIEW_REQUIRED'); END IF;
 v:=private.fiscal_admit_standalone_return(p_operation,p_purchase,p_items,p_reason,p_payload,p_source);
 -- The admission has acquired canonical locks and revalidated its source.
 -- Require the successful immutable receipt to match the caller's explicit
 -- selection as well; an unexpected scope transition aborts atomically.
 IF v->>'success'='true' AND NOT EXISTS(
   SELECT 1 FROM private.fiscal_standalone_return_receipt r
   JOIN private.fiscal_standalone_return_admission a USING(operation_id)
   WHERE r.operation_id=p_operation AND r.purchase_id=p_purchase
     AND r.organization_id=org AND r.branch_id=p_branch AND r.actor_id=auth.uid()
     AND a.payload_fingerprint=p_payload AND a.source_fingerprint=p_source)
 THEN RAISE EXCEPTION 'FISCAL_RETURN_TRANSPORT_SCOPE_CHANGED'; END IF;
 RETURN v;
END;
$$;
REVOKE ALL ON FUNCTION private.fiscal_standalone_return_transport_ready(uuid),
 private.fiscal_standalone_return_transport_scope(uuid,uuid),
 private.fiscal_standalone_return_transport_preview(uuid,uuid,uuid,jsonb,text,text),
 private.fiscal_standalone_return_transport_status(uuid,uuid,uuid,text,text),
 private.fiscal_standalone_return_transport_execute(uuid,uuid,uuid,jsonb,text,text,text)
 FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
