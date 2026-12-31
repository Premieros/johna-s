-- Binding-only inverse for isolated historical rollback rehearsal.
BEGIN;
DO $undo$
DECLARE d text;w text; a text; b text;
 leaf constant text:=$m$BEGIN v_fiscal_day:=private.fiscal_sale_stage_enter(p_branch_id,p_shift_id,p_payment_method,p_order_id,p_status); EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALE_ADMISSION_FAILED','detail',SQLERRM); END;$m$;
 wrap constant text:=$m$BEGIN PERFORM private.fiscal_sale_stage_enter(p_branch_id,p_shift_id,p_payment_method,p_order_id,p_status); EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALE_ADMISSION_FAILED','detail',SQLERRM); END;$m$;
 decl constant text:='v_sale_id uuid;';
 invoke constant text:='v_result := public.process_sale(';
 replay constant text:=$m$RETURN v_existing.response || jsonb_build_object('idempotent_replay',true);$m$;
 tail constant text:=$m$RETURN v_result;
END;$m$;
 froms text[]; tos text[]; i int;
BEGIN
 d:=pg_get_functiondef('public.process_sale(text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,numeric,text,text,jsonb,uuid,text,uuid,uuid,integer)'::regprocedure);
 w:=pg_get_functiondef('public.process_sale_idempotent(text,text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,numeric,text,text,jsonb,uuid,text,uuid,uuid,integer)'::regprocedure);
 a:=$m$BEGIN IF private.fiscal_linked_sale_active(p_branch_id,p_order_id) THEN
    PERFORM private.fiscal_linked_sale_leaf(p_branch_id,p_order_id,p_shift_id,p_payment_method,p_status);
  ELSE v_fiscal_day:=private.fiscal_sale_stage_enter(p_branch_id,p_shift_id,p_payment_method,p_order_id,p_status); END IF;
  EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALE_ADMISSION_FAILED','detail',SQLERRM); END;$m$;
 b:=$m$BEGIN IF private.fiscal_linked_sale_active(p_branch_id,p_order_id) THEN
    v_fiscal_linked_day:=private.fiscal_linked_sale_enter(p_branch_id,p_order_id,p_shift_id,p_warehouse_id,p_payment_method,p_status,p_total,p_paid_amount,v_key);
  ELSE PERFORM private.fiscal_sale_stage_enter(p_branch_id,p_shift_id,p_payment_method,p_order_id,p_status); END IF;
  EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALE_ADMISSION_FAILED','detail',SQLERRM); END;$m$;

 IF cardinality(string_to_array(d,a))<>2 THEN RAISE EXCEPTION 'fiscal linked leaf inverse drift'; END IF;
 d:=replace(d,a,leaf);
 froms:=ARRAY[decl||chr(10)||'  v_fiscal_linked_day date;',b,$m$IF v_fiscal_linked_day IS NOT NULL AND NOT EXISTS(SELECT 1 FROM private.fiscal_linked_sale_source WHERE sale_id=v_existing.sale_id AND order_id=p_order_id
      AND branch_id=p_branch_id AND operation_key=v_key AND request_hash=v_request_hash AND actor_id=v_uid AND effective_date=v_fiscal_linked_day)
      THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LINKED_SOURCE_UNKNOWN'); END IF;
    $m$||replay,$m$IF v_fiscal_linked_day IS NOT NULL THEN
    INSERT INTO private.fiscal_linked_sale_context(xid,branch_id,order_id,shift_id,effective_date,actor_id,operation_key,request_hash)
    VALUES(txid_current(),p_branch_id,p_order_id,p_shift_id,v_fiscal_linked_day,v_uid,v_key,v_request_hash);
  END IF;
  $m$||invoke,$m$IF v_fiscal_linked_day IS NOT NULL THEN
    IF COALESCE((v_result->>'success')::boolean,false) THEN
      PERFORM private.fiscal_linked_sale_touch(p_branch_id,p_order_id,p_shift_id,v_fiscal_linked_day,v_key,v_request_hash,v_sale_id,p_paid_amount);
    END IF;
    DELETE FROM private.fiscal_linked_sale_context WHERE xid=txid_current();
  END IF;
  $m$||tail];
 tos:=ARRAY[decl,wrap,replay,invoke,tail];
 FOR i IN 1..5 LOOP
  IF cardinality(string_to_array(w,froms[i]))<>2 THEN RAISE EXCEPTION 'fiscal linked wrapper inverse drift'; END IF;
  w:=replace(w,froms[i],tos[i]);
 END LOOP;
 EXECUTE d; EXECUTE w;
END $undo$;
COMMIT;
