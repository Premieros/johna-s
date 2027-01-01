-- Disabled ordinary direct cash checkout fiscal gate and immutable source proof.
-- Existing canonical cash sale and idempotent wrapper signatures/ACL untouched.
-- No deployment, grant, initialization or live operation.
BEGIN;
CREATE FUNCTION private.fiscal_sale_stage_ready(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$;
CREATE TABLE private.fiscal_sale_source(
 sale_id uuid PRIMARY KEY REFERENCES public.sales(id),
 branch_id uuid NOT NULL REFERENCES public.branches(id),
 shift_id uuid NOT NULL REFERENCES public.shifts(id),
 effective_date date NOT NULL
);
ALTER TABLE private.fiscal_sale_source ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_sale_source FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_sale_source_immutable BEFORE UPDATE OR DELETE ON private.fiscal_sale_source
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE FUNCTION private.fiscal_sale_stage_enter(p_branch uuid,p_shift uuid,p_method text,p_order uuid,p_status text)
RETURNS date LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid; v_day date;
BEGIN
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 IF NOT private.fiscal_sale_stage_ready(v_org) OR NOT private.fiscal_stage_ready(v_org) THEN RETURN NULL; END IF;
 IF auth.uid() IS NULL OR NOT public.user_may_access_branch(p_branch)
 OR NOT public.can_permission('pos.payment.take') THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 -- Only ordinary direct cash checkout; saved orders, split/credit, factory
 -- without shift, offline and historical source paths require their own gate.
 IF p_shift IS NULL OR p_method IS DISTINCT FROM 'cash' OR p_order IS NOT NULL
 OR p_status IS DISTINCT FROM 'completed' THEN RAISE EXCEPTION 'FISCAL_SALE_SCOPE_UNSUPPORTED'; END IF;
 PERFORM 1 FROM private.fiscal_period_registry WHERE branch_id=p_branch AND organization_id=v_org FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 PERFORM 1 FROM public.branch_settings WHERE branch_id=p_branch FOR SHARE;
 PERFORM 1 FROM public.business_day_state WHERE branch_id=p_branch FOR SHARE;
 v_day:=private.fiscal_stage_current_fixed_date(v_org,p_branch);
 IF v_day IS NULL THEN RAISE EXCEPTION 'FISCAL_EFFECTIVE_DATE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,p_branch,v_day);
 PERFORM 1 FROM public.shifts WHERE id=p_shift AND branch_id=p_branch AND status='open' FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SHIFT_SCOPE_UNKNOWN'; END IF;
 RETURN v_day;
END; $$;
CREATE FUNCTION private.fiscal_sale_stage_touch(p_branch uuid,p_shift uuid,p_day date,p_result jsonb)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_sale uuid; v_org uuid;
BEGIN
 IF p_day IS NULL OR COALESCE((p_result->>'success')::boolean,false) IS NOT TRUE THEN RETURN; END IF;
 v_sale:=NULLIF(p_result->>'sale_id','')::uuid;
 IF v_sale IS NULL OR NOT EXISTS(SELECT 1 FROM public.sales s WHERE s.id=v_sale
  AND s.branch_id=p_branch AND s.payment_method='cash' AND s.status='completed')
 OR NOT EXISTS(SELECT 1 FROM public.shift_operations so WHERE so.shift_id=p_shift
  AND so.reference_type='sale' AND so.reference_id=v_sale AND so.payment_method='cash') THEN
  RAISE EXCEPTION 'FISCAL_SALE_SOURCE_UNRESOLVED';
 END IF;
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 PERFORM private.fiscal_assert_open_date(v_org,p_branch,p_day);
 INSERT INTO private.fiscal_sale_source(sale_id,branch_id,shift_id,effective_date) VALUES(v_sale,p_branch,p_shift,p_day);
 UPDATE private.fiscal_period_registry SET evidence_revision=evidence_revision+1 WHERE branch_id=p_branch AND organization_id=v_org;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_sale_stage_ready(uuid),private.fiscal_sale_stage_enter(uuid,uuid,text,uuid,text),private.fiscal_sale_stage_touch(uuid,uuid,date,jsonb)
 FROM PUBLIC,anon,authenticated,service_role;

DO $patch$
DECLARE d text; w text;
 dec text:='DECLARE'||chr(10)||'  v_req_id uuid;';
 auth_marker text:='IF NOT public.user_may_access_branch(p_branch_id) THEN'||chr(10)||
 '    RETURN jsonb_build_object(''success'', false, ''error'', ''BRANCH_MISMATCH'');'||chr(10)||'  END IF;';
 success text:='RETURN v_result;'||chr(10)||'  EXCEPTION WHEN SQLSTATE ''PZ001'' THEN';
 wrapper_lock text:='PERFORM pg_advisory_xact_lock('||chr(10)||'    hashtextextended(''pos-sale:''||p_branch_id::text||'':''||v_key,0)'||chr(10)||'  );';
BEGIN
 SELECT pg_get_functiondef('public.process_sale(text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,numeric,text,text,jsonb,uuid,text,uuid,uuid,integer)'::regprocedure) INTO d;
 SELECT pg_get_functiondef('public.process_sale_idempotent(text,text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,numeric,text,text,jsonb,uuid,text,uuid,uuid,integer)'::regprocedure) INTO w;
 IF cardinality(string_to_array(d,dec))<>2 OR cardinality(string_to_array(d,auth_marker))<>2 OR cardinality(string_to_array(d,success))<>2
 OR cardinality(string_to_array(w,wrapper_lock))<>2 THEN RAISE EXCEPTION 'FISCAL_SALE_SOURCE_DRIFT'; END IF;
 d:=replace(d,dec,dec||chr(10)||'  v_fiscal_day date;');
 d:=replace(d,auth_marker,auth_marker||chr(10)||'  BEGIN v_fiscal_day:=private.fiscal_sale_stage_enter(p_branch_id,p_shift_id,p_payment_method,p_order_id,p_status); EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object(''success'',false,''error'',''FISCAL_SALE_ADMISSION_FAILED'',''detail'',SQLERRM); END;');
 d:=replace(d,success,'PERFORM private.fiscal_sale_stage_touch(p_branch_id,p_shift_id,v_fiscal_day,v_result);'||chr(10)||'  '||success);
 -- Scope prior to the existing request key lock, but the direct leaf alone
 -- records source/touch; receipt replays retain their original semantics.
 w:=replace(w,wrapper_lock,'BEGIN PERFORM private.fiscal_sale_stage_enter(p_branch_id,p_shift_id,p_payment_method,p_order_id,p_status); EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object(''success'',false,''error'',''FISCAL_SALE_ADMISSION_FAILED'',''detail'',SQLERRM); END;'||chr(10)||'  '||wrapper_lock);
 EXECUTE d; EXECUTE w;
END $patch$;
COMMIT;
