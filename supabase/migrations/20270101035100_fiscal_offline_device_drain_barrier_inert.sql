-- Authenticated device enrollment and immutable drain acknowledgments.
-- Legacy unknown clients and lack of server-enforced offline lease/freeze
-- remain blockers; this does not activate a period seal.
BEGIN;
CREATE TABLE private.fiscal_offline_device_registry(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,branch_id uuid NOT NULL REFERENCES public.branches(id),actor_id uuid NOT NULL,
 device_digest text NOT NULL CHECK(device_digest ~ '^[0-9a-f]{64}$'),registered_at timestamptz NOT NULL DEFAULT statement_timestamp(),app_version text NOT NULL,
 UNIQUE(organization_id,branch_id,actor_id,device_digest));
CREATE TABLE private.fiscal_offline_drain_barrier(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,owner_id uuid NOT NULL,scope_id uuid NOT NULL REFERENCES private.fiscal_owner_holdings_evidence_scope(id),scope_digest text NOT NULL,
 period_start date NOT NULL,through_date date NOT NULL,branch_scope uuid[] NOT NULL,request_id uuid NOT NULL,registry_manifest jsonb NOT NULL,registry_digest text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT statement_timestamp(),UNIQUE(scope_id,request_id));
CREATE TABLE private.fiscal_offline_drain_ack(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),barrier_id uuid NOT NULL REFERENCES private.fiscal_offline_drain_barrier(id),device_id uuid NOT NULL REFERENCES private.fiscal_offline_device_registry(id),actor_id uuid NOT NULL,request_id uuid NOT NULL,
 evidence_digest text NOT NULL,unresolved_count integer NOT NULL CHECK(unresolved_count>=0),receipt_candidate_count integer NOT NULL CHECK(receipt_candidate_count>=0),verified_receipt_count integer NOT NULL CHECK(verified_receipt_count BETWEEN 0 AND receipt_candidate_count),local_candidate_clear boolean NOT NULL,
 ack_seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,observed_at timestamptz NOT NULL DEFAULT statement_timestamp(),UNIQUE(barrier_id,device_id,request_id));
ALTER TABLE private.fiscal_offline_device_registry ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.fiscal_offline_drain_barrier ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.fiscal_offline_drain_ack ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_offline_device_registry,private.fiscal_offline_drain_barrier,private.fiscal_offline_drain_ack FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON SEQUENCE private.fiscal_offline_drain_ack_ack_seq_seq FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION private.fiscal_offline_evidence_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$ BEGIN RAISE EXCEPTION 'FISCAL_OFFLINE_EVIDENCE_IMMUTABLE';END $$;
REVOKE ALL ON FUNCTION private.fiscal_offline_evidence_immutable() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_offline_registry_immutable BEFORE UPDATE OR DELETE ON private.fiscal_offline_device_registry FOR EACH ROW EXECUTE FUNCTION private.fiscal_offline_evidence_immutable();
CREATE TRIGGER fiscal_offline_barrier_immutable BEFORE UPDATE OR DELETE ON private.fiscal_offline_drain_barrier FOR EACH ROW EXECUTE FUNCTION private.fiscal_offline_evidence_immutable();
CREATE TRIGGER fiscal_offline_ack_immutable BEFORE UPDATE OR DELETE ON private.fiscal_offline_drain_ack FOR EACH ROW EXECUTE FUNCTION private.fiscal_offline_evidence_immutable();
CREATE FUNCTION private.fiscal_offline_registry_manifest(p_org uuid,p_scope uuid[])
RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT coalesce(jsonb_agg(jsonb_build_array(d.id,d.branch_id,d.actor_id,d.device_digest) ORDER BY d.branch_id,d.id),'[]'::jsonb) FROM private.fiscal_offline_device_registry d WHERE d.organization_id=p_org AND d.branch_id=ANY(p_scope)
$$;
REVOKE ALL ON FUNCTION private.fiscal_offline_registry_manifest(uuid,uuid[]) FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION public.register_fiscal_offline_device(p_branch_id uuid,p_device_key text,p_app_version text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE uid uuid:=auth.uid();org uuid;device private.fiscal_offline_device_registry%ROWTYPE;digest text;
BEGIN
 IF uid IS NULL OR p_branch_id IS NULL OR NOT COALESCE(public.user_may_access_branch(p_branch_id),false) OR public.can_permission('pos.payment.take') IS NOT TRUE THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OFFLINE_DEVICE_SCOPE_REQUIRED');END IF;
 IF p_device_key IS NULL OR p_device_key !~ '^[A-Za-z0-9:_-]{16,128}$' OR p_app_version IS NULL OR p_app_version !~ '^[A-Za-z0-9._+-]{1,80}$' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OFFLINE_DEVICE_INPUT_INVALID');END IF;
 SELECT organization_id INTO org FROM public.branches WHERE id=p_branch_id AND is_active;
 IF org IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OFFLINE_DEVICE_SCOPE_REQUIRED');END IF;
 digest:=encode(sha256(convert_to(p_device_key,'UTF8')),'hex');
 PERFORM pg_advisory_xact_lock(hashtextextended(org::text||':fiscal-offline-roster',0));
 SELECT * INTO device FROM private.fiscal_offline_device_registry WHERE organization_id=org AND branch_id=p_branch_id AND actor_id=uid AND device_digest=digest;
 IF NOT FOUND THEN INSERT INTO private.fiscal_offline_device_registry(organization_id,branch_id,actor_id,device_digest,app_version) VALUES(org,p_branch_id,uid,digest,p_app_version) RETURNING * INTO device;END IF;
 RETURN jsonb_build_object('success',true,'device_reference',device.id,'branch_id',device.branch_id,'registered_only',true,'offline_lease_enforced',false,'ready',false);
END $$;
REVOKE ALL ON FUNCTION public.register_fiscal_offline_device(uuid,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.register_fiscal_offline_device(uuid,text,text) TO authenticated;
CREATE FUNCTION public.prepare_fiscal_owner_offline_barrier(p_branch_id uuid,p_scope_id uuid,p_scope_digest text,p_request_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE h private.fiscal_owner_holdings_evidence_scope%ROWTYPE;b private.fiscal_offline_drain_barrier%ROWTYPE;manifest jsonb;digest text;
BEGIN
 h:=private.fiscal_owner_holdings_scope_for_owner(p_branch_id,p_scope_id,p_scope_digest);
 IF h.id IS NULL OR p_request_id IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OFFLINE_OWNER_SCOPE_REQUIRED');END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(h.organization_id::text||':fiscal-offline-roster',0));
 manifest:=private.fiscal_offline_registry_manifest(h.organization_id,h.branch_scope);digest:=md5(manifest::text);
 SELECT * INTO b FROM private.fiscal_offline_drain_barrier WHERE scope_id=h.id AND request_id=p_request_id;
 IF FOUND THEN IF b.owner_id IS DISTINCT FROM auth.uid() OR b.scope_digest IS DISTINCT FROM h.scope_digest OR b.registry_digest IS DISTINCT FROM digest THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OFFLINE_ROSTER_CHANGED');END IF;
 ELSE INSERT INTO private.fiscal_offline_drain_barrier(organization_id,owner_id,scope_id,scope_digest,period_start,through_date,branch_scope,request_id,registry_manifest,registry_digest) VALUES(h.organization_id,auth.uid(),h.id,h.scope_digest,h.period_start,h.through_date,h.branch_scope,p_request_id,manifest,digest) RETURNING * INTO b;END IF;
 RETURN jsonb_build_object('success',true,'barrier_reference',b.id,'registry_digest',b.registry_digest,'registered_device_count',jsonb_array_length(b.registry_manifest),'legacy_unknown_clients',true,'offline_lease_enforced',false,'ready',false);
END $$;
REVOKE ALL ON FUNCTION public.prepare_fiscal_owner_offline_barrier(uuid,uuid,text,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.prepare_fiscal_owner_offline_barrier(uuid,uuid,text,uuid) TO authenticated;
CREATE FUNCTION public.ack_fiscal_offline_drain(p_branch_id uuid,p_device_reference uuid,p_device_key text,p_barrier_reference uuid,p_request_id uuid,p_counts integer[],p_receipt_candidates text[])
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE uid uuid:=auth.uid();org uuid;d private.fiscal_offline_device_registry%ROWTYPE;b private.fiscal_offline_drain_barrier%ROWTYPE;a private.fiscal_offline_drain_ack%ROWTYPE;unresolved int;verified int;candidate_count int;digest text;keys text[];
BEGIN
 IF uid IS NULL OR p_branch_id IS NULL OR NOT COALESCE(public.user_may_access_branch(p_branch_id),false) OR public.can_permission('pos.payment.take') IS NOT TRUE THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OFFLINE_DEVICE_SCOPE_REQUIRED');END IF;
 IF p_device_key IS NULL OR p_device_key !~ '^[A-Za-z0-9:_-]{16,128}$' OR p_request_id IS NULL OR cardinality(p_counts) IS DISTINCT FROM 5 OR array_ndims(p_counts) IS DISTINCT FROM 1 OR EXISTS(SELECT 1 FROM unnest(p_counts)x WHERE x IS NULL OR x<0 OR x>100000) OR p_receipt_candidates IS NULL OR cardinality(p_receipt_candidates)>500 OR EXISTS(SELECT 1 FROM unnest(p_receipt_candidates)x WHERE x IS NULL OR x !~ '^[A-Za-z0-9:_-]{16,128}$') THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OFFLINE_LOCAL_EVIDENCE_INVALID');END IF;
 SELECT organization_id INTO org FROM public.branches WHERE id=p_branch_id AND is_active;
 IF org IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OFFLINE_DEVICE_SCOPE_REQUIRED');END IF;
 SELECT * INTO d FROM private.fiscal_offline_device_registry WHERE id=p_device_reference AND organization_id=org AND branch_id=p_branch_id AND actor_id=uid AND device_digest=encode(sha256(convert_to(p_device_key,'UTF8')),'hex');
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OFFLINE_DEVICE_SCOPE_REQUIRED');END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(org::text||':fiscal-offline-roster',0));
 SELECT * INTO b FROM private.fiscal_offline_drain_barrier WHERE id=p_barrier_reference AND organization_id=org AND p_branch_id=ANY(branch_scope);
 IF NOT FOUND OR b.registry_manifest IS DISTINCT FROM private.fiscal_offline_registry_manifest(org,b.branch_scope) OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(b.registry_manifest)x WHERE x->>0=d.id::text) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OFFLINE_BARRIER_UNKNOWN_OR_STALE');END IF;
 SELECT coalesce(array_agg(DISTINCT x ORDER BY x),ARRAY[]::text[]) INTO keys FROM unnest(p_receipt_candidates)x;
 candidate_count:=cardinality(keys);IF candidate_count<>cardinality(p_receipt_candidates) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OFFLINE_LOCAL_EVIDENCE_INVALID');END IF;
 SELECT sum(x)::int INTO unresolved FROM unnest(p_counts)x;
 SELECT count(*)::int INTO verified FROM unnest(keys)k JOIN private.pos_sale_idempotency i ON i.operation_key=k AND i.branch_id=p_branch_id AND i.created_by=uid AND i.operation_kind='normal' JOIN public.sales s ON s.id=i.sale_id AND s.branch_id=p_branch_id WHERE i.response->>'success'='true' AND i.response->>'sale_id'=i.sale_id::text;
 digest:=md5(jsonb_build_array(b.id,b.registry_digest,d.id,uid,p_counts,keys,verified)::text);
 SELECT * INTO a FROM private.fiscal_offline_drain_ack WHERE barrier_id=b.id AND device_id=d.id AND request_id=p_request_id;
 IF FOUND THEN IF a.evidence_digest IS DISTINCT FROM digest OR a.actor_id IS DISTINCT FROM uid THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OFFLINE_ACK_CONFLICT');END IF;
 ELSE INSERT INTO private.fiscal_offline_drain_ack(barrier_id,device_id,actor_id,request_id,evidence_digest,unresolved_count,receipt_candidate_count,verified_receipt_count,local_candidate_clear) VALUES(b.id,d.id,uid,p_request_id,digest,unresolved,candidate_count,verified,unresolved=0 AND verified=candidate_count) RETURNING * INTO a;END IF;
 RETURN jsonb_build_object('success',true,'ack_reference',a.id,'unresolved_count',a.unresolved_count,'verified_receipt_count',a.verified_receipt_count,'receipt_candidate_count',a.receipt_candidate_count,'local_candidate_clear',a.local_candidate_clear,'local_queues_frozen',false,'whole_branch_verified',false,'ready',false);
END $$;
REVOKE ALL ON FUNCTION public.ack_fiscal_offline_drain(uuid,uuid,text,uuid,uuid,integer[],text[]) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.ack_fiscal_offline_drain(uuid,uuid,text,uuid,uuid,integer[],text[]) TO authenticated;
CREATE FUNCTION public.get_fiscal_owner_offline_barrier_status(p_branch_id uuid,p_scope_id uuid,p_scope_digest text,p_barrier_reference uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE h private.fiscal_owner_holdings_evidence_scope%ROWTYPE;b private.fiscal_offline_drain_barrier%ROWTYPE;current_manifest jsonb;acks int;clear_count int;unresolved int;unverified int;
BEGIN
 h:=private.fiscal_owner_holdings_scope_for_owner(p_branch_id,p_scope_id,p_scope_digest);
 IF h.id IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OFFLINE_OWNER_SCOPE_REQUIRED');END IF;
 SELECT * INTO b FROM private.fiscal_offline_drain_barrier WHERE id=p_barrier_reference AND scope_id=h.id AND scope_digest=h.scope_digest AND owner_id=auth.uid() AND organization_id=h.organization_id AND branch_scope=h.branch_scope;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OFFLINE_OWNER_SCOPE_REQUIRED');END IF;
 current_manifest:=private.fiscal_offline_registry_manifest(h.organization_id,h.branch_scope);
 SELECT count(*)::int,count(*) FILTER(WHERE x.local_candidate_clear)::int,coalesce(sum(x.unresolved_count),0)::int,coalesce(sum(x.receipt_candidate_count-x.verified_receipt_count),0)::int INTO acks,clear_count,unresolved,unverified FROM(SELECT DISTINCT ON(a.device_id) a.* FROM private.fiscal_offline_drain_ack a WHERE a.barrier_id=b.id AND EXISTS(SELECT 1 FROM jsonb_array_elements(b.registry_manifest)m WHERE m->>0=a.device_id::text) ORDER BY a.device_id,a.ack_seq DESC)x;
 RETURN jsonb_build_object('success',true,'barrier_reference',b.id,'registry_digest',b.registry_digest,'registered_device_count',jsonb_array_length(b.registry_manifest),'current_registered_device_count',jsonb_array_length(current_manifest),'roster_changed',current_manifest IS DISTINCT FROM b.registry_manifest,'acknowledged_device_count',acks,'local_clear_candidate_count',clear_count,'pending_device_count',jsonb_array_length(b.registry_manifest)-acks,'observed_unresolved_count',unresolved,'unverified_receipt_count',unverified,'legacy_unknown_clients',true,'offline_lease_enforced',false,'local_queues_frozen',false,'whole_branch_verified',false,'ready',false);
END $$;
REVOKE ALL ON FUNCTION public.get_fiscal_owner_offline_barrier_status(uuid,uuid,text,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_fiscal_owner_offline_barrier_status(uuid,uuid,text,uuid) TO authenticated;
CREATE FUNCTION public.get_fiscal_offline_device_barriers(p_branch_id uuid,p_device_reference uuid,p_device_key text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE uid uuid:=auth.uid();org uuid;d private.fiscal_offline_device_registry%ROWTYPE;rows jsonb;
BEGIN
 IF uid IS NULL OR p_branch_id IS NULL OR NOT COALESCE(public.user_may_access_branch(p_branch_id),false) OR public.can_permission('pos.payment.take') IS NOT TRUE OR p_device_key IS NULL OR p_device_key !~ '^[A-Za-z0-9:_-]{16,128}$' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OFFLINE_DEVICE_SCOPE_REQUIRED');END IF;
 SELECT organization_id INTO org FROM public.branches WHERE id=p_branch_id AND is_active;
 SELECT * INTO d FROM private.fiscal_offline_device_registry WHERE id=p_device_reference AND organization_id=org AND branch_id=p_branch_id AND actor_id=uid AND device_digest=encode(sha256(convert_to(p_device_key,'UTF8')),'hex');
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OFFLINE_DEVICE_SCOPE_REQUIRED');END IF;
 SELECT coalesce(jsonb_agg(jsonb_build_object('barrier_reference',x.id,'period_start',x.period_start,'through_date',x.through_date,'roster_changed',x.registry_manifest IS DISTINCT FROM private.fiscal_offline_registry_manifest(org,x.branch_scope)) ORDER BY x.created_at DESC,x.id DESC),'[]'::jsonb) INTO rows FROM(SELECT b.* FROM private.fiscal_offline_drain_barrier b WHERE b.organization_id=org AND p_branch_id=ANY(b.branch_scope) AND EXISTS(SELECT 1 FROM jsonb_array_elements(b.registry_manifest)m WHERE m->>0=d.id::text) ORDER BY b.created_at DESC,b.id DESC LIMIT 12)x;
 RETURN jsonb_build_object('success',true,'branch_id',p_branch_id,'rows',rows,'local_queues_frozen',false,'ready',false);
END $$;
REVOKE ALL ON FUNCTION public.get_fiscal_offline_device_barriers(uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_fiscal_offline_device_barriers(uuid,uuid,text) TO authenticated;
COMMIT;
