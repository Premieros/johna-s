-- Disabled future fiscal fence for ordinary branch-funded cash expense and reversal.
-- No production grant, initialization, activation or real movement.
BEGIN;
CREATE FUNCTION private.fiscal_expense_stage_ready(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$;
CREATE TABLE private.fiscal_expense_source(
 expense_id uuid PRIMARY KEY REFERENCES public.expenses(id),
 branch_id uuid NOT NULL REFERENCES public.branches(id),
 effective_date date NOT NULL,
 treasury_account_id uuid NOT NULL REFERENCES public.treasury_accounts(id),
 shift_id uuid NOT NULL REFERENCES public.shifts(id)
);
ALTER TABLE private.fiscal_expense_source ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_expense_source FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_expense_source_immutable BEFORE UPDATE OR DELETE ON private.fiscal_expense_source
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

CREATE FUNCTION private.fiscal_expense_stage_enter(p_branch uuid,p_account uuid,p_date date)
RETURNS date LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid; v_day date;
BEGIN
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 IF NOT private.fiscal_expense_stage_ready(v_org) OR NOT private.fiscal_stage_ready(v_org) THEN RETURN NULL; END IF;
 -- Requires the real branch-funding gate (no main/cross-scope funding in this slice).
 v_day:=private.fiscal_treasury_stage_enter(p_branch,p_account);
 IF v_day IS NULL THEN RAISE EXCEPTION 'FISCAL_TREASURY_STAGE_REQUIRED'; END IF;
 IF p_date IS NULL OR p_date IS DISTINCT FROM v_day THEN RAISE EXCEPTION 'FISCAL_EXPENSE_DATE_UNRESOLVED'; END IF;
 RETURN v_day;
END; $$;
CREATE FUNCTION private.fiscal_expense_stage_reverse_enter(p_expense uuid)
RETURNS date LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_expense public.expenses%ROWTYPE; v_source private.fiscal_expense_source%ROWTYPE;
 v_org uuid; v_day date;
BEGIN
 SELECT * INTO v_expense FROM public.expenses WHERE id=p_expense;
 IF NOT FOUND THEN RETURN NULL; END IF;
 SELECT organization_id INTO v_org FROM public.branches WHERE id=v_expense.branch_id AND is_active;
 IF NOT private.fiscal_expense_stage_ready(v_org) OR NOT private.fiscal_stage_ready(v_org) THEN RETURN NULL; END IF;
 IF NOT public.is_pos_admin() AND NOT public.user_may_access_branch(v_expense.branch_id) THEN
  RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN';
 END IF;
 -- Exact scope before native expense row lock. Old/unknown provenance is not
 -- inferred from expense_date or today's settings. Only source created under this
 -- verified gate may be reversed within its same current effective work date.
 PERFORM 1 FROM private.fiscal_period_registry WHERE branch_id=v_expense.branch_id AND organization_id=v_org FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 SELECT * INTO v_source FROM private.fiscal_expense_source WHERE expense_id=p_expense;
 IF NOT FOUND OR v_source.branch_id IS DISTINCT FROM v_expense.branch_id
  OR v_source.treasury_account_id IS DISTINCT FROM v_expense.treasury_account_id
  OR v_source.shift_id IS DISTINCT FROM v_expense.shift_id
  OR v_source.effective_date IS DISTINCT FROM v_expense.expense_date THEN RAISE EXCEPTION 'FISCAL_EXPENSE_SOURCE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,v_source.branch_id,v_source.effective_date);
 v_day:=private.fiscal_expense_stage_enter(v_source.branch_id,v_source.treasury_account_id,v_source.effective_date);
 IF v_day IS NULL THEN RAISE EXCEPTION 'FISCAL_EXPENSE_SOURCE_UNKNOWN'; END IF;
 RETURN v_day;
END; $$;
CREATE FUNCTION private.fiscal_expense_stage_recheck(p_expense uuid,p_day date)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF p_day IS NULL THEN RETURN; END IF;
 IF NOT EXISTS(SELECT 1 FROM private.fiscal_expense_source s JOIN public.expenses e ON e.id=s.expense_id
  WHERE e.id=p_expense AND s.branch_id=e.branch_id AND s.shift_id=e.shift_id AND s.treasury_account_id=e.treasury_account_id
  AND s.effective_date=e.expense_date AND s.effective_date=p_day) THEN RAISE EXCEPTION 'FISCAL_EXPENSE_SOURCE_CHANGED'; END IF;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_expense_stage_ready(uuid),private.fiscal_expense_stage_enter(uuid,uuid,date),
 private.fiscal_expense_stage_reverse_enter(uuid),private.fiscal_expense_stage_recheck(uuid,date)
 FROM PUBLIC,anon,authenticated,service_role;
DO $patch$
DECLARE d text; r text;
 dec text:='v_affects_shift_cash boolean := false;';
 post_lock text:='SELECT * INTO v_shift FROM public.shifts WHERE id = p_shift_id AND branch_id = p_branch_id FOR UPDATE;';
 post_success text:='RETURN jsonb_build_object('||chr(10)||'    ''success'', true,'||chr(10)||'    ''expense_id'', v_expense_id,';
 rev_lock text:='SELECT * INTO v_expense FROM public.expenses WHERE id = p_expense_id FOR UPDATE;';
 rev_success text:='RETURN jsonb_build_object('||chr(10)||'    ''success'', true,'||chr(10)||'    ''already_reversed'', false,';
 rev_access text:='IF NOT is_pos_admin() AND NOT user_may_access_branch(v_expense.branch_id) THEN RETURN jsonb_build_object(''success'', false, ''error'', ''BRANCH_MISMATCH''); END IF;';
BEGIN
 SELECT pg_get_functiondef('public.post_shift_expense(text,uuid,uuid,text,text,numeric,text,uuid,uuid,date,text)'::regprocedure) INTO d;
 SELECT pg_get_functiondef('public.reverse_shift_expense(uuid,text)'::regprocedure) INTO r;
 IF cardinality(string_to_array(d,dec))<>2 OR cardinality(string_to_array(d,post_lock))<>2 OR cardinality(string_to_array(d,post_success))<>2
 OR cardinality(string_to_array(r,dec))<>2 OR cardinality(string_to_array(r,rev_lock))<>2 OR cardinality(string_to_array(r,rev_access))<>2 OR cardinality(string_to_array(r,rev_success))<>2 THEN
  RAISE EXCEPTION 'FISCAL_EXPENSE_SOURCE_DRIFT';
 END IF;
 d:=replace(d,dec,dec||chr(10)||'  v_fiscal_day date;');
 d:=replace(d,post_lock,'v_fiscal_day:=private.fiscal_expense_stage_enter(p_branch_id,p_treasury_account_id,p_expense_date);'||chr(10)||'  '||post_lock);
 d:=replace(d,post_success,'IF v_fiscal_day IS NOT NULL THEN'||chr(10)||
 '    INSERT INTO private.fiscal_expense_source(expense_id,branch_id,effective_date,treasury_account_id,shift_id) VALUES(v_expense_id,p_branch_id,v_fiscal_day,p_treasury_account_id,p_shift_id);'||chr(10)||
 '    PERFORM private.fiscal_treasury_stage_touch(p_branch_id,v_fiscal_day);'||chr(10)||'  END IF;'||chr(10)||'  '||post_success);
 r:=replace(r,dec,dec||chr(10)||'  v_fiscal_day date;');
 r:=replace(r,rev_lock,'v_fiscal_day:=private.fiscal_expense_stage_reverse_enter(p_expense_id);'||chr(10)||'  '||rev_lock);
 r:=replace(r,rev_access,rev_access||chr(10)||'  PERFORM private.fiscal_expense_stage_recheck(p_expense_id,v_fiscal_day);');
 r:=replace(r,rev_success,'PERFORM private.fiscal_treasury_stage_touch(v_expense.branch_id,v_fiscal_day);'||chr(10)||'  '||rev_success);
 EXECUTE d; EXECUTE r;
END $patch$;
COMMIT;
