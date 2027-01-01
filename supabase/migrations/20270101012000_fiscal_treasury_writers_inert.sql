-- Disabled draft binding for ordinary branch treasury deposit/withdrawal only.
-- No production deployment, grants, initialization, activation or real movement.
BEGIN;
CREATE FUNCTION private.fiscal_treasury_stage_ready(p_org uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$;
CREATE FUNCTION private.fiscal_treasury_stage_enter(p_branch uuid,p_account uuid)
RETURNS date LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid; v_day date;
BEGIN
 SELECT b.organization_id INTO v_org FROM public.branches b WHERE b.id=p_branch AND b.is_active;
 IF NOT private.fiscal_treasury_stage_ready(v_org) OR NOT private.fiscal_stage_ready(v_org) THEN RETURN NULL; END IF;
 IF v_org IS NULL OR auth.uid() IS NULL THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 PERFORM 1 FROM private.fiscal_period_registry r WHERE r.branch_id=p_branch AND r.organization_id=v_org FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 -- After the existing canonical permission guard, acquire scope before account/
 -- state row locks, then recheck exact branch account; main treasury/transfer
 -- flows require independent organization/cross-scope integration.
 PERFORM 1 FROM public.treasury_accounts a JOIN public.branches b ON b.id=a.branch_id
 WHERE a.id=p_account AND a.branch_id=p_branch AND a.organization_id=v_org
 AND b.organization_id=v_org AND b.is_active AND a.is_active AND a.scope='branch' FOR SHARE OF a;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_ACCOUNT_SCOPE_UNSUPPORTED'; END IF;
 PERFORM 1 FROM public.branch_settings WHERE branch_id=p_branch FOR SHARE;
 PERFORM 1 FROM public.business_day_state WHERE branch_id=p_branch FOR SHARE;
 v_day:=private.fiscal_stage_current_fixed_date(v_org,p_branch);
 IF v_day IS NULL THEN RAISE EXCEPTION 'FISCAL_EFFECTIVE_DATE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,p_branch,v_day);
 RETURN v_day;
END; $$;
CREATE FUNCTION private.fiscal_treasury_stage_touch(p_branch uuid,p_day date)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid;
BEGIN
 IF p_day IS NULL THEN RETURN; END IF;
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 PERFORM private.fiscal_assert_open_date(v_org,p_branch,p_day);
 UPDATE private.fiscal_period_registry SET evidence_revision=evidence_revision+1
 WHERE branch_id=p_branch AND organization_id=v_org;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_treasury_stage_ready(uuid),
 private.fiscal_treasury_stage_enter(uuid,uuid),private.fiscal_treasury_stage_touch(uuid,date)
 FROM PUBLIC,anon,authenticated,service_role;
-- Exact source guards; preserve original argument list, owner, ACL, configuration,
-- authorization and monetary logic. Refuse unexpected source instead of replacing it.
DO $patch$
DECLARE sig text; def text; declaration text:='DECLARE'||chr(10)||'  v_guard jsonb;';
 account_read text:='SELECT id, account_id INTO v_account FROM public.treasury_accounts WHERE id = p_account_id;';
 terminal text:='RETURN jsonb_build_object(''success'', true, ''transaction_id'', v_tx_id, ''reference_number'', v_number);';
BEGIN
 FOREACH sig IN ARRAY ARRAY['public.process_treasury_deposit(uuid,uuid,numeric,text)','public.process_treasury_withdrawal(uuid,uuid,numeric,text)'] LOOP
  SELECT pg_get_functiondef(sig::regprocedure) INTO def;
  IF cardinality(string_to_array(def,declaration))<>2 OR cardinality(string_to_array(def,account_read))<>2
   OR cardinality(string_to_array(def,terminal))<>2 OR position('RETURN v_guard;' IN def)=0
   OR position('RETURN v_guard;' IN def)>=position(account_read IN def) THEN
    RAISE EXCEPTION 'FISCAL_TREASURY_SOURCE_DRIFT: %',sig;
  END IF;
  def:=replace(def,declaration,declaration||chr(10)||'  v_fiscal_day date;');
  def:=replace(def,account_read,'v_fiscal_day:=private.fiscal_treasury_stage_enter(p_branch_id,p_account_id);'||chr(10)||
   '    IF v_fiscal_day IS NOT NULL THEN'||chr(10)||
   '      v_guard:=public._treasury_guard(p_branch_id,p_account_id,p_amount);'||chr(10)||
   '      IF NOT (v_guard->>''ok'')::boolean THEN RETURN v_guard; END IF;'||chr(10)||
   '    END IF;'||chr(10)||'    '||account_read);
  def:=replace(def,terminal,'PERFORM private.fiscal_treasury_stage_touch(p_branch_id,v_fiscal_day);'||chr(10)||'    '||terminal);
  EXECUTE def;
 END LOOP;
END $patch$;
COMMIT;
