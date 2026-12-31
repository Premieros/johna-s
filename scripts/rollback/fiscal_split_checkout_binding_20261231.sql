-- Exact binding-only inverse for rollback rehearsal; no source/evidence deletion.
BEGIN;
DO $undo$
DECLARE d text; w text; froms text[]; tos text[]; i int;
 decl constant text:='v_core jsonb;';
 auth_marker constant text:=$m$IF NOT public.user_may_access_branch(p_branch_id) THEN
      RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH');
    END IF;$m$;
 success constant text:=$m$RETURN v_core || jsonb_build_object(
      'split', true,$m$;
 wrapper_lock constant text:=$m$PERFORM pg_advisory_xact_lock(
    hashtextextended('pos-sale:'||p_branch_id::text||':'||v_key,0)
  );$m$;
 wrapper_insert constant text:='BEGIN PERFORM private.fiscal_split_sale_stage_enter(p_branch_id,p_shift_id,p_order_id,p_status); EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object(''success'',false,''error'',''FISCAL_SPLIT_ADMISSION_FAILED'',''detail'',SQLERRM); END;';
BEGIN
 d:=pg_get_functiondef('public.process_sale_split(text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,jsonb,text,jsonb,uuid,text,uuid,uuid,integer)'::regprocedure);
 w:=pg_get_functiondef('public.process_sale_split_idempotent(text,text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,jsonb,text,jsonb,uuid,text,uuid,uuid,integer)'::regprocedure);
 froms:=ARRAY[decl||chr(10)||'  v_fiscal_split_day date;',auth_marker||chr(10)||'    BEGIN v_fiscal_split_day:=private.fiscal_split_sale_stage_enter(p_branch_id,p_shift_id,p_order_id,p_status); EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object(''success'',false,''error'',''FISCAL_SPLIT_ADMISSION_FAILED'',''detail'',SQLERRM); END;',
 'PERFORM private.fiscal_split_sale_stage_touch(p_branch_id,p_shift_id,v_fiscal_split_day,v_sale_id);'||chr(10)||'    '||success];
 tos:=ARRAY[decl,auth_marker,success];
 FOR i IN 1..3 LOOP
  IF (length(d)-length(replace(d,froms[i],'')))/length(froms[i])<>1 THEN RAISE EXCEPTION 'fiscal split inverse drift'; END IF;
  d:=replace(d,froms[i],tos[i]);
 END LOOP;
 IF (length(w)-length(replace(w,wrapper_insert||chr(10)||'  '||wrapper_lock,'')))/length(wrapper_insert||chr(10)||'  '||wrapper_lock)<>1
 THEN RAISE EXCEPTION 'fiscal split wrapper inverse drift'; END IF;
 w:=replace(w,wrapper_insert||chr(10)||'  '||wrapper_lock,wrapper_lock);
 EXECUTE d; EXECUTE w;
END $undo$;
COMMIT;
