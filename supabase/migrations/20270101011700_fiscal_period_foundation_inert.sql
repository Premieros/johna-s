-- Inert foundation only. No registry initialization, activation, grants, writer
-- changes, fiscal calculations or financial data mutation. Integration of all
-- actual writers, owner authorization and evidence reconciliation is mandatory
-- before any public operation or activation can be introduced.
BEGIN;
CREATE TABLE private.fiscal_period_registry (
  branch_id uuid PRIMARY KEY REFERENCES public.branches(id),
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  sealed_through date,
  -- An eventual trusted evidence process must establish the first complete
  -- period boundary. Null deliberately blocks a first staged seal.
  first_period_start date,
  evidence_revision bigint NOT NULL CHECK (evidence_revision >= 0)
);
ALTER TABLE private.fiscal_period_registry ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.fiscal_period_registry FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION private.fiscal_verify_registry_scope() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.branches b
     WHERE b.id=NEW.branch_id AND b.organization_id=NEW.organization_id) THEN
    RAISE EXCEPTION 'FISCAL_BRANCH_SCOPE_UNKNOWN';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER fiscal_verify_registry_scope BEFORE INSERT OR UPDATE ON private.fiscal_period_registry
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_verify_registry_scope();

-- Only an eventual trusted server writer may call this in its own posting
-- transaction, after resolving the authoritative effective business date
-- (not source-document date, browser date or UTC midnight).
-- Nothing currently calls this helper.
CREATE FUNCTION private.fiscal_assert_open_date(p_org uuid,p_branch uuid,p_effective date)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE sealed date;
BEGIN
  IF p_effective IS NULL THEN RAISE EXCEPTION 'FISCAL_EFFECTIVE_DATE_UNKNOWN'; END IF;
  SELECT r.sealed_through INTO sealed FROM private.fiscal_period_registry r
  JOIN public.branches b ON b.id=r.branch_id AND b.organization_id=r.organization_id
  WHERE r.branch_id=p_branch AND r.organization_id=p_org FOR UPDATE OF r;
  IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_BRANCH_SCOPE_UNKNOWN'; END IF;
  IF sealed IS NOT NULL AND p_effective<=sealed THEN RAISE EXCEPTION 'FISCAL_PERIOD_SEALED'; END IF;
END;
$$;

-- A single immutable JSON object maps exact scope branch IDs to evidence
-- revisions. The proposal has no separately insertable membership rows.
-- Actual evidence revisions must be maintained by ALL future posting writers.
CREATE FUNCTION private.fiscal_scope_revisions(p_org uuid,p_branches uuid[])
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE expected integer; found_count integer; result jsonb;
BEGIN
  expected:=cardinality(p_branches);
  IF p_branches IS NULL OR expected=0 OR array_position(p_branches,NULL::uuid) IS NOT NULL
    OR (SELECT count(DISTINCT x) FROM unnest(p_branches) x)<>expected THEN RETURN NULL; END IF;
  PERFORM r.branch_id FROM private.fiscal_period_registry r JOIN public.branches b
    ON b.id=r.branch_id AND b.organization_id=r.organization_id
    WHERE r.organization_id=p_org AND r.branch_id=ANY(p_branches)
    ORDER BY r.branch_id FOR UPDATE OF r;
  SELECT count(*),jsonb_object_agg(r.branch_id::text,r.evidence_revision)
    INTO found_count,result FROM private.fiscal_period_registry r JOIN public.branches b
    ON b.id=r.branch_id AND b.organization_id=r.organization_id
    WHERE r.organization_id=p_org AND r.branch_id=ANY(p_branches);
  IF found_count<>expected THEN RETURN NULL; END IF;
  RETURN result;
END;
$$;
CREATE TABLE private.fiscal_close_proposal (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  proposed_by uuid NOT NULL,
  request_id uuid NOT NULL,
  period_end date NOT NULL,
  branch_revisions jsonb NOT NULL CHECK (jsonb_typeof(branch_revisions)='object' AND branch_revisions<>'{}'::jsonb),
  evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence)='object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id,request_id)
);
ALTER TABLE private.fiscal_close_proposal ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.fiscal_close_proposal FROM PUBLIC, anon, authenticated, service_role;

-- No creation RPC: proposed_by is only a stored evidence identifier, not
-- proof of owner authorization. The future owner transaction must establish
-- identity, authorization and complete evidence before insertion.
CREATE FUNCTION private.fiscal_proposal_insert_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE scope uuid[]; current_revisions jsonb;
BEGIN
  IF jsonb_typeof(NEW.branch_revisions) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'FISCAL_PROPOSAL_SCOPE_UNKNOWN';
  END IF;
  SELECT array_agg(key::uuid ORDER BY key::uuid) INTO scope FROM jsonb_object_keys(NEW.branch_revisions) AS keys(key);
  current_revisions:=private.fiscal_scope_revisions(NEW.organization_id,scope);
  IF current_revisions IS NULL OR current_revisions IS DISTINCT FROM NEW.branch_revisions THEN
    RAISE EXCEPTION 'FISCAL_PROPOSAL_SCOPE_UNKNOWN';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER fiscal_proposal_insert_guard BEFORE INSERT ON private.fiscal_close_proposal
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_proposal_insert_guard();
CREATE FUNCTION private.fiscal_immutable_proposal() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN RAISE EXCEPTION 'FISCAL_PROPOSAL_IMMUTABLE'; END;
$$;
CREATE TRIGGER fiscal_immutable_proposal BEFORE UPDATE OR DELETE ON private.fiscal_close_proposal
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_immutable_proposal();

CREATE FUNCTION private.fiscal_proposal_current(p_org uuid,p_id uuid,p_scope uuid[])
RETURNS boolean LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE stored jsonb; current_revisions jsonb;
BEGIN
  SELECT branch_revisions INTO stored FROM private.fiscal_close_proposal WHERE id=p_id AND organization_id=p_org;
  IF NOT FOUND THEN RETURN false; END IF;
  current_revisions:=private.fiscal_scope_revisions(p_org,p_scope);
  RETURN current_revisions IS NOT NULL AND current_revisions=stored;
END;
$$;

-- Read-only exact proposal receipt lookup; never creates a proposal or an
-- adjustment and never certifies authorization/approval.
CREATE FUNCTION private.fiscal_exact_proposal(p_org uuid,p_request uuid,p_actor uuid,p_end date,p_revisions jsonb,p_evidence jsonb)
RETURNS uuid LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT id FROM private.fiscal_close_proposal WHERE organization_id=p_org AND request_id=p_request
   AND proposed_by=p_actor AND period_end=p_end AND branch_revisions=p_revisions AND evidence=p_evidence
$$;
REVOKE ALL ON FUNCTION private.fiscal_verify_registry_scope(), private.fiscal_assert_open_date(uuid,uuid,date),
 private.fiscal_scope_revisions(uuid,uuid[]), private.fiscal_proposal_insert_guard(),
 private.fiscal_immutable_proposal(), private.fiscal_proposal_current(uuid,uuid,uuid[]),
 private.fiscal_exact_proposal(uuid,uuid,uuid,date,jsonb,jsonb)
 FROM PUBLIC, anon, authenticated, service_role;
COMMIT;
