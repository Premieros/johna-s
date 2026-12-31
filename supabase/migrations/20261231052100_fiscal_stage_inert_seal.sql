-- Staged private fiscal seal transaction. Deliberately inert: no public execution,
-- grants, initialization, actual balance writes or writer activation. The readiness
-- predicate cannot be switched on by configuration; a separate reviewed integration
-- migration must replace it only after the complete writer/evidence gate is proven.
BEGIN;
CREATE FUNCTION private.fiscal_stage_ready(p_org uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog
AS $$ SELECT false $$;

CREATE TABLE private.fiscal_verified_branch_packet(
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  branch_id uuid NOT NULL REFERENCES public.branches(id),
  period_end date NOT NULL,
  evidence_revision bigint NOT NULL CHECK(evidence_revision>=0),
  daily_close_id uuid NOT NULL REFERENCES public.daily_closes(id),
  original_close_digest text NOT NULL,
  packet jsonb NOT NULL CHECK(jsonb_typeof(packet)='object'),
  verified_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(branch_id,period_end,evidence_revision)
);
ALTER TABLE private.fiscal_verified_branch_packet ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_verified_branch_packet FROM PUBLIC,anon,authenticated,service_role;

CREATE TABLE private.fiscal_period_receipt(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  proposal_id uuid NOT NULL UNIQUE REFERENCES private.fiscal_close_proposal(id),
  request_id uuid NOT NULL,
  confirmed_by uuid NOT NULL,
  period_start date NOT NULL,
  period_end date NOT NULL,
  period_kind text NOT NULL CHECK(period_kind IN ('month','year')),
  branch_revisions jsonb NOT NULL CHECK(jsonb_typeof(branch_revisions)='object'),
  confirmed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(organization_id,request_id),
  UNIQUE(organization_id,period_end),
  CHECK(period_start<=period_end)
);
ALTER TABLE private.fiscal_period_receipt ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_period_receipt FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.fiscal_stage_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN RAISE EXCEPTION 'FISCAL_EVIDENCE_IMMUTABLE'; END;
$$;
CREATE TRIGGER fiscal_packet_immutable BEFORE UPDATE OR DELETE ON private.fiscal_verified_branch_packet
  FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE TRIGGER fiscal_receipt_immutable BEFORE UPDATE OR DELETE ON private.fiscal_period_receipt
  FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

CREATE FUNCTION private.fiscal_stage_owner(p_org uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT COALESCE(auth.uid() IS NOT NULL
 AND EXISTS(SELECT 1 FROM public.users u JOIN public.branches b ON b.id=u.branch_id
  JOIN public.organizations o ON o.id=b.organization_id
  JOIN public.organization_members m ON m.organization_id=o.id AND m.user_id=u.id
  WHERE u.id=auth.uid() AND u.role='owner' AND u.is_active AND b.organization_id=p_org
   AND b.is_active AND o.is_active AND m.is_active AND m.membership_role='owner')
 AND public.can_permission('accounts.view')
 AND public.can_permission('reports.financial')
 AND public.can_permission('history.unlimited')
 AND public.can_permission('accounting.reconciliation.manage'),false)
$$;

-- This function is additionally inaccessible to app roles. It can only seal the
-- private metadata registry and append a receipt; it cannot post financial data.
-- Future integration must establish the authoritative branch date/holdings packet,
-- topology and all committed writer gates before the readiness predicate changes.
CREATE FUNCTION private.fiscal_stage_confirm(p_org uuid,p_proposal uuid,p_request uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE
 p private.fiscal_close_proposal%ROWTYPE;
 prior private.fiscal_period_receipt%ROWTYPE;
 scope uuid[]; current_scope uuid[]; revisions jsonb; packets jsonb;
 kind text; start_date date; last_date date; receipt_id uuid;
BEGIN
 IF NOT private.fiscal_stage_owner(p_org) THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED');
 END IF;
 IF NOT private.fiscal_stage_ready(p_org) THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_INTEGRATION_NOT_READY');
 END IF;
 -- Authoritative organization scope; topology writers must share this ordering
 -- before any future activation, including adding or archiving branches.
 PERFORM 1 FROM public.organizations WHERE id=p_org AND is_active FOR UPDATE;
 IF NOT FOUND OR NOT private.fiscal_stage_owner(p_org) THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED');
 END IF;
 SELECT * INTO p FROM private.fiscal_close_proposal WHERE id=p_proposal AND organization_id=p_org;
 IF NOT FOUND OR p.proposed_by IS DISTINCT FROM auth.uid() OR p.request_id IS DISTINCT FROM p_request THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_PROPOSAL_UNKNOWN');
 END IF;
 -- Conservative no-go for any inactive historical branch until its remaining
 -- obligations and complete evidence are explicitly supported by integration.
 IF EXISTS(SELECT 1 FROM public.branches WHERE organization_id=p_org AND is_active IS DISTINCT FROM true) THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_HISTORICAL_SCOPE_REQUIRED');
 END IF;
 SELECT array_agg(id ORDER BY id) INTO scope FROM public.branches WHERE organization_id=p_org;
 IF scope IS NULL OR EXISTS(SELECT 1 FROM unnest(scope) AS b(id) WHERE NOT public.user_may_access_branch(b.id)) THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN');
 END IF;
 revisions:=private.fiscal_scope_revisions(p_org,scope);
 SELECT array_agg(id ORDER BY id) INTO current_scope FROM public.branches WHERE organization_id=p_org;
 IF NOT private.fiscal_stage_owner(p_org) THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED');
 END IF;
 IF EXISTS(SELECT 1 FROM public.branches WHERE organization_id=p_org AND is_active IS DISTINCT FROM true)
 OR EXISTS(SELECT 1 FROM unnest(scope) AS b(id) WHERE NOT public.user_may_access_branch(b.id)) THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN');
 END IF;
 IF revisions IS NULL OR scope IS DISTINCT FROM current_scope THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_STALE_PROPOSAL');
 END IF;
 -- Even an exact idempotent receipt is visible only after current selected
 -- organization authority, full branch grants and exact topology are revalidated.
 SELECT * INTO prior FROM private.fiscal_period_receipt WHERE organization_id=p_org AND request_id=p_request;
 IF FOUND THEN
   IF prior.proposal_id IS DISTINCT FROM p.id OR prior.confirmed_by IS DISTINCT FROM auth.uid() THEN
     RETURN jsonb_build_object('success',false,'error','FISCAL_REQUEST_CONFLICT');
   END IF;
   IF (SELECT array_agg(key::uuid ORDER BY key::uuid) FROM jsonb_object_keys(prior.branch_revisions) AS keys(key))
      IS DISTINCT FROM scope THEN
     RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_CHANGED');
   END IF;
   RETURN jsonb_build_object('success',true,'replay',true,'receipt_id',prior.id);
 END IF;
 IF revisions IS DISTINCT FROM p.branch_revisions THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_STALE_PROPOSAL');
 END IF;
 kind:=p.evidence->>'period_kind';
 IF kind='month' THEN
   start_date:=date_trunc('month',p.period_end)::date;
   last_date:=(start_date+interval '1 month'-interval '1 day')::date;
 ELSIF kind='year' THEN
   start_date:=date_trunc('year',p.period_end)::date;
   last_date:=(start_date+interval '1 year'-interval '1 day')::date;
 ELSE
   RETURN jsonb_build_object('success',false,'error','FISCAL_PERIOD_UNKNOWN');
 END IF;
 IF p.period_end<>last_date OR p.evidence->>'period_start' IS DISTINCT FROM start_date::text
  OR p.period_end>=(now() AT TIME ZONE 'Africa/Cairo')::date THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_PERIOD_UNKNOWN');
 END IF;
 -- Annual consolidation over previously sealed months is a read-only review,
 -- never a second opening/seal of the same historical movements.
 IF kind='year' AND EXISTS(SELECT 1 FROM private.fiscal_period_registry r WHERE r.organization_id=p_org
   AND r.branch_id=ANY(scope) AND r.sealed_through>=start_date) THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_ANNUAL_REVIEW_ONLY');
 END IF;
 IF EXISTS(SELECT 1 FROM private.fiscal_period_registry r WHERE r.organization_id=p_org
   AND r.branch_id=ANY(scope) AND r.sealed_through>=start_date) THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_PERIOD_OVERLAP');
 END IF;
 IF EXISTS(SELECT 1 FROM private.fiscal_period_registry r WHERE r.organization_id=p_org
   AND r.branch_id=ANY(scope) AND r.sealed_through IS NULL
   AND r.first_period_start IS DISTINCT FROM start_date) THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_BOUNDARY_REQUIRED');
 END IF;
 IF EXISTS(SELECT 1 FROM private.fiscal_period_registry r WHERE r.organization_id=p_org
   AND r.branch_id=ANY(scope) AND r.sealed_through IS NOT NULL AND r.sealed_through+1<>start_date) THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_PERIOD_GAP');
 END IF;
 -- Packet must be created by a future trusted, authoritative evidence materializer.
 -- No packet creation API or financial recomputation exists. Verify exact original
 -- closing row, recorded date, branch, revision and all required evidence categories.
 SELECT jsonb_object_agg(e.branch_id::text,e.packet) INTO packets
 FROM private.fiscal_verified_branch_packet e
 JOIN private.fiscal_period_registry r ON r.branch_id=e.branch_id AND r.organization_id=e.organization_id
 JOIN public.daily_closes c ON c.id=e.daily_close_id AND c.branch_id=e.branch_id
 WHERE e.organization_id=p_org AND e.branch_id=ANY(scope) AND e.period_end=p.period_end
 AND e.evidence_revision=r.evidence_revision AND c.business_date=e.period_end
 AND c.status='closed' AND c.closed_at IS NOT NULL AND jsonb_typeof(c.report_snapshot)='object'
 AND e.original_close_digest=md5(to_jsonb(c)::text)
 AND e.packet ?& ARRAY['cash','bank','card','receivables','payables','inventory','transfers','open_work','period_boundary']
 AND NOT EXISTS(SELECT 1 FROM jsonb_each(e.packet) q WHERE jsonb_typeof(q.value) IS DISTINCT FROM 'object');
 IF packets IS NULL OR packets IS DISTINCT FROM p.evidence->'branches'
 OR (SELECT count(*) FROM jsonb_object_keys(packets))<>cardinality(scope) THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_VERIFIED_EVIDENCE_REQUIRED');
 END IF;
 IF NOT private.fiscal_stage_owner(p_org) THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED');
 END IF;
 INSERT INTO private.fiscal_period_receipt(organization_id,proposal_id,request_id,confirmed_by,period_start,period_end,period_kind,branch_revisions)
 VALUES(p_org,p.id,p_request,auth.uid(),start_date,p.period_end,kind,revisions) RETURNING id INTO receipt_id;
 UPDATE private.fiscal_period_registry SET sealed_through=p.period_end,evidence_revision=evidence_revision+1
 WHERE organization_id=p_org AND branch_id=ANY(scope);
 RETURN jsonb_build_object('success',true,'replay',false,'receipt_id',receipt_id);
END;
$$;
REVOKE ALL ON FUNCTION private.fiscal_stage_ready(uuid),private.fiscal_stage_immutable(),
 private.fiscal_stage_owner(uuid),private.fiscal_stage_confirm(uuid,uuid,uuid)
 FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
