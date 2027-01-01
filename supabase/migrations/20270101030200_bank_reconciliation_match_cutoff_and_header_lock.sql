-- Ordinary reconciliation integrity; existing historical headers/lines remain untouched.
BEGIN;
DO $bank_integrity$
DECLARE x record;d text;body text;acl jsonb;cfg jsonb;
BEGIN
 FOR x IN SELECT * FROM (VALUES
 ('public.add_statement_line(uuid,date,text,numeric,text)',$m$INSERT INTO public.bank_statement_lines (reconciliation_id, statement_date, description, reference, amount)$m$,$m$IF auth.uid() IS NULL OR NOT public.can_permission('accounting.reconciliation.manage') THEN RETURN jsonb_build_object('success',false,'error','NOT_ALLOWED'); END IF;
    IF NOT public.user_may_access_branch(v_recon.branch_id) THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
    PERFORM 1 FROM public.bank_reconciliations h WHERE h.id=p_reconciliation_id AND h.branch_id=v_recon.branch_id FOR UPDATE;
    IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM public.bank_reconciliations h WHERE h.id=p_reconciliation_id AND h.status='open') THEN RETURN jsonb_build_object('success',false,'error','RECONCILIATION_CLOSED'); END IF;
    IF p_statement_date IS NULL OR p_statement_date>(SELECT h.statement_date FROM public.bank_reconciliations h WHERE h.id=p_reconciliation_id) THEN RETURN jsonb_build_object('success',false,'error','STATEMENT_DATE_OUTSIDE_RECONCILIATION'); END IF;
    INSERT INTO public.bank_statement_lines (reconciliation_id, statement_date, description, reference, amount)$m$),
 ('public.match_bank_line(uuid,uuid)',$m$SELECT t.account_id INTO v_account
    FROM public.treasury_accounts t WHERE t.id = v_line.treasury_account_id;$m$,$m$IF auth.uid() IS NULL OR NOT public.can_permission('accounting.reconciliation.manage') THEN RETURN jsonb_build_object('success',false,'error','NOT_ALLOWED'); END IF;
    IF NOT public.user_may_access_branch(v_line.branch_id) THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
    PERFORM 1 FROM public.bank_reconciliations h WHERE h.id=v_line.reconciliation_id AND h.branch_id=v_line.branch_id FOR UPDATE;
    IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM public.bank_reconciliations h WHERE h.id=v_line.reconciliation_id AND h.status='open') THEN RETURN jsonb_build_object('success',false,'error','RECONCILIATION_CLOSED'); END IF;
    PERFORM 1 FROM public.bank_statement_lines l WHERE l.id=p_line_id AND l.reconciliation_id=v_line.reconciliation_id AND l.amount=v_line.amount FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','LINE_NOT_FOUND'); END IF;
    IF EXISTS(SELECT 1 FROM public.bank_statement_lines l JOIN public.bank_reconciliations h ON h.id=l.reconciliation_id
      WHERE l.id=p_line_id AND l.statement_date>h.statement_date) THEN RETURN jsonb_build_object('success',false,'error','STATEMENT_DATE_OUTSIDE_RECONCILIATION'); END IF;
    PERFORM 1 FROM public.journal_entries j WHERE j.id=p_journal_entry_id AND j.branch_id=v_line.branch_id
      AND j.entry_date<=(SELECT h.statement_date FROM public.bank_reconciliations h WHERE h.id=v_line.reconciliation_id) FOR SHARE;
    IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','BOOK_ENTRY_OUTSIDE_RECONCILIATION'); END IF;
    IF EXISTS(SELECT 1 FROM public.bank_statement_lines l WHERE l.reconciliation_id=v_line.reconciliation_id
      AND l.id<>p_line_id AND l.matched_journal_entry_id=p_journal_entry_id) THEN RETURN jsonb_build_object('success',false,'error','BOOK_ENTRY_ALREADY_MATCHED'); END IF;
    SELECT t.account_id INTO v_account
    FROM public.treasury_accounts t WHERE t.id = v_line.treasury_account_id;$m$),
 ('public.complete_bank_reconciliation(uuid)',$m$SELECT COALESCE(SUM(amount), 0),$m$,$m$IF auth.uid() IS NULL OR NOT public.can_permission('accounting.reconciliation.manage') THEN RETURN jsonb_build_object('success',false,'error','NOT_ALLOWED'); END IF;
    IF NOT public.user_may_access_branch(v_recon.branch_id) THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
    SELECT id,branch_id,status,statement_balance,book_balance,difference INTO v_recon
    FROM public.bank_reconciliations WHERE id=p_reconciliation_id AND branch_id=v_recon.branch_id FOR UPDATE;
    IF NOT FOUND OR v_recon.status<>'open' THEN RETURN jsonb_build_object('success',false,'error','RECONCILIATION_CLOSED'); END IF;
    IF EXISTS(SELECT 1 FROM public.bank_statement_lines l WHERE l.reconciliation_id=p_reconciliation_id AND l.matched_journal_entry_id IS NOT NULL GROUP BY l.matched_journal_entry_id HAVING count(*)>1) THEN RETURN jsonb_build_object('success',false,'error','BOOK_ENTRY_ALREADY_MATCHED'); END IF;
    IF EXISTS(SELECT 1 FROM public.bank_statement_lines l JOIN public.bank_reconciliations h ON h.id=l.reconciliation_id LEFT JOIN public.journal_entries j ON j.id=l.matched_journal_entry_id
     WHERE l.reconciliation_id=p_reconciliation_id AND (l.statement_date>h.statement_date OR (l.matched_journal_entry_id IS NOT NULL AND (j.id IS NULL OR j.branch_id<>h.branch_id OR j.entry_date>h.statement_date))))
    THEN RETURN jsonb_build_object('success',false,'error','STATEMENT_DATE_OUTSIDE_RECONCILIATION'); END IF;
    SELECT COALESCE(SUM(amount), 0),$m$)
 ) v(sig,anchor,replacement) LOOP
 SELECT pg_get_functiondef(p.oid),p.prosrc,to_jsonb(p.proacl),to_jsonb(p.proconfig) INTO d,body,acl,cfg
 FROM pg_proc p WHERE p.oid=x.sig::regprocedure AND p.prosecdef AND pg_get_userbyid(p.proowner)='postgres';
 IF NOT FOUND OR cardinality(string_to_array(d,x.anchor))<>2 OR position('fiscal_refuse_unbound_backoffice_branch' IN body)=0
 OR position('can_permission(''accounting.reconciliation.manage'')' IN body)=0 THEN RAISE EXCEPTION 'BANK_RECONCILIATION_INTEGRITY_SOURCE_DRIFT:%',x.sig; END IF;
 EXECUTE replace(d,x.anchor,x.replacement);
 IF NOT EXISTS(SELECT 1 FROM pg_proc p WHERE p.oid=x.sig::regprocedure AND to_jsonb(p.proacl) IS NOT DISTINCT FROM acl AND to_jsonb(p.proconfig) IS NOT DISTINCT FROM cfg)
 THEN RAISE EXCEPTION 'BANK_RECONCILIATION_INTEGRITY_ACL_DRIFT:%',x.sig; END IF;
 END LOOP;
END $bank_integrity$;
COMMIT;
