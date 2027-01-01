-- Correct prospective split refund drawer and new journal identity only.
-- Index-free: capture exact row and journal identities in private core clone.
-- No prior ledger or sale records are updated on install; existing public API,
-- allocation, authorization and runtime rollback remain unchanged.
DO $migration$
DECLARE d text; original text; acl text; acl_set text[]; body_hash text; owner_name text; config text[]; secdef boolean; clone text; marker text; clone_sig constant text:='private._split_refund_core_identity(uuid,jsonb,text)';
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
 new_drawer constant text:=$new$    -- Replace only the row created by the same core invocation.
    IF v_drawer_id IS NOT NULL THEN
      SELECT op.shift_id INTO v_shift_id
      FROM public.shift_operations op JOIN public.shifts sh ON sh.id=op.shift_id
      WHERE op.id=v_drawer_id AND op.shift_id=v_core_shift AND sh.branch_id=v_sale.branch_id AND sh.status='open'
        AND op.operation_type='refund' AND op.reference_type='refund' AND op.reference_id=p_sale_id
        AND op.payment_method='split' AND op.amount=v_refund_total
        AND op.created_by IS NOT DISTINCT FROM auth.uid()
      FOR SHARE OF sh;
      IF NOT FOUND THEN RAISE EXCEPTION 'SPLIT_REFUND_DRAWER_IDENTITY_UNVERIFIED'; END IF;
      DELETE FROM public.shift_operations WHERE id=v_drawer_id AND shift_id=v_shift_id
        AND operation_type='refund' AND reference_type='refund' AND reference_id=p_sale_id;
      IF NOT FOUND THEN RAISE EXCEPTION 'SPLIT_REFUND_DRAWER_IDENTITY_UNVERIFIED'; END IF;
      INSERT INTO public.shift_operations(
        shift_id, operation_type, amount, payment_method, reference_type, reference_id, created_by
      )
      SELECT v_shift_id, 'refund', amount, payment_method, 'refund', p_sale_id, auth.uid()
      FROM pg_temp.split_refund_alloc;
    ELSIF v_core_shift IS NOT NULL OR EXISTS(SELECT 1 FROM public.shifts WHERE branch_id=v_sale.branch_id AND status='open') THEN
      RAISE EXCEPTION 'SPLIT_REFUND_DRAWER_IDENTITY_UNVERIFIED';
    END IF;$new$;
 new_journal constant text:=$new$    IF v_refund_entry IS NULL OR NOT EXISTS(
      SELECT 1 FROM public.journal_entries j
      WHERE j.id=v_refund_entry AND j.branch_id=v_sale.branch_id AND j.reference_type='refund'
        AND j.reference_number=v_sale.invoice_number AND j.reference_id IS NULL
    ) THEN RAISE EXCEPTION 'SPLIT_REFUND_JOURNAL_IDENTITY_UNVERIFIED'; END IF;$new$;
 core_new constant text:=$new$    v_result := private._split_refund_core_identity(p_sale_id, p_items, p_reason);
    IF COALESCE((v_result->>'success')::boolean, false) IS TRUE THEN
      IF NOT (v_result ?& ARRAY['_internal_drawer_id','_internal_shift_id','_internal_journal_id']) THEN
        RAISE EXCEPTION 'SPLIT_REFUND_CORE_IDENTITY_UNVERIFIED';
      END IF;
      v_drawer_id := (v_result->>'_internal_drawer_id')::uuid;
      v_core_shift := (v_result->>'_internal_shift_id')::uuid;
      v_refund_entry := (v_result->>'_internal_journal_id')::uuid;
    END IF;
    v_result := v_result - ARRAY['_internal_drawer_id','_internal_shift_id','_internal_journal_id'];$new$;
 clone_name constant text:='public._process_refund_single_core(';
 clone_decl constant text:='  v_shift_id uuid;';
 clone_drawer constant text:=$old$      VALUES (v_shift_id, 'refund', v_refund_total, COALESCE(v_sale.payment_method, 'cash'), 'refund', p_sale_id, auth.uid());$old$;
 clone_journal constant text:='        PERFORM public._post_journal_entry(v_sale.branch_id, ''refund'', NULL, v_sale.invoice_number,';
 clone_return constant text:=$old$      'refunded_amount', v_refund_total, 'fully_refunded', v_all_refunded);$old$;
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
 OR NOT EXISTS(SELECT 1 FROM pg_proc p WHERE p.oid='public._post_journal_entry(uuid,text,uuid,text,text,jsonb)'::regprocedure
 AND md5(pg_get_functiondef(p.oid))='da0419bcbf9269dc28007b5b533c539c'
 AND md5(p.prosrc)='f21930d12aa62484a94f45e87f25c5f3'
 AND pg_get_userbyid(p.proowner)='postgres' AND p.prosecdef AND p.proconfig=ARRAY['search_path=public']
 AND (SELECT array_agg(x::text ORDER BY x::text) FROM unnest(p.proacl) x)=ARRAY['postgres=X/postgres','service_role=X/postgres'])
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
 IF to_regprocedure(clone_sig) IS NOT NULL OR NOT EXISTS(
 SELECT 1 FROM pg_namespace n WHERE n.nspname='private' AND pg_get_userbyid(n.nspowner)='postgres')
 THEN RAISE EXCEPTION 'Private identity target mismatch'; END IF;
 SELECT pg_get_functiondef('public._process_refund_single_core(uuid,jsonb,text)'::regprocedure) INTO clone;
 FOREACH marker IN ARRAY ARRAY[clone_name,clone_decl,clone_drawer,clone_journal,clone_return] LOOP
   IF (length(clone)-length(replace(clone,marker,'')))/length(marker)<>1 THEN
     RAISE EXCEPTION 'Canonical private clone marker mismatch';
   END IF;
 END LOOP;
 clone:=replace(clone,clone_name,'private._split_refund_core_identity(');
 clone:=replace(clone,clone_decl,clone_decl||chr(10)||'  v_identity_drawer uuid; v_identity_journal uuid;');
 clone:=replace(clone,clone_drawer,left(clone_drawer,length(clone_drawer)-1)||' RETURNING id INTO v_identity_drawer;');
 clone:=replace(clone,clone_journal,replace(clone_journal,'PERFORM','v_identity_journal :='));
 clone:=replace(clone,clone_return,left(clone_return,length(clone_return)-2)||', ''_internal_drawer_id'', v_identity_drawer, ''_internal_shift_id'', v_shift_id, ''_internal_journal_id'', v_identity_journal);');
 EXECUTE clone;
 REVOKE ALL ON FUNCTION private._split_refund_core_identity(uuid,jsonb,text) FROM PUBLIC, anon, authenticated, service_role;
 IF NOT EXISTS(SELECT 1 FROM pg_proc p WHERE p.oid=to_regprocedure(clone_sig)
 AND pg_get_functiondef(p.oid)=clone AND pg_get_userbyid(p.proowner)='postgres'
 AND p.prosecdef AND p.proconfig=ARRAY['search_path=public, pg_temp']
 AND (SELECT array_agg(x::text ORDER BY x::text) FROM unnest(p.proacl) x)=ARRAY['postgres=X/postgres'])
 THEN RAISE EXCEPTION 'Private clone identity metadata mismatch'; END IF;
 original:=d;
 d:=replace(d,decl,decl||chr(10)||'  v_drawer_id uuid; v_core_shift uuid;');
 d:=replace(d,core,core_new);
 d:=replace(d,old_drawer,new_drawer);
 d:=replace(d,old_journal,new_journal);
 d:=replace(d,begin_lines,check_lines||begin_lines);
 EXECUTE d;
 IF NOT EXISTS(SELECT 1 FROM pg_proc p WHERE p.oid='public.process_refund(uuid,jsonb,text)'::regprocedure
  AND p.proacl::text=acl AND pg_get_userbyid(p.proowner)=owner_name AND p.proconfig=config AND p.prosecdef=secdef
  AND pg_get_functiondef(p.oid)=d)
 THEN RAISE EXCEPTION 'Candidate exact source metadata changed'; END IF;
 RAISE NOTICE 'Split refund wrapper metadata: original definition %, corrected definition %',md5(original),md5(pg_get_functiondef('public.process_refund(uuid,jsonb,text)'::regprocedure));
END
$migration$;
