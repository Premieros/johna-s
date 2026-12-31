-- Inactive trusted routing split; 053300 correction guard + 055700 leaf
-- + 056700 admission. No public signature/grant change or activation.
BEGIN;
CREATE FUNCTION private.fiscal_standalone_return_routing_active(p_branch uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT COALESCE((SELECT private.fiscal_stage_ready(b.organization_id)
   AND private.fiscal_standalone_return_ready(b.organization_id) FROM public.branches b WHERE b.id=p_branch),false)
$$;
-- Active pre-receipt legacy writer remains a legitimate old-period
-- operation, serialized and revisioned. Active post-receipt no-ID direct
-- route refuses. Inactive path returns NULL and does not lock or write.
CREATE FUNCTION private.fiscal_standalone_return_legacy_enter(p_purchase uuid,p_branch uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE org uuid; actor uuid:=auth.uid(); locked jsonb; work_date date; p public.purchases%ROWTYPE;
 source_hash text; item_hash text; prior_j jsonb; prior_l jsonb;
BEGIN
 IF NOT private.fiscal_standalone_return_routing_active(p_branch) THEN RETURN NULL; END IF;
 IF NOT private.fiscal_standalone_return_route_source_current()
 THEN RAISE EXCEPTION 'FISCAL_RETURN_CANONICAL_SOURCE_DRIFT'; END IF;
 SELECT b.organization_id INTO org FROM public.branches b JOIN public.organizations o ON o.id=b.organization_id
 WHERE b.id=p_branch AND b.is_active AND o.is_active;
 IF NOT FOUND OR actor IS NULL OR NOT EXISTS(SELECT 1 FROM public.users u WHERE u.id=actor AND u.is_active)
 OR NOT public.user_may_access_branch(p_branch) OR NOT public.can_permission('purchases.manage')
 THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 locked:=private.fiscal_scope_revisions(org,ARRAY[p_branch]);
 IF locked IS NULL OR NOT private.fiscal_standalone_return_routing_active(p_branch)
 THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 IF EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt r WHERE r.organization_id=org)
 THEN RETURN jsonb_build_object('blocked',true); END IF;
 PERFORM 1 FROM public.branch_settings WHERE branch_id=p_branch FOR SHARE;
 PERFORM 1 FROM public.business_day_state WHERE branch_id=p_branch FOR SHARE;
 work_date:=private.fiscal_stage_current_fixed_date(org,p_branch);
 IF work_date IS NULL OR work_date IS DISTINCT FROM CURRENT_DATE
 THEN RAISE EXCEPTION 'FISCAL_RETURN_DATE_UNVERIFIED'; END IF;
 PERFORM private.fiscal_assert_open_date(org,p_branch,work_date);
 SELECT * INTO p FROM public.purchases WHERE id=p_purchase FOR UPDATE;
 IF NOT FOUND OR p.branch_id IS DISTINCT FROM p_branch OR p.status IS DISTINCT FROM 'completed'
 OR NOT public.user_may_access_branch(p_branch) OR NOT public.can_permission('purchases.manage')
 THEN RAISE EXCEPTION 'FISCAL_RETURN_SOURCE_CHANGED'; END IF;
 PERFORM 1 FROM public.purchase_items i WHERE i.purchase_id=p_purchase ORDER BY i.id FOR UPDATE OF i;
 source_hash:=md5(to_jsonb(p)::text);
 SELECT md5(COALESCE(jsonb_agg(to_jsonb(i) ORDER BY i.id),'[]'::jsonb)::text)
 INTO item_hash FROM public.purchase_items i WHERE i.purchase_id=p_purchase;
 SELECT COALESCE(jsonb_agg(j.id::text ORDER BY j.id),'[]'::jsonb) INTO prior_j FROM public.journal_entries j
 WHERE j.branch_id=p_branch AND j.reference_type='purchase_return' AND j.reference_number=p.invoice_number;
 SELECT COALESCE(jsonb_agg(l.id::text ORDER BY l.id),'[]'::jsonb) INTO prior_l FROM public.inventory_ledger l
 WHERE l.branch_id=p_branch AND l.reference_type='purchase_return' AND l.reference_id=p_purchase;
 RETURN jsonb_build_object('blocked',false,'organization_id',org,'branch_id',p_branch,'purchase_id',p_purchase,
  'work_date',work_date,'revision',locked->p_branch::text,'invoice',p.invoice_number,
  'source_hash',source_hash,'item_hash',item_hash,'prior_journal_ids',prior_j,'prior_ledger_ids',prior_l);
END;
$$;
CREATE FUNCTION private.fiscal_standalone_return_legacy_touch(p_purchase uuid,p_amount numeric,p_scope jsonb)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE org uuid; branch uuid; work_date date; revision bigint; p public.purchases%ROWTYPE;
 source_hash text; item_hash text; new_j integer; bad_j integer; new_l integer; affected integer;
BEGIN
 IF p_scope IS NULL THEN RETURN; END IF;
 IF p_scope->>'blocked' IS DISTINCT FROM 'false' OR (p_scope->>'purchase_id')::uuid IS DISTINCT FROM p_purchase
 THEN RAISE EXCEPTION 'FISCAL_RETURN_SOURCE_CHANGED'; END IF;
 org:=(p_scope->>'organization_id')::uuid;branch:=(p_scope->>'branch_id')::uuid;
 work_date:=(p_scope->>'work_date')::date;revision:=(p_scope->>'revision')::bigint;
 IF NOT private.fiscal_standalone_return_route_source_current()
 OR EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt r WHERE r.organization_id=org)
 OR private.fiscal_stage_current_fixed_date(org,branch) IS DISTINCT FROM work_date
 OR work_date IS DISTINCT FROM CURRENT_DATE OR p_amount IS NULL OR p_amount<0
 THEN RAISE EXCEPTION 'FISCAL_RETURN_DATE_UNVERIFIED'; END IF;
 PERFORM private.fiscal_assert_open_date(org,branch,work_date);
 SELECT * INTO p FROM public.purchases WHERE id=p_purchase AND branch_id=branch;
 IF NOT FOUND OR p.invoice_number IS DISTINCT FROM p_scope->>'invoice'
 THEN RAISE EXCEPTION 'FISCAL_RETURN_SOURCE_CHANGED'; END IF;
 source_hash:=md5(to_jsonb(p)::text);
 SELECT md5(COALESCE(jsonb_agg(to_jsonb(i) ORDER BY i.id),'[]'::jsonb)::text)
 INTO item_hash FROM public.purchase_items i WHERE i.purchase_id=p_purchase;
 SELECT count(*),count(*) FILTER(WHERE j.entry_date IS DISTINCT FROM work_date)
 INTO new_j,bad_j FROM public.journal_entries j WHERE j.branch_id=branch AND j.reference_type='purchase_return'
 AND j.reference_number=p.invoice_number AND NOT p_scope->'prior_journal_ids' ? j.id::text;
 SELECT count(*) INTO new_l FROM public.inventory_ledger l WHERE l.branch_id=branch AND l.reference_type='purchase_return'
 AND l.reference_id=p_purchase AND NOT p_scope->'prior_ledger_ids' ? l.id::text;
 IF source_hash IS NOT DISTINCT FROM p_scope->>'source_hash' AND item_hash IS NOT DISTINCT FROM p_scope->>'item_hash' THEN
  IF new_j<>0 OR new_l<>0 OR p_amount<>0 THEN RAISE EXCEPTION 'FISCAL_RETURN_SOURCE_EFFECT_UNKNOWN'; END IF;
  RETURN;
 END IF;
 IF bad_j<>0 OR (p_amount>0 AND new_j<>1) OR (p_amount=0 AND (new_j<>0 OR new_l=0))
 THEN RAISE EXCEPTION 'FISCAL_RETURN_SOURCE_EFFECT_UNKNOWN'; END IF;
 UPDATE private.fiscal_period_registry r SET evidence_revision=evidence_revision+1
 WHERE r.organization_id=org AND r.branch_id=branch AND r.evidence_revision=revision;
 GET DIAGNOSTICS affected=ROW_COUNT;
 IF affected<>1 THEN RAISE EXCEPTION 'FISCAL_RETURN_REVISION_CHANGED'; END IF;
END;
$$;
REVOKE ALL ON FUNCTION private.fiscal_standalone_return_routing_active(uuid),
 private.fiscal_standalone_return_legacy_enter(uuid,uuid),private.fiscal_standalone_return_legacy_touch(uuid,numeric,jsonb)
 FROM PUBLIC,anon,authenticated,service_role;

-- Exact verified clean replay pins are substituted from the independent
-- native metadata proof. Before hashes are static, not derived at install.
DO $bind$
DECLARE pins constant jsonb:=$pins$[{"signature":"private.fiscal_execute_standalone_return(uuid,uuid,jsonb,text)","definition_hash":"6c67cd2f18fb1a6e11b9bbc33af9e60f","body_hash":"1b4cfda6984134f3c58126f0e927a4c3","acl":["postgres=X/postgres"],"security_definer":false,"settings":["search_path=pg_catalog"]},{"signature":"private.fiscal_purchase_correction_enter(uuid)","definition_hash":"c161b4cd24c5678121da6b8270b6530b","body_hash":"048e699798403bee0b0b206d4d4bf2d9","acl":["postgres=X/postgres"],"security_definer":false,"settings":["search_path=pg_catalog"]},{"signature":"private.fiscal_purchase_correction_touch(uuid,uuid,uuid,jsonb)","definition_hash":"2a04bb9c6372335b56e1b6ec5a7c6a41","body_hash":"6590e5289137bd0519d28a9189a37cfc","acl":["postgres=X/postgres"],"security_definer":false,"settings":["search_path=pg_catalog"]},{"signature":"private.fiscal_purchase_correction_validate(uuid,uuid,text,timestamptz,date,jsonb)","definition_hash":"bd5d4f91f754867e873661858ed38bea","body_hash":"3ec58b1e570e416baa93be144f66de1a","acl":["postgres=X/postgres"],"security_definer":false,"settings":["search_path=pg_catalog"]},{"signature":"private.fiscal_standalone_return_leaf(uuid,jsonb,text)","definition_hash":"0b17abba231d69be106b6c255c189565","body_hash":"4efd2bf4885474ec3cb05da76108d750","acl":["postgres=X/postgres"],"security_definer":true,"settings":["search_path=public, pg_temp"]},{"signature":"public._post_journal_entry(uuid,text,uuid,text,text,jsonb)","definition_hash":"da0419bcbf9269dc28007b5b533c539c","body_hash":"f21930d12aa62484a94f45e87f25c5f3","acl":["postgres=X/postgres","service_role=X/postgres"],"security_definer":true,"settings":["search_path=public"]},{"signature":"public.process_purchase_return(uuid,jsonb,text)","definition_hash":"dfe012a6a4703a2d593ac5594c83df9f","body_hash":"4efd2bf4885474ec3cb05da76108d750","acl":["authenticated=X/postgres","postgres=X/postgres","service_role=X/postgres"],"security_definer":true,"settings":["search_path=public, pg_temp"]},{"signature":"public.update_purchase_invoice(uuid,uuid,uuid,numeric,numeric,numeric,numeric,numeric,text,text,jsonb)","definition_hash":"7875c5a906b0e8059dc8eb29fce3ce90","body_hash":"3c515f899e67eaf41ac2d08409f07f56","acl":["authenticated=X/postgres","postgres=X/postgres","service_role=X/postgres"],"security_definer":true,"settings":["search_path=public, pg_temp"]}]$pins$::jsonb;
 found jsonb; d text; body text; pub_def text; pub_body text; correction_def text; correction_body text; exec_def text; exec_body text; 
 pub_sig constant text:='public.process_purchase_return(uuid,jsonb,text)';
 correction_sig constant text:='public.update_purchase_invoice(uuid,uuid,uuid,numeric,numeric,numeric,numeric,numeric,text,text,jsonb)';
 exec_sig constant text:='private.fiscal_execute_standalone_return(uuid,uuid,jsonb,text)';
 decl constant text:='v_purchase record;';
 marker constant text:='    -- ===== VALIDATION PHASE =====';
 success_marker constant text:=$m$RETURN jsonb_build_object('success', true, 'purchase_id', p_purchase_id,$m$;
 fail_marker constant text:='RETURN v_res;';
 fail_count integer;
 guard constant text:=$m$    v_fiscal_legacy_scope:=private.fiscal_standalone_return_legacy_enter(v_purchase.id,v_purchase.branch_id);
    IF v_fiscal_legacy_scope->>'blocked'='true' THEN
      RETURN jsonb_build_object('success',false,'error','FISCAL_RETURN_OPERATION_ID_REQUIRED');
    END IF;
    IF v_fiscal_legacy_scope IS NOT NULL THEN
      SELECT id, branch_id, warehouse_id, status, total, paid_amount, supplier_id, invoice_number
       INTO v_purchase FROM public.purchases WHERE id=p_purchase_id;
    END IF;
$m$;
 fail_guard constant text:=$m$IF v_fiscal_legacy_scope IS NOT NULL THEN RAISE EXCEPTION 'FISCAL_LEGACY_RETURN_FAILED:%',COALESCE(v_res->>'error','UNKNOWN'); END IF;
          $m$;
 correction_call constant text:=$m$v_return := public.process_purchase_return(
    p_purchase_id => p_purchase_id,
    p_items => NULL,
    p_reason => 'Purchase invoice corrected'
  );$m$;
 correction_replace constant text:=$m$IF private.fiscal_standalone_return_routing_active(v_purchase.branch_id) THEN
    IF v_fiscal_purchase_context IS NULL
      OR (v_fiscal_purchase_context->>'branch_id')::uuid IS DISTINCT FROM v_purchase.branch_id
      OR (v_fiscal_purchase_context->>'entry_date')::date IS DISTINCT FROM v_original_entry_date
      OR NOT private.fiscal_standalone_return_route_source_current()
    THEN RAISE EXCEPTION 'FISCAL_PURCHASE_CORRECTION_NOT_READY'; END IF;
    PERFORM private.fiscal_assert_open_date((v_fiscal_purchase_context->>'organization_id')::uuid,v_purchase.branch_id,v_original_entry_date);
    v_return:=private.fiscal_standalone_return_leaf(p_purchase_id,NULL,'Purchase invoice corrected');
  ELSE
    $m$;
 exec_source constant text:=$m$IF NOT EXISTS(SELECT 1 FROM pg_proc a,pg_proc b
   WHERE a.oid='public.process_purchase_return(uuid,jsonb,text)'::regprocedure
    AND b.oid='private.fiscal_standalone_return_leaf(uuid,jsonb,text)'::regprocedure
    AND a.prosrc=b.prosrc AND a.prosecdef=b.prosecdef AND a.proconfig IS NOT DISTINCT FROM b.proconfig)
 OR position('CURRENT_DATE' IN pg_get_functiondef('public._post_journal_entry(uuid,text,uuid,text,text,jsonb)'::regprocedure))=0
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RETURN_CANONICAL_SOURCE_DRIFT'); END IF;$m$;
 exec_replace constant text:=$m$IF NOT private.fiscal_standalone_return_route_source_current()
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RETURN_CANONICAL_SOURCE_DRIFT'); END IF;$m$;
 after_pins jsonb;
BEGIN
 SELECT jsonb_agg(jsonb_build_object('signature',x.signature,'definition_hash',md5(pg_get_functiondef(p.oid)),
  'body_hash',md5(p.prosrc),'acl',(SELECT jsonb_agg(a::text ORDER BY a::text) FROM unnest(COALESCE(p.proacl,acldefault('f',p.proowner))) a),
  'security_definer',p.prosecdef,'settings',p.proconfig) ORDER BY x.signature)
 INTO found FROM jsonb_to_recordset(pins) x(signature text) JOIN pg_proc p ON p.oid=x.signature::regprocedure;
 IF found IS DISTINCT FROM pins THEN RAISE EXCEPTION 'fiscal return routing clean source or ACL drift'; END IF;
 SELECT pg_get_functiondef(p.oid),p.prosrc INTO d,body FROM pg_proc p WHERE p.oid=pub_sig::regprocedure;
 IF (length(body)-length(replace(body,decl,'')))/length(decl)<>1
 OR (length(body)-length(replace(body,marker,'')))/length(marker)<>1
 OR (length(body)-length(replace(body,success_marker,'')))/length(success_marker)<>1
 OR position('BRANCH_MISMATCH' IN body)=0 OR position('BRANCH_MISMATCH' IN body)>position(marker IN body)
 THEN RAISE EXCEPTION 'fiscal return routing public source marker drift'; END IF;
 fail_count:=(length(body)-length(replace(body,fail_marker,'')))/length(fail_marker);
 IF fail_count NOT IN(0,2) OR position('-- ===== RETURN + RESTOCK-OUT PHASE =====' IN body)=0
 OR regexp_count(substring(body from position('-- ===== RETURN + RESTOCK-OUT PHASE =====' IN body)), '(?n)^[[:blank:]]*RETURN[[:blank:]]+')<>fail_count+2
 THEN RAISE EXCEPTION 'fiscal return routing failure marker drift'; END IF;
 pub_def:=replace(replace(replace(replace(d,decl,decl||chr(10)||'  v_fiscal_legacy_scope jsonb;'),marker,guard||marker),
  fail_marker,fail_guard||fail_marker),success_marker,'PERFORM private.fiscal_standalone_return_legacy_touch(p_purchase_id,v_return_total,v_fiscal_legacy_scope);'||chr(10)||'    '||success_marker);
 pub_body:=replace(replace(replace(replace(body,decl,decl||chr(10)||'  v_fiscal_legacy_scope jsonb;'),marker,guard||marker),
  fail_marker,fail_guard||fail_marker),success_marker,'PERFORM private.fiscal_standalone_return_legacy_touch(p_purchase_id,v_return_total,v_fiscal_legacy_scope);'||chr(10)||'    '||success_marker);
 SELECT pg_get_functiondef(p.oid),p.prosrc INTO d,body FROM pg_proc p WHERE p.oid=correction_sig::regprocedure;
 IF (length(body)-length(replace(body,correction_call,'')))/length(correction_call)<>1
 OR position('v_fiscal_purchase_context:=private.fiscal_purchase_correction_validate' IN body)=0
 OR position('v_fiscal_purchase_context:=private.fiscal_purchase_correction_validate' IN body)>position(correction_call IN body)
 THEN RAISE EXCEPTION 'fiscal return routing trusted correction source drift'; END IF;
 correction_def:=replace(d,correction_call,correction_replace||correction_call||chr(10)||'  END IF;');
 correction_body:=replace(body,correction_call,correction_replace||correction_call||chr(10)||'  END IF;');
 SELECT pg_get_functiondef(p.oid),p.prosrc INTO d,body FROM pg_proc p WHERE p.oid=exec_sig::regprocedure;
 IF (length(body)-length(replace(body,exec_source,'')))/length(exec_source)<>1
 THEN RAISE EXCEPTION 'fiscal return routing private executor source drift'; END IF;
 exec_def:=replace(d,exec_source,exec_replace);exec_body:=replace(body,exec_source,exec_replace);
 -- Derive deterministic post-transform hashes from the exact pinned inputs,
 -- before executing the DDL; never accept arbitrary post-install self-hashes.
 SELECT jsonb_agg(CASE v->>'signature'
  WHEN pub_sig THEN v||jsonb_build_object('definition_hash',md5(pub_def),'body_hash',md5(pub_body))
  WHEN correction_sig THEN v||jsonb_build_object('definition_hash',md5(correction_def),'body_hash',md5(correction_body))
  WHEN exec_sig THEN v||jsonb_build_object('definition_hash',md5(exec_def),'body_hash',md5(exec_body))
  ELSE v END ORDER BY v->>'signature') INTO after_pins FROM jsonb_array_elements(pins) v;
 EXECUTE format($helper$
 CREATE FUNCTION private.fiscal_standalone_return_route_source_current()
 RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $fn$
  SELECT (SELECT jsonb_agg(jsonb_build_object('signature',x.signature,'definition_hash',md5(pg_get_functiondef(p.oid)),
    'body_hash',md5(p.prosrc),'acl',(SELECT jsonb_agg(a::text ORDER BY a::text) FROM unnest(COALESCE(p.proacl,acldefault('f',p.proowner))) a),
    'security_definer',p.prosecdef,'settings',p.proconfig) ORDER BY x.signature)
   FROM jsonb_to_recordset(%L::jsonb) x(signature text) JOIN pg_proc p ON p.oid=x.signature::regprocedure)
    IS NOT DISTINCT FROM %L::jsonb
 $fn$; $helper$,after_pins::text,after_pins::text);
 EXECUTE pub_def;EXECUTE correction_def;EXECUTE exec_def;
 IF NOT private.fiscal_standalone_return_route_source_current() THEN RAISE EXCEPTION 'fiscal return routing post-transform source or ACL mismatch'; END IF;
END $bind$;
REVOKE ALL ON FUNCTION private.fiscal_standalone_return_route_source_current() FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
