-- Canonical fresh purchase admission and exact correction lineage after a
-- prospective receipt. The three existing private purchase modes remain
-- hard-disabled; no receipt creation, deployment or real financial posting.
BEGIN;
CREATE FUNCTION private.fiscal_purchase_legacy_admission(p_branch uuid)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid;
BEGIN
 IF auth.uid() IS NULL OR NOT public.user_may_access_branch(p_branch) OR NOT public.can_permission('purchases.manage') THEN RETURN; END IF;
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 PERFORM private.fiscal_refuse_unbound_stage_after_receipt(v_org,p_branch);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_purchase_legacy_admission(uuid) FROM PUBLIC,anon,authenticated,service_role;
DO $bind$
DECLARE pub_sig constant text:='public.process_purchase(text,uuid,uuid,uuid,numeric,numeric,numeric,numeric,numeric,text,text,text,jsonb)';
 leaf_sig constant text:='private.fiscal_fresh_purchase_leaf(text,uuid,uuid,uuid,numeric,numeric,numeric,numeric,numeric,text,text,text,jsonb)';
 corr_sig constant text:='public.update_purchase_invoice(uuid,uuid,uuid,numeric,numeric,numeric,numeric,numeric,text,text,jsonb)';
 enter_sig constant text:='private.fiscal_purchase_correction_enter(uuid)';
 pub_def text;pub_body text;leaf_def text;leaf_body text;expected_pub text;expected_body text;
 d text;body text;marker constant text:='IF p_items IS NULL OR jsonb_typeof(p_items) <> ''array'' OR jsonb_array_length(p_items) = 0 THEN';
 prefix constant text:='PERFORM private.fiscal_purchase_legacy_admission(p_branch_id);';
 eq constant text:='a.prosrc=b.prosrc';sig text; before_pins jsonb;after_pins jsonb;
 corr_def text;corr_body text;enter_def text;enter_body text;corr_new text;corr_new_body text;enter_new text;enter_new_body text;
 inactive constant text:='IF NOT FOUND OR private.fiscal_stage_ready(v_org) IS NOT TRUE OR private.fiscal_purchase_correction_ready(v_org) IS NOT TRUE THEN RETURN NULL; END IF;';
 call_marker constant text:=$call$v_replacement := public.process_purchase(
    p_invoice_number => v_purchase.invoice_number,
    p_supplier_id => p_supplier_id,
    p_branch_id => v_purchase.branch_id,
    p_warehouse_id => p_warehouse_id,
    p_subtotal => p_subtotal,
    p_discount_amount => COALESCE(p_discount_amount, 0),
    p_tax_amount => COALESCE(p_tax_amount, 0),
    p_total => p_total,
    p_paid_amount => COALESCE(p_paid_amount, 0),
    p_payment_method => p_payment_method,
    p_status => 'completed',
    p_notes => p_notes,
    p_items => p_items
  );$call$;
 new_call text;new_enter text; post_pins jsonb;
BEGIN
 -- Existing independently pinned return/correction chain must be exact before
 -- extending it. The new hashes below derive only from deterministic edits.
 IF NOT private.fiscal_standalone_return_route_source_current() THEN RAISE EXCEPTION 'FISCAL_PURCHASE_PRIOR_ROUTE_SOURCE_DRIFT'; END IF;
 SELECT pg_get_functiondef(p.oid),p.prosrc INTO pub_def,pub_body FROM pg_proc p WHERE p.oid=pub_sig::regprocedure;
 SELECT pg_get_functiondef(p.oid),p.prosrc INTO leaf_def,leaf_body FROM pg_proc p WHERE p.oid=leaf_sig::regprocedure;
 IF pub_body IS DISTINCT FROM leaf_body OR cardinality(string_to_array(pub_body,marker))<>2
 OR position('purchases.manage' IN pub_body)=0 OR position('BRANCH_MISMATCH' IN pub_body)=0
 OR position('BRANCH_MISMATCH' IN pub_body)>position(marker IN pub_body)
 OR NOT EXISTS(SELECT 1 FROM pg_proc a,pg_proc b WHERE a.oid=pub_sig::regprocedure AND b.oid=leaf_sig::regprocedure
  AND a.prosecdef AND b.prosecdef AND a.proconfig IS NOT DISTINCT FROM b.proconfig
  AND pg_get_userbyid(a.proowner)='postgres' AND pg_get_userbyid(b.proowner)='postgres'
  AND (SELECT array_agg(x::text ORDER BY x::text) FROM unnest(a.proacl)x)=ARRAY['authenticated=X/postgres','postgres=X/postgres','service_role=X/postgres']
  AND (SELECT array_agg(x::text ORDER BY x::text) FROM unnest(b.proacl)x)=ARRAY['postgres=X/postgres'])
 THEN RAISE EXCEPTION 'FISCAL_PURCHASE_CANONICAL_PRIOR_SOURCE_DRIFT'; END IF;
 expected_pub:=replace(pub_def,marker,prefix||chr(10)||'    '||marker);
 expected_body:=replace(pub_body,marker,prefix||chr(10)||'    '||marker);
 -- Exact hashes from the already verified input and exact transformed body.
 EXECUTE format($helper$
 CREATE FUNCTION private.fiscal_fresh_purchase_source_current()
 RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $fn$
 SELECT EXISTS(SELECT 1 FROM pg_proc a,pg_proc b WHERE a.oid=%L::regprocedure AND b.oid=%L::regprocedure
  AND md5(pg_get_functiondef(a.oid))=%L AND md5(a.prosrc)=%L AND md5(pg_get_functiondef(b.oid))=%L AND md5(b.prosrc)=%L
  AND a.prosecdef AND b.prosecdef AND a.proconfig IS NOT DISTINCT FROM b.proconfig
  AND pg_get_userbyid(a.proowner)='postgres' AND pg_get_userbyid(b.proowner)='postgres'
  AND (SELECT array_agg(x::text ORDER BY x::text) FROM unnest(a.proacl)x)=ARRAY['authenticated=X/postgres','postgres=X/postgres','service_role=X/postgres']
  AND (SELECT array_agg(x::text ORDER BY x::text) FROM unnest(b.proacl)x)=ARRAY['postgres=X/postgres'])
 $fn$; $helper$,pub_sig,leaf_sig,md5(expected_pub),md5(expected_body),md5(leaf_def),md5(leaf_body));
 EXECUTE expected_pub;
 IF NOT private.fiscal_fresh_purchase_source_current() THEN RAISE EXCEPTION 'FISCAL_PURCHASE_GUARDED_SOURCE_DRIFT'; END IF;
 FOREACH sig IN ARRAY ARRAY['private.fiscal_execute_fresh_purchase(uuid,uuid,date,uuid,uuid,text,uuid,numeric,numeric)',
  'private.fiscal_execute_fresh_cash_purchase(uuid,uuid,date,uuid,uuid,uuid,text,uuid,numeric,numeric)',
  'private.fiscal_execute_fresh_product_purchase(uuid,uuid,date,uuid,uuid,uuid,text,uuid,uuid,numeric,numeric,text)'] LOOP
  d:=pg_get_functiondef(sig::regprocedure);
  IF cardinality(string_to_array(d,eq))<>2 OR position('FISCAL_PURCHASE_CANONICAL_SOURCE_DRIFT' IN d)=0
  THEN RAISE EXCEPTION 'FISCAL_PURCHASE_EXECUTOR_SOURCE_DRIFT'; END IF;
  EXECUTE replace(d,eq,'private.fiscal_fresh_purchase_source_current()');
 END LOOP;

 SELECT pg_get_functiondef(p.oid),p.prosrc INTO corr_def,corr_body FROM pg_proc p WHERE p.oid=corr_sig::regprocedure;
 SELECT pg_get_functiondef(p.oid),p.prosrc INTO enter_def,enter_body FROM pg_proc p WHERE p.oid=enter_sig::regprocedure;
 IF cardinality(string_to_array(corr_body,call_marker))<>2 OR cardinality(string_to_array(enter_body,inactive))<>2
 OR position('v_fiscal_purchase_context:=private.fiscal_purchase_correction_validate' IN corr_body)=0
 OR position('v_fiscal_purchase_context:=private.fiscal_purchase_correction_validate' IN corr_body)>position(call_marker IN corr_body)
 THEN RAISE EXCEPTION 'FISCAL_PURCHASE_CORRECTION_SOURCE_DRIFT'; END IF;
 new_call:='IF v_fiscal_purchase_context IS NOT NULL THEN'||chr(10)||
 '    IF NOT private.fiscal_fresh_purchase_source_current() THEN RAISE EXCEPTION ''FISCAL_PURCHASE_CANONICAL_SOURCE_DRIFT''; END IF;'||chr(10)||
 '    PERFORM private.fiscal_assert_open_date((v_fiscal_purchase_context->>''organization_id'')::uuid,v_purchase.branch_id,v_original_entry_date);'||chr(10)||
 '    '||replace(call_marker,'public.process_purchase(','private.fiscal_fresh_purchase_leaf(')||chr(10)||'  ELSE'||chr(10)||'    '||call_marker||chr(10)||'  END IF;';
 new_enter:=replace(inactive,'RETURN NULL;', $guard$BEGIN PERFORM private.fiscal_purchase_legacy_admission(p_branch); EXCEPTION WHEN raise_exception THEN IF SQLERRM='FISCAL_UNBOUND_WRITER_AFTER_RECEIPT' THEN RAISE EXCEPTION 'FISCAL_PURCHASE_CORRECTION_NOT_READY'; ELSE RAISE; END IF; END; RETURN NULL;$guard$);
 corr_new:=replace(corr_def,call_marker,new_call);corr_new_body:=replace(corr_body,call_marker,new_call);
 enter_new:=replace(enter_def,inactive,new_enter);enter_new_body:=replace(enter_body,inactive,new_enter);
 -- The existing route guard authenticated the complete prior static pin set.
 -- Derive only these two transformed pins; all other metadata stays exact.
 SELECT jsonb_agg(jsonb_build_object('signature',x.signature,'definition_hash',md5(pg_get_functiondef(p.oid)),
  'body_hash',md5(p.prosrc),'acl',(SELECT jsonb_agg(a::text ORDER BY a::text) FROM unnest(COALESCE(p.proacl,acldefault('f',p.proowner))) a),
  'security_definer',p.prosecdef,'settings',p.proconfig) ORDER BY x.signature)
 INTO before_pins FROM unnest(ARRAY[
  'private.fiscal_execute_standalone_return(uuid,uuid,jsonb,text)',enter_sig,
  'private.fiscal_purchase_correction_touch(uuid,uuid,uuid,jsonb)','private.fiscal_purchase_correction_validate(uuid,uuid,text,timestamptz,date,jsonb)',
  'private.fiscal_standalone_return_leaf(uuid,jsonb,text)','public._post_journal_entry(uuid,text,uuid,text,text,jsonb)',
  'public.process_purchase_return(uuid,jsonb,text)',corr_sig]) x(signature) JOIN pg_proc p ON p.oid=x.signature::regprocedure;
 SELECT jsonb_agg(CASE v->>'signature'
  WHEN enter_sig THEN v||jsonb_build_object('definition_hash',md5(enter_new),'body_hash',md5(enter_new_body))
  WHEN corr_sig THEN v||jsonb_build_object('definition_hash',md5(corr_new),'body_hash',md5(corr_new_body))
  ELSE v END ORDER BY v->>'signature') INTO post_pins FROM jsonb_array_elements(before_pins) v;
 EXECUTE format($helper$
 CREATE OR REPLACE FUNCTION private.fiscal_standalone_return_route_source_current()
 RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $fn$
 SELECT (SELECT jsonb_agg(jsonb_build_object('signature',x.signature,'definition_hash',md5(pg_get_functiondef(p.oid)),
  'body_hash',md5(p.prosrc),'acl',(SELECT jsonb_agg(a::text ORDER BY a::text) FROM unnest(COALESCE(p.proacl,acldefault('f',p.proowner))) a),
  'security_definer',p.prosecdef,'settings',p.proconfig) ORDER BY x.signature)
 FROM jsonb_to_recordset(%L::jsonb) x(signature text) JOIN pg_proc p ON p.oid=x.signature::regprocedure)
 IS NOT DISTINCT FROM %L::jsonb
 $fn$; $helper$,post_pins::text,post_pins::text);
 EXECUTE corr_new;EXECUTE enter_new;
 IF NOT private.fiscal_standalone_return_route_source_current() OR NOT private.fiscal_fresh_purchase_source_current()
 THEN RAISE EXCEPTION 'FISCAL_PURCHASE_ROUTE_POST_SOURCE_DRIFT'; END IF;
END $bind$;
REVOKE ALL ON FUNCTION private.fiscal_fresh_purchase_source_current() FROM PUBLIC,anon,authenticated,service_role;
-- Explicit authenticated transport for supported exact single-line cases.
-- No ordinary mixed/taxed/partial invoice is coerced into these modes.
CREATE FUNCTION public.process_fiscal_purchase(p_operation_id uuid,p_branch_id uuid,p_business_date date,p_supplier_id uuid,p_warehouse_id uuid,
 p_treasury_id uuid,p_invoice_number text,p_item_type text,p_item_id uuid,p_unit_id uuid,p_quantity numeric,p_unit_cost numeric,p_payment_method text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE;
BEGIN
 IF auth.uid() IS NULL OR NOT public.can_permission('purchases.manage') THEN RETURN jsonb_build_object('success',false,'error','NOT_ALLOWED'); END IF;
 IF p_branch_id IS NULL OR NOT public.user_may_access_branch(p_branch_id) THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
 SELECT * INTO r FROM private.fiscal_report_receipt_for_branch(p_branch_id);
 IF r.id IS NULL OR NOT private.fiscal_report_receipt_scope_valid(p_branch_id,r.id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_RECEIPT_REQUIRED'); END IF;
 IF p_operation_id IS NULL OR p_business_date IS NULL OR p_business_date<=r.through_date THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PURCHASE_DATE_UNVERIFIED'); END IF;
 IF p_item_type='raw_material' AND p_payment_method='credit' AND p_treasury_id IS NULL AND p_unit_id IS NULL THEN
  RETURN private.fiscal_execute_fresh_purchase(p_operation_id,p_branch_id,p_business_date,p_supplier_id,p_warehouse_id,p_invoice_number,p_item_id,p_quantity,p_unit_cost);
 ELSIF p_item_type='raw_material' AND p_payment_method='cash' AND p_treasury_id IS NOT NULL AND p_unit_id IS NULL THEN
  RETURN private.fiscal_execute_fresh_cash_purchase(p_operation_id,p_branch_id,p_business_date,p_supplier_id,p_warehouse_id,p_treasury_id,p_invoice_number,p_item_id,p_quantity,p_unit_cost);
 ELSIF p_item_type='product' AND p_payment_method IN('cash','credit') AND p_unit_id IS NOT NULL
 AND (p_payment_method='cash') IS NOT DISTINCT FROM (p_treasury_id IS NOT NULL) THEN
  RETURN private.fiscal_execute_fresh_product_purchase(p_operation_id,p_branch_id,p_business_date,p_supplier_id,p_warehouse_id,p_treasury_id,p_invoice_number,p_item_id,p_unit_id,p_quantity,p_unit_cost,p_payment_method);
 END IF;
 RETURN jsonb_build_object('success',false,'error','FISCAL_PURCHASE_INPUT_UNSUPPORTED');
END; $$;
REVOKE ALL ON FUNCTION public.process_fiscal_purchase(uuid,uuid,date,uuid,uuid,uuid,text,text,uuid,uuid,numeric,numeric,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.process_fiscal_purchase(uuid,uuid,date,uuid,uuid,uuid,text,text,uuid,uuid,numeric,numeric,text) TO authenticated;
COMMIT;
