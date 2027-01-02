-- Recorded single-ended treasury ownership is proven by exact selected account,
-- branch, canonical original journal and two GL sides. Never infer a transfer
-- endpoint or grant access, and never rewrite a transaction.
BEGIN;
CREATE FUNCTION private.fiscal_late_single_treasury_scope(t public.treasury_transactions,p_org uuid,p_scope uuid[])
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE a public.treasury_accounts%ROWTYPE;j public.journal_entries%ROWTYPE;capital_id uuid;kind text;direction numeric;line_count int;good_count int;
BEGIN
 IF p_org IS NULL OR t.id IS NULL OR t.branch_id IS NULL OR NOT COALESCE(t.branch_id=ANY(p_scope),false) OR NOT EXISTS(SELECT 1 FROM public.branches b WHERE b.id=t.branch_id AND b.organization_id=p_org) OR (t.organization_id IS NOT NULL AND t.organization_id<>p_org) OR t.created_at IS NULL OR t.amount IS NULL OR t.amount<=0 OR t.amount<>round(t.amount,2) OR t.reference_number IS NULL THEN RETURN false; END IF;
 IF t.transaction_type='deposit' THEN
  IF t.from_account_id IS NOT NULL OR t.from_branch_id IS NOT NULL OR t.to_account_id IS NULL OR (t.to_branch_id IS NOT NULL AND t.to_branch_id<>t.branch_id) THEN RETURN false; END IF;
  SELECT * INTO a FROM public.treasury_accounts WHERE id=t.to_account_id;kind:='treasury_deposit';direction:=1;
 ELSIF t.transaction_type='withdrawal' THEN
  IF t.to_account_id IS NOT NULL OR t.to_branch_id IS NOT NULL OR t.from_account_id IS NULL OR (t.from_branch_id IS NOT NULL AND t.from_branch_id<>t.branch_id) THEN RETURN false; END IF;
  SELECT * INTO a FROM public.treasury_accounts WHERE id=t.from_account_id;kind:='treasury_withdrawal';direction:=-1;
 ELSE RETURN false; END IF;
 IF a.id IS NULL OR a.branch_id IS DISTINCT FROM t.branch_id OR a.organization_id IS DISTINCT FROM p_org OR a.scope IS DISTINCT FROM 'branch' OR NOT COALESCE((a.kind='branch_cash' AND a.account_type='cash') OR (a.kind='bank' AND a.account_type='bank'),false) OR a.account_id IS NULL OR (t.reference_type IS NOT NULL AND t.reference_type<>kind) OR (t.reference_id IS NOT NULL AND t.reference_id<>t.id) THEN RETURN false; END IF;
 IF (SELECT count(*) FROM public.treasury_accounts x WHERE x.branch_id=t.branch_id AND x.account_id=a.account_id)<>1 THEN RETURN false; END IF;
 IF (SELECT count(*) FROM public.journal_entries x WHERE x.reference_type=kind AND x.reference_id=t.id)<>1 THEN RETURN false; END IF;
 SELECT * INTO j FROM public.journal_entries x WHERE x.reference_type=kind AND x.reference_id=t.id;
 IF j.branch_id IS DISTINCT FROM t.branch_id OR j.reference_number IS DISTINCT FROM t.reference_number OR j.created_at IS DISTINCT FROM t.created_at THEN RETURN false; END IF;
 IF (SELECT count(*) FROM public.account_mappings m WHERE m.branch_id=t.branch_id AND m.semantic_key='capital')<>1 THEN RETURN false; END IF;
 SELECT account_id INTO capital_id FROM public.account_mappings m WHERE m.branch_id=t.branch_id AND m.semantic_key='capital';
 IF capital_id IS NULL OR capital_id=a.account_id THEN RETURN false; END IF;
 SELECT count(*)::int,count(*) FILTER(WHERE c.branch_id=t.branch_id AND l.created_at=t.created_at AND l.customer_id IS NULL AND l.supplier_id IS NULL AND ((l.account_id=a.account_id AND l.debit=GREATEST(direction,0)*t.amount AND l.credit=GREATEST(-direction,0)*t.amount) OR (l.account_id=capital_id AND l.debit=GREATEST(-direction,0)*t.amount AND l.credit=GREATEST(direction,0)*t.amount)))::int INTO line_count,good_count FROM public.journal_entry_lines l JOIN public.chart_of_accounts c ON c.id=l.account_id WHERE l.journal_entry_id=j.id;
 RETURN line_count=2 AND good_count=2 AND (SELECT count(*) FROM public.journal_entry_lines l WHERE l.journal_entry_id=j.id AND l.account_id=a.account_id)=1 AND (SELECT count(*) FROM public.journal_entry_lines l WHERE l.journal_entry_id=j.id AND l.account_id=capital_id)=1 AND (SELECT count(*) FROM public.journal_entry_lines l WHERE l.journal_entry_id=j.id)=2;
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_single_treasury_scope(public.treasury_transactions,uuid,uuid[]) FROM PUBLIC,anon,authenticated,service_role;
DO $scope$
DECLARE f regprocedure:='private.fiscal_late_existing_source_rows(uuid,uuid,uuid[],timestamptz,timestamptz,date)'::regprocedure;d text;needle text:=$m$(t.organization_id IS NOT DISTINCT FROM p_org AND t.branch_id=ANY(p_scope)$m$;replacement text:=$m$CASE WHEN t.transaction_type IN('deposit','withdrawal') THEN private.fiscal_late_single_treasury_scope(t,p_org,p_scope) ELSE (t.organization_id IS NOT DISTINCT FROM p_org AND t.branch_id=ANY(p_scope)$m$;ending text:=$m$AND t.to_branch_id=ANY(p_scope)))),$m$;
BEGIN
 SELECT pg_get_functiondef(f) INTO d;
 IF md5(d)<>'41957080c9d147bbaf64af59a591d933' OR (length(d)-length(replace(d,needle,'')))/length(needle)<>1 OR (length(d)-length(replace(d,ending,'')))/length(ending)<>1 THEN RAISE EXCEPTION 'FISCAL_SINGLE_TREASURY_SCOPE_DRIFT';END IF;
 d:=replace(replace(d,needle,replacement),ending,$m$AND t.to_branch_id=ANY(p_scope)))) END,$m$);
 EXECUTE d;
END $scope$;
COMMIT;
