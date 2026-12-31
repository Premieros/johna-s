-- Exact binding-only inverse for staged checkout; no data or private evidence changes.
BEGIN;
DO $patch$
DECLARE d text; w text;
 dec text:='DECLARE'||chr(10)||'  v_req_id uuid;';
 auth_marker text:='IF NOT public.user_may_access_branch(p_branch_id) THEN'||chr(10)||
 '    RETURN jsonb_build_object(''success'', false, ''error'', ''BRANCH_MISMATCH'');'||chr(10)||'  END IF;';
 success text:='RETURN v_result;'||chr(10)||'  EXCEPTION WHEN SQLSTATE ''PZ001'' THEN';
 wrapper_lock text:='PERFORM pg_advisory_xact_lock('||chr(10)||'    hashtextextended(''pos-sale:''||p_branch_id::text||'':''||v_key,0)'||chr(10)||'  );';
 stage_dec text; stage_auth text; stage_success text; stage_wrapper text;
BEGIN
 SELECT pg_get_functiondef('public.process_sale(text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,numeric,text,text,jsonb,uuid,text,uuid,uuid,integer)'::regprocedure) INTO d;
 SELECT pg_get_functiondef('public.process_sale_idempotent(text,text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,numeric,text,text,jsonb,uuid,text,uuid,uuid,integer)'::regprocedure) INTO w;
 stage_dec:=dec||chr(10)||'  v_fiscal_day date;';
 stage_auth:=auth_marker||chr(10)||'  BEGIN v_fiscal_day:=private.fiscal_sale_stage_enter(p_branch_id,p_shift_id,p_payment_method,p_order_id,p_status); EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object(''success'',false,''error'',''FISCAL_SALE_ADMISSION_FAILED'',''detail'',SQLERRM); END;';
 stage_success:='PERFORM private.fiscal_sale_stage_touch(p_branch_id,p_shift_id,v_fiscal_day,v_result);'||chr(10)||'  '||success;
 stage_wrapper:='BEGIN PERFORM private.fiscal_sale_stage_enter(p_branch_id,p_shift_id,p_payment_method,p_order_id,p_status); EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object(''success'',false,''error'',''FISCAL_SALE_ADMISSION_FAILED'',''detail'',SQLERRM); END;'||chr(10)||'  '||wrapper_lock;
 IF cardinality(string_to_array(d,stage_dec))<>2 OR cardinality(string_to_array(d,stage_auth))<>2
 OR cardinality(string_to_array(d,stage_success))<>2 OR cardinality(string_to_array(w,stage_wrapper))<>2
 THEN RAISE EXCEPTION 'FISCAL_SALE_INVERSE_SOURCE_DRIFT'; END IF;
 d:=replace(replace(replace(d,stage_dec,dec),stage_auth,auth_marker),stage_success,success);
 w:=replace(w,stage_wrapper,wrapper_lock);
 EXECUTE d; EXECUTE w;
END $patch$;
COMMIT;
