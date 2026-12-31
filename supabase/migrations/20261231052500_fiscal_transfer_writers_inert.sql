-- Disabled actual branch-to-branch treasury transfer fiscal binding. No grant,
-- numbering change, runtime activation, migration application or live operation.
BEGIN;
CREATE FUNCTION private.fiscal_transfer_stage_ready(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$;
CREATE TABLE private.fiscal_transfer_source(
 transfer_id uuid PRIMARY KEY REFERENCES public.treasury_transactions(id),
 organization_id uuid NOT NULL REFERENCES public.organizations(id),
 from_account_id uuid NOT NULL REFERENCES public.treasury_accounts(id),
 to_account_id uuid NOT NULL REFERENCES public.treasury_accounts(id),
 from_branch_id uuid NOT NULL REFERENCES public.branches(id),
 to_branch_id uuid NOT NULL REFERENCES public.branches(id),
 branch_dates jsonb NOT NULL CHECK(jsonb_typeof(branch_dates)='object')
);
ALTER TABLE private.fiscal_transfer_source ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_transfer_source FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_transfer_source_immutable BEFORE UPDATE OR DELETE ON private.fiscal_transfer_source
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

CREATE FUNCTION private.fiscal_transfer_stage_enter(p_from uuid,p_to uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE f public.treasury_accounts%ROWTYPE; t public.treasury_accounts%ROWTYPE;
 v_org uuid; v_branches uuid[]; v_branch uuid; v_day date; v_dates jsonb:='{}'::jsonb;
BEGIN
 SELECT * INTO f FROM public.treasury_accounts WHERE id=p_from;
 SELECT * INTO t FROM public.treasury_accounts WHERE id=p_to;
 v_org:=f.organization_id;
 IF NOT private.fiscal_transfer_stage_ready(v_org) OR NOT private.fiscal_stage_ready(v_org) THEN RETURN NULL; END IF;
 IF NOT private.fiscal_treasury_stage_ready(v_org) THEN RAISE EXCEPTION 'FISCAL_TREASURY_STAGE_REQUIRED'; END IF;
 -- Preliminary scope reads only; canonical authorization is still mandatory
 -- after actual account locks. Organization/main funding is not supported here.
 IF f.id IS NULL OR t.id IS NULL OR NOT f.is_active OR NOT t.is_active OR v_org IS NULL
 OR f.organization_id IS DISTINCT FROM t.organization_id OR f.scope IS DISTINCT FROM 'branch'
 OR t.scope IS DISTINCT FROM 'branch' OR f.branch_id IS NULL OR t.branch_id IS NULL
 OR NOT public.user_may_access_branch(f.branch_id) OR NOT public.user_may_access_branch(t.branch_id) THEN
  RAISE EXCEPTION 'FISCAL_TRANSFER_SCOPE_UNSUPPORTED';
 END IF;
 SELECT array_agg(DISTINCT x ORDER BY x) INTO v_branches FROM unnest(ARRAY[f.branch_id,t.branch_id]) x;
 IF private.fiscal_scope_revisions(v_org,v_branches) IS NULL THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 FOREACH v_branch IN ARRAY v_branches LOOP
  PERFORM 1 FROM public.branch_settings WHERE branch_id=v_branch FOR SHARE;
  PERFORM 1 FROM public.business_day_state WHERE branch_id=v_branch FOR SHARE;
  v_day:=private.fiscal_stage_current_fixed_date(v_org,v_branch);
  IF v_day IS NULL THEN RAISE EXCEPTION 'FISCAL_EFFECTIVE_DATE_UNKNOWN'; END IF;
  PERFORM private.fiscal_assert_open_date(v_org,v_branch,v_day);
  v_dates:=v_dates||jsonb_build_object(v_branch::text,v_day);
 END LOOP;
 RETURN jsonb_build_object('organization_id',v_org,'from_account_id',f.id,'to_account_id',t.id,
 'from_branch_id',f.branch_id,'to_branch_id',t.branch_id,'branch_dates',v_dates);
END; $$;

CREATE FUNCTION private.fiscal_transfer_stage_recheck(p_packet jsonb,p_from uuid,p_to uuid)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE f public.treasury_accounts%ROWTYPE; t public.treasury_accounts%ROWTYPE;
 v_org uuid; v_pair record;
BEGIN
 IF p_packet IS NULL THEN RETURN; END IF;
 SELECT * INTO f FROM public.treasury_accounts WHERE id=p_from;
 SELECT * INTO t FROM public.treasury_accounts WHERE id=p_to;
 v_org:=(p_packet->>'organization_id')::uuid;
 IF f.id IS DISTINCT FROM (p_packet->>'from_account_id')::uuid OR t.id IS DISTINCT FROM (p_packet->>'to_account_id')::uuid
 OR f.branch_id IS DISTINCT FROM (p_packet->>'from_branch_id')::uuid OR t.branch_id IS DISTINCT FROM (p_packet->>'to_branch_id')::uuid
 OR f.organization_id IS DISTINCT FROM v_org OR t.organization_id IS DISTINCT FROM v_org
 OR f.scope IS DISTINCT FROM 'branch' OR t.scope IS DISTINCT FROM 'branch'
 OR NOT f.is_active OR NOT t.is_active OR NOT public.user_may_access_branch(f.branch_id)
 OR NOT public.user_may_access_branch(t.branch_id) THEN RAISE EXCEPTION 'FISCAL_TRANSFER_SCOPE_CHANGED'; END IF;
 FOR v_pair IN SELECT key::uuid branch,value::date AS effective_date FROM jsonb_each_text(p_packet->'branch_dates') ORDER BY key::uuid LOOP
  IF private.fiscal_stage_current_fixed_date(v_org,v_pair.branch) IS DISTINCT FROM v_pair.effective_date THEN
   RAISE EXCEPTION 'FISCAL_EFFECTIVE_DATE_CHANGED';
  END IF;
  PERFORM private.fiscal_assert_open_date(v_org,v_pair.branch,v_pair.effective_date);
 END LOOP;
END; $$;
CREATE FUNCTION private.fiscal_transfer_stage_touch(p_packet jsonb,p_transfer uuid)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_pair record; v_org uuid;
BEGIN
 IF p_packet IS NULL THEN RETURN; END IF;
 v_org:=(p_packet->>'organization_id')::uuid;
 INSERT INTO private.fiscal_transfer_source(transfer_id,organization_id,from_account_id,to_account_id,from_branch_id,to_branch_id,branch_dates)
 VALUES(p_transfer,v_org,(p_packet->>'from_account_id')::uuid,(p_packet->>'to_account_id')::uuid,
 (p_packet->>'from_branch_id')::uuid,(p_packet->>'to_branch_id')::uuid,p_packet->'branch_dates');
 FOR v_pair IN SELECT key::uuid branch,value::date AS effective_date FROM jsonb_each_text(p_packet->'branch_dates') ORDER BY key::uuid LOOP
  PERFORM private.fiscal_assert_open_date(v_org,v_pair.branch,v_pair.effective_date);
  UPDATE private.fiscal_period_registry SET evidence_revision=evidence_revision+1 WHERE branch_id=v_pair.branch AND organization_id=v_org;
  IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 END LOOP;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_transfer_stage_ready(uuid),private.fiscal_transfer_stage_enter(uuid,uuid),
 private.fiscal_transfer_stage_recheck(jsonb,uuid,uuid),private.fiscal_transfer_stage_touch(jsonb,uuid)
 FROM PUBLIC,anon,authenticated,service_role;
DO $patch$
DECLARE d text; dec text:='DECLARE'||chr(10)||'  v_from record;';
 account_lock text:='PERFORM 1'||chr(10)||'  FROM public.treasury_accounts t'||chr(10)||'  WHERE t.id IN (p_from_account_id, p_to_account_id)'||chr(10)||'  ORDER BY t.id'||chr(10)||'  FOR UPDATE;';
 prewrite text:='v_from_code := v_from.account_code;';
 success text:='RETURN jsonb_build_object('||chr(10)||'    ''success'', true,'||chr(10)||'    ''transaction_id'', v_tx_id,';
BEGIN
 SELECT pg_get_functiondef('public.process_treasury_transfer_v2(uuid,uuid,numeric,text)'::regprocedure) INTO d;
 IF cardinality(string_to_array(d,dec))<>2 OR cardinality(string_to_array(d,account_lock))<>2
 OR cardinality(string_to_array(d,prewrite))<>2 OR cardinality(string_to_array(d,success))<>2
 OR position('INSUFFICIENT_TREASURY_BALANCE' IN d)=0 OR position('INSUFFICIENT_TREASURY_BALANCE' IN d)>=position(prewrite IN d) THEN
  RAISE EXCEPTION 'FISCAL_TRANSFER_SOURCE_DRIFT'; END IF;
 d:=replace(d,dec,dec||chr(10)||'  v_fiscal_packet jsonb;');
 d:=replace(d,account_lock,'v_fiscal_packet:=private.fiscal_transfer_stage_enter(p_from_account_id,p_to_account_id);'||chr(10)||'  '||account_lock);
 d:=replace(d,prewrite,'PERFORM private.fiscal_transfer_stage_recheck(v_fiscal_packet,p_from_account_id,p_to_account_id);'||chr(10)||'  '||prewrite);
 d:=replace(d,success,'PERFORM private.fiscal_transfer_stage_touch(v_fiscal_packet,v_tx_id);'||chr(10)||'  '||success);
 EXECUTE d;
END $patch$;
COMMIT;
