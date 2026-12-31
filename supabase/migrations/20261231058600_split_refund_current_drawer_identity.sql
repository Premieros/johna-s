-- Correct prospective split refund drawer and new journal identity only.
-- No prior ledger or sale records are updated on install; existing public API,
-- allocation, authorization and runtime rollback remain unchanged.
DO $migration$
DECLARE d text; original text; acl text; acl_set text[]; body_hash text; owner_name text; config text[]; secdef boolean;
 decl constant text:='  v_shift_id uuid;';
 core constant text:='    v_result := public._process_refund_single_core(p_sale_id, p_items, p_reason);';
 old_drawer constant text:=$old$    -- Replace the core's single refund drawer row with exact tender rows.
    SELECT id INTO v_shift_id
    FROM public.shifts
    WHERE branch_id = v_sale.branch_id AND status = 'open'
    ORDER BY opened_at DESC LIMIT 1;

    IF v_shift_id IS NOT NULL THEN
      DELETE FROM public.shift_operations
      WHERE shift_id = v_shift_id
        AND operation_type = 'refund'
        AND reference_type = 'refund'
        AND reference_id = p_sale_id;

      INSERT INTO public.shift_operations(
        shift_id, operation_type, amount, payment_method, reference_type, reference_id, created_by
      )
      SELECT v_shift_id, 'refund', amount, payment_method, 'refund', p_sale_id, auth.uid()
      FROM pg_temp.split_refund_alloc;
    END IF;$old$;
 old_journal constant text:=$old$    SELECT id INTO v_refund_entry
    FROM public.journal_entries
    WHERE branch_id = v_sale.branch_id
      AND reference_type = 'refund'
      AND reference_number = v_sale.invoice_number
    ORDER BY created_at DESC, id DESC
    LIMIT 1;$old$;
 new_drawer constant text:=$new$    -- Replace only the new, positively identified placeholder from this
    -- canonical core call. Earlier refund records must remain byte-identical.
    SELECT COALESCE(array_agg(op.id ORDER BY op.id),'{}'::uuid[]) INTO v_new_drawer
    FROM public.shift_operations op
    WHERE op.operation_type='refund' AND op.reference_type='refund'
      AND op.reference_id=p_sale_id AND NOT (op.id=ANY(v_prior_drawer));
    IF cardinality(v_new_drawer)>1 THEN RAISE EXCEPTION 'SPLIT_REFUND_DRAWER_IDENTITY_UNVERIFIED'; END IF;
    IF cardinality(v_new_drawer)=1 THEN
      SELECT op.shift_id INTO v_shift_id
      FROM public.shift_operations op JOIN public.shifts sh ON sh.id=op.shift_id
      WHERE op.id=v_new_drawer[1] AND sh.branch_id=v_sale.branch_id AND sh.status='open'
        AND op.payment_method='split' AND op.amount=v_refund_total
        AND op.created_by IS NOT DISTINCT FROM auth.uid()
      FOR SHARE OF sh;
      IF NOT FOUND THEN RAISE EXCEPTION 'SPLIT_REFUND_DRAWER_IDENTITY_UNVERIFIED'; END IF;
      DELETE FROM public.shift_operations WHERE id=v_new_drawer[1] AND shift_id=v_shift_id
        AND operation_type='refund' AND reference_type='refund' AND reference_id=p_sale_id;
      IF NOT FOUND THEN RAISE EXCEPTION 'SPLIT_REFUND_DRAWER_IDENTITY_UNVERIFIED'; END IF;
      INSERT INTO public.shift_operations(
        shift_id, operation_type, amount, payment_method, reference_type, reference_id, created_by
      )
      SELECT v_shift_id, 'refund', amount, payment_method, 'refund', p_sale_id, auth.uid()
      FROM pg_temp.split_refund_alloc;
    ELSIF EXISTS(SELECT 1 FROM public.shifts WHERE branch_id=v_sale.branch_id AND status='open') THEN
      RAISE EXCEPTION 'SPLIT_REFUND_DRAWER_IDENTITY_UNVERIFIED';
    END IF;$new$;
 new_journal constant text:=$new$    SELECT COALESCE(array_agg(j.id ORDER BY j.id),'{}'::uuid[]) INTO v_new_journal
    FROM public.journal_entries j
    WHERE j.branch_id=v_sale.branch_id AND j.reference_type='refund' AND j.reference_number=v_sale.invoice_number
      AND NOT (j.id=ANY(v_prior_journal));
    IF cardinality(v_new_journal)<>1 THEN RAISE EXCEPTION 'SPLIT_REFUND_JOURNAL_IDENTITY_UNVERIFIED'; END IF;
    v_refund_entry:=v_new_journal[1];$new$;
 captures constant text:=$capture$    SELECT COALESCE(array_agg(op.id ORDER BY op.id),'{}'::uuid[]) INTO v_prior_drawer
    FROM public.shift_operations op
    WHERE op.operation_type='refund' AND op.reference_type='refund' AND op.reference_id=p_sale_id;
    SELECT COALESCE(array_agg(j.id ORDER BY j.id),'{}'::uuid[]) INTO v_prior_journal
    FROM public.journal_entries j
    WHERE j.branch_id=v_sale.branch_id AND j.reference_type='refund' AND j.reference_number=v_sale.invoice_number;
$capture$;
 begin_lines constant text:='    DELETE FROM public.journal_entry_lines';
 check_lines constant text:=$checks$    IF v_cash_account IS NULL OR v_bank_account IS NULL OR v_cash_account=v_bank_account
      OR (SELECT round(COALESCE(sum(l.credit),0),2) FROM public.journal_entry_lines l
          WHERE l.journal_entry_id=v_refund_entry AND l.account_id IN(v_cash_account,v_bank_account) AND l.credit>0)
          IS DISTINCT FROM v_refund_total
    THEN RAISE EXCEPTION 'SPLIT_REFUND_JOURNAL_COLLECTION_UNVERIFIED'; END IF;
$checks$;
BEGIN
 SELECT pg_get_functiondef(p.oid),p.proacl::text,(SELECT array_agg(x::text ORDER BY x::text) FROM unnest(p.proacl) x),md5(p.prosrc),pg_get_userbyid(p.proowner),p.proconfig,p.prosecdef
 INTO d,acl,acl_set,body_hash,owner_name,config,secdef FROM pg_proc p WHERE p.oid='public.process_refund(uuid,jsonb,text)'::regprocedure;
 IF d IS NULL OR owner_name<>'postgres' OR NOT secdef OR config IS DISTINCT FROM ARRAY['search_path=public, pg_temp']::text[]
 OR md5(d) IS DISTINCT FROM '9eb9883592cfe2af3bdd760bfb9b7f15'
 OR body_hash IS DISTINCT FROM '76e9530f33b5cfa98de36429a2c18a93'
 OR acl_set IS DISTINCT FROM ARRAY['authenticated=X/postgres','postgres=X/postgres','service_role=X/postgres']
 OR NOT EXISTS(SELECT 1 FROM pg_proc p WHERE p.oid='public._process_refund_single_core(uuid,jsonb,text)'::regprocedure
  AND md5(pg_get_functiondef(p.oid))='5ca1241f8cea404d0eb6ba00802de3d0' AND md5(p.prosrc)='8a32c8c4fa45332852dd983054fc31b1'
  AND (SELECT array_agg(x::text ORDER BY x::text) FROM unnest(p.proacl) x)=ARRAY['postgres=X/postgres','service_role=X/postgres'] AND pg_get_userbyid(p.proowner)='postgres'
  AND p.prosecdef AND p.proconfig=ARRAY['search_path=public, pg_temp'])
 OR NOT EXISTS(SELECT 1 FROM pg_proc p WHERE p.oid='public.close_shift(uuid,numeric,text)'::regprocedure
  AND md5(pg_get_functiondef(p.oid))='380951e40aadc79c11aff4b6fa5003fa' AND md5(p.prosrc)='2751024a551efd501f50f183c451764a'
  AND (SELECT array_agg(x::text ORDER BY x::text) FROM unnest(p.proacl) x)=ARRAY['authenticated=X/postgres','postgres=X/postgres','service_role=X/postgres'] AND pg_get_userbyid(p.proowner)='postgres'
  AND p.prosecdef AND p.proconfig=ARRAY['search_path=public, pg_temp'])
 THEN RAISE EXCEPTION 'Canonical source metadata mismatch'; END IF;
 IF (length(d)-length(replace(d,decl,'')))/length(decl)<>1
 OR (length(d)-length(replace(d,core,'')))/length(core)<>1
 OR (length(d)-length(replace(d,old_drawer,'')))/length(old_drawer)<>1
 OR (length(d)-length(replace(d,old_journal,'')))/length(old_journal)<>1
 OR (length(d)-length(replace(d,begin_lines,'')))/length(begin_lines)<>1
 THEN RAISE EXCEPTION 'Canonical exact markers mismatch'; END IF;
 original:=d;
 d:=replace(d,decl,decl||chr(10)||'  v_prior_drawer uuid[]; v_new_drawer uuid[]; v_prior_journal uuid[]; v_new_journal uuid[];');
 d:=replace(d,core,captures||core);
 d:=replace(d,old_drawer,new_drawer);
 d:=replace(d,old_journal,new_journal);
 d:=replace(d,begin_lines,check_lines||begin_lines);
 EXECUTE d;
 IF NOT EXISTS(SELECT 1 FROM pg_proc p WHERE p.oid='public.process_refund(uuid,jsonb,text)'::regprocedure
  AND p.proacl::text=acl AND pg_get_userbyid(p.proowner)=owner_name AND p.proconfig=config AND p.prosecdef=secdef
  AND md5(pg_get_functiondef(p.oid))='c2852186feaa81f1a89ae085092c5ac3' AND md5(p.prosrc)='67e7d2e7da6c081a96a953fe2099fef6')
 THEN RAISE EXCEPTION 'Candidate exact source metadata changed'; END IF;
 RAISE NOTICE 'Split refund wrapper metadata: original definition %, corrected definition %',md5(original),md5(pg_get_functiondef('public.process_refund(uuid,jsonb,text)'::regprocedure));
END
$migration$;
