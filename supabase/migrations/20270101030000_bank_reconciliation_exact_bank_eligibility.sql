-- New ordinary bank reconciliation must use an actual active branch bank.
-- Existing historic reconciliation rows and calculations are not rewritten.
-- The existing fiscal receipt refusal remains intact.
BEGIN;
DO $bank$
DECLARE d text;acl jsonb;cfg jsonb;body text;
 scope_anchor constant text:='SELECT t.id, t.account_id, t.is_active INTO v_account';
 bank_anchor constant text:=$m$IF NOT v_account.is_active THEN
      RETURN jsonb_build_object('success', false, 'error', 'TREASURY_ACCOUNT_INACTIVE');
    END IF;$m$;
BEGIN
 SELECT pg_get_functiondef(p.oid),p.prosrc,to_jsonb(p.proacl),to_jsonb(p.proconfig)
 INTO d,body,acl,cfg FROM pg_proc p WHERE p.oid='public.create_bank_reconciliation(uuid,uuid,date,numeric)'::regprocedure AND p.prosecdef AND pg_get_userbyid(p.proowner)='postgres';
 IF NOT FOUND OR cardinality(string_to_array(d,scope_anchor))<>2 OR cardinality(string_to_array(d,bank_anchor))<>2
 OR position('can_permission(''accounting.reconciliation.manage'')' IN body)=0 OR position('fiscal_refuse_unbound_backoffice_branch' IN body)=0
 THEN RAISE EXCEPTION 'BANK_RECONCILIATION_SOURCE_DRIFT'; END IF;
 d:=replace(d,scope_anchor,$m$IF auth.uid() IS NULL OR NOT public.can_permission('accounting.reconciliation.manage') THEN
      RETURN jsonb_build_object('success',false,'error','NOT_ALLOWED');
    END IF;
    IF p_branch_id IS NULL OR NOT public.user_may_access_branch(p_branch_id) THEN
      RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH');
    END IF;
    SELECT t.id, t.account_id, t.is_active INTO v_account$m$);
 d:=replace(d,bank_anchor,bank_anchor||$m$
    IF NOT EXISTS(
      SELECT 1 FROM public.treasury_accounts t
      JOIN public.branches b ON b.id=t.branch_id AND b.is_active
      JOIN public.chart_of_accounts a ON a.id=t.account_id AND a.branch_id=t.branch_id AND a.account_type='asset' AND a.is_active
      WHERE t.id=p_treasury_account_id AND t.branch_id=p_branch_id AND t.is_active
       AND t.account_type='bank' AND t.kind='bank' AND t.scope='branch'
       AND (t.organization_id IS NULL OR t.organization_id=b.organization_id)
    ) THEN
      RETURN jsonb_build_object('success',false,'error','BANK_ACCOUNT_REQUIRED');
    END IF;$m$);
 EXECUTE d;
 IF NOT EXISTS(SELECT 1 FROM pg_proc p WHERE p.oid='public.create_bank_reconciliation(uuid,uuid,date,numeric)'::regprocedure
 AND to_jsonb(p.proacl) IS NOT DISTINCT FROM acl AND to_jsonb(p.proconfig) IS NOT DISTINCT FROM cfg)
 THEN RAISE EXCEPTION 'BANK_RECONCILIATION_ACL_DRIFT'; END IF;
END $bank$;
COMMIT;
