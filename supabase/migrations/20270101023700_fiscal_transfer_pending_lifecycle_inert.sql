-- Dated pending-transfer revision/rejection, preserving the original request
-- and every exact immutable source revision. No activation or live mutation.
BEGIN;
CREATE TABLE private.fiscal_transfer_pending_intent(
 operation_id uuid PRIMARY KEY,request_operation_id uuid NOT NULL REFERENCES private.fiscal_transfer_request_intent(operation_id),
 receipt_id uuid NOT NULL REFERENCES private.fiscal_prospective_receipt(id),branch_id uuid NOT NULL REFERENCES public.branches(id),
 actor_id uuid NOT NULL REFERENCES public.users(id),work_date date NOT NULL,action text NOT NULL CHECK(action IN('revise','reject')),
 request jsonb NOT NULL,before_header_digest text NOT NULL,before_items_digest text NOT NULL,
 after_header_digest text NOT NULL,after_items_digest text NOT NULL,result jsonb NOT NULL,committed_revision bigint NOT NULL,
 UNIQUE(request_operation_id,committed_revision)
);
ALTER TABLE private.fiscal_transfer_pending_intent ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_transfer_pending_intent FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_transfer_pending_intent_immutable BEFORE UPDATE OR DELETE ON private.fiscal_transfer_pending_intent FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE FUNCTION private.fiscal_transfer_pending_header_digest(p_transfer uuid) RETURNS text
 LANGUAGE sql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$SELECT md5(to_jsonb(h)::text) FROM public.warehouse_transfers h WHERE id=p_transfer$$;
REVOKE ALL ON FUNCTION private.fiscal_transfer_pending_header_digest(uuid) FROM PUBLIC,anon,authenticated,service_role;
DO $clone$
DECLARE r record;d text;ld text;body text;guard constant text:='  BEGIN PERFORM private.fiscal_refuse_unbound_transfer_pending(p_transfer_id); EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object(''success'',false,''error'',SQLERRM); END;'||chr(10);
 pins jsonb:='[]'::jsonb;
BEGIN
 FOR r IN SELECT * FROM (VALUES
 ('public.revise_pending_warehouse_transfer(uuid,jsonb,jsonb)','private.fiscal_transfer_pending_revise_leaf(uuid,jsonb,jsonb)','public.revise_pending_warehouse_transfer(','private.fiscal_transfer_pending_revise_leaf('),
 ('public.reject_warehouse_transfer(uuid,text)','private.fiscal_transfer_pending_reject_leaf(uuid,text)','public.reject_warehouse_transfer(','private.fiscal_transfer_pending_reject_leaf(')
 ) x(sig,leaf,prefix,leaf_prefix) LOOP
  SELECT pg_get_functiondef(p.oid),p.prosrc INTO d,body FROM pg_proc p WHERE p.oid=r.sig::regprocedure AND p.prosecdef AND pg_get_userbyid(p.proowner)='postgres'
  AND (SELECT array_agg(x::text ORDER BY x::text) FROM unnest(p.proacl)x)=ARRAY['authenticated=X/postgres','postgres=X/postgres','service_role=X/postgres'];
  IF NOT FOUND OR cardinality(string_to_array(body,guard))<>2 OR position('inventory.transfer.approve' IN body)=0 THEN RAISE EXCEPTION 'FISCAL_TRANSFER_PENDING_SOURCE_DRIFT'; END IF;
  ld:=replace(replace(d,guard,''),r.prefix,r.leaf_prefix);
  EXECUTE ld;EXECUTE 'REVOKE ALL ON FUNCTION '||r.leaf||' FROM PUBLIC,anon,authenticated,service_role';
  pins:=pins||jsonb_build_array(jsonb_build_object('sig',r.sig,'definition',md5(d),'body',md5(body),'leaf',r.leaf,'leaf_definition',md5(ld),'leaf_body',md5(replace(body,guard,''))));
 END LOOP;
 EXECUTE format($helper$CREATE FUNCTION private.fiscal_transfer_pending_sources_current() RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $fn$
 SELECT NOT EXISTS(SELECT 1 FROM jsonb_array_elements(%L::jsonb) x LEFT JOIN pg_proc a ON a.oid=to_regprocedure(x->>'sig') LEFT JOIN pg_proc b ON b.oid=to_regprocedure(x->>'leaf')
 WHERE a.oid IS NULL OR b.oid IS NULL OR md5(pg_get_functiondef(a.oid)) IS DISTINCT FROM x->>'definition' OR md5(a.prosrc) IS DISTINCT FROM x->>'body'
 OR md5(pg_get_functiondef(b.oid)) IS DISTINCT FROM x->>'leaf_definition' OR md5(b.prosrc) IS DISTINCT FROM x->>'leaf_body'
 OR NOT a.prosecdef OR NOT b.prosecdef OR a.proconfig IS DISTINCT FROM b.proconfig
 OR pg_get_userbyid(a.proowner)<>'postgres' OR pg_get_userbyid(b.proowner)<>'postgres'
 OR (SELECT array_agg(y::text ORDER BY y::text) FROM unnest(a.proacl)y) IS DISTINCT FROM ARRAY['authenticated=X/postgres','postgres=X/postgres','service_role=X/postgres']
 OR (SELECT array_agg(y::text ORDER BY y::text) FROM unnest(b.proacl)y) IS DISTINCT FROM ARRAY['postgres=X/postgres'])
 $fn$;$helper$,pins::text);
 IF NOT private.fiscal_transfer_pending_sources_current() THEN RAISE EXCEPTION 'FISCAL_TRANSFER_PENDING_SOURCE_DRIFT'; END IF;
END $clone$;
REVOKE ALL ON FUNCTION private.fiscal_transfer_pending_sources_current() FROM PUBLIC,anon,authenticated,service_role;

-- Approval must follow the complete recorded revision chain, not simply
-- the initial request digest or the last mutable pending row.
CREATE OR REPLACE FUNCTION private.fiscal_assert_transfer_request_intent_current(p_transfer uuid,p_branch uuid,p_org uuid,p_day date)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE;i private.fiscal_transfer_request_intent%ROWTYPE;a private.fiscal_transfer_pending_intent%ROWTYPE;
 hd text;ln text;rev bigint;
BEGIN
 SELECT * INTO r FROM private.fiscal_prospective_receipt WHERE organization_id=p_org;
 IF NOT FOUND THEN RETURN; END IF;
 SELECT * INTO i FROM private.fiscal_transfer_request_intent WHERE transfer_id=p_transfer AND branch_id=p_branch AND organization_id=p_org AND receipt_id=r.id AND work_date=p_day;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_TRANSFER_REQUEST_INTENT_REQUIRED'; END IF;
 hd:=i.header_digest;ln:=i.items_digest;rev:=i.committed_revision;
 FOR a IN SELECT * FROM private.fiscal_transfer_pending_intent WHERE request_operation_id=i.operation_id ORDER BY committed_revision LOOP
  IF a.receipt_id<>r.id OR a.branch_id<>p_branch OR a.work_date<>p_day OR a.action<>'revise' OR a.committed_revision<=rev
  OR a.before_header_digest IS DISTINCT FROM hd OR a.before_items_digest IS DISTINCT FROM ln
  THEN RAISE EXCEPTION 'FISCAL_TRANSFER_REQUEST_REVISION_CHAIN_UNVERIFIED'; END IF;
  hd:=a.after_header_digest;ln:=a.after_items_digest;rev:=a.committed_revision;
 END LOOP;
 IF private.fiscal_transfer_request_header_digest(p_transfer) IS DISTINCT FROM hd OR private.fiscal_transfer_request_items_digest(p_transfer) IS DISTINCT FROM ln
 THEN RAISE EXCEPTION 'FISCAL_TRANSFER_REQUEST_SOURCE_CHANGED'; END IF;
END; $$;

CREATE FUNCTION public.get_fiscal_transfer_pending_state(p_transfer_id uuid,p_action text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE h public.warehouse_transfers%ROWTYPE;r private.fiscal_prospective_receipt%ROWTYPE;t private.fiscal_prospective_receipt%ROWTYPE;v_day date;
BEGIN
 IF auth.uid() IS NULL OR NOT (public.is_pos_admin() OR public.can_permission('inventory.transfer.approve')) THEN RETURN jsonb_build_object('success',false,'error','NOT_ALLOWED'); END IF;
 SELECT * INTO h FROM public.warehouse_transfers WHERE id=p_transfer_id AND public.user_may_access_branch(branch_id) AND public.user_may_access_branch(COALESCE(to_branch_id,branch_id));
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','TRANSFER_NOT_FOUND'); END IF;
 SELECT * INTO r FROM private.fiscal_report_receipt_for_branch(h.branch_id);
 SELECT * INTO t FROM private.fiscal_report_receipt_for_branch(COALESCE(h.to_branch_id,h.branch_id));
 IF r.id IS NULL AND t.id IS NULL THEN RETURN jsonb_build_object('success',true,'mode','legacy'); END IF;
 IF r.id IS NULL OR r.id IS DISTINCT FROM t.id OR h.branch_id IS DISTINCT FROM COALESCE(h.to_branch_id,h.branch_id)
 OR NOT private.fiscal_report_receipt_scope_valid(h.branch_id,r.id) OR p_action NOT IN('revise','reject')
 THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_TRANSFER_REQUEST_SCOPE_UNSUPPORTED'); END IF;
 v_day:=private.fiscal_stage_current_fixed_date(r.organization_id,h.branch_id);
 IF v_day IS NULL OR v_day<=r.through_date THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_TRANSFER_REQUEST_DATE_UNKNOWN'); END IF;
 -- Rejection is a non-posting terminal decision but remains unavailable
 -- until the complete staged receipt admission is enabled.
 IF private.fiscal_stage_ready(r.organization_id) IS NOT TRUE OR private.fiscal_any_transfer_approval_ready(r.organization_id) IS NOT TRUE
 THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_TRANSFER_REQUEST_NOT_READY'); END IF;
 RETURN jsonb_build_object('success',true,'mode','fiscal','ready',true,'business_date',v_day);
END; $$;

CREATE FUNCTION public.process_fiscal_transfer_pending_action(p_operation_id uuid,p_transfer_id uuid,p_business_date date,p_action text,p_original_items jsonb,p_items jsonb,p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE h public.warehouse_transfers%ROWTYPE;r private.fiscal_prospective_receipt%ROWTYPE;i private.fiscal_transfer_request_intent%ROWTYPE;
 a private.fiscal_transfer_pending_intent%ROWTYPE;req jsonb;state jsonb;v_day date;v_begin timestamptz;v_end timestamptz;ctx jsonb;v_result jsonb;proof jsonb;rev bigint;
 bh text;bi text;ah text;ai text;
BEGIN
 IF auth.uid() IS NULL OR NOT(public.is_pos_admin() OR public.can_permission('inventory.transfer.approve')) THEN RETURN jsonb_build_object('success',false,'error','NOT_ALLOWED'); END IF;
 IF p_operation_id IS NULL OR p_transfer_id IS NULL OR p_business_date IS NULL OR p_action IS NULL OR p_action NOT IN('revise','reject')
 OR octet_length(COALESCE(p_original_items::text,''))>8192 OR octet_length(COALESCE(p_items::text,''))>8192 OR octet_length(COALESCE(p_reason,''))>4096
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_REQUEST_INPUT_INVALID'); END IF;
 SELECT * INTO h FROM public.warehouse_transfers WHERE id=p_transfer_id AND public.user_may_access_branch(branch_id) AND public.user_may_access_branch(COALESCE(to_branch_id,branch_id));
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','TRANSFER_NOT_FOUND'); END IF;
 SELECT * INTO r FROM private.fiscal_report_receipt_for_branch(h.branch_id);
 IF r.id IS NULL OR NOT private.fiscal_report_receipt_scope_valid(h.branch_id,r.id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_RECEIPT_REQUIRED'); END IF;
 req:=jsonb_build_object('transfer_id',p_transfer_id,'original_items',p_original_items,'items',p_items,'reason',p_reason);
 PERFORM pg_advisory_xact_lock(hashtextextended('fiscal-transfer-pending:'||p_operation_id::text,0));
 SELECT * INTO a FROM private.fiscal_transfer_pending_intent WHERE operation_id=p_operation_id;
 IF FOUND THEN
  IF a.receipt_id<>r.id OR a.branch_id<>h.branch_id OR a.actor_id<>auth.uid() OR a.work_date<>p_business_date OR a.action<>p_action OR a.request<>req
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_REQUEST_OPERATION_CONFLICT'); END IF;
  RETURN a.result||jsonb_build_object('replay',true);
 END IF;
 PERFORM 1 FROM private.fiscal_period_registry WHERE organization_id=r.organization_id AND branch_id=h.branch_id FOR UPDATE;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REGISTRY_REQUIRED'); END IF;
 PERFORM 1 FROM public.branch_settings WHERE branch_id=h.branch_id FOR SHARE;
 PERFORM 1 FROM public.business_day_state WHERE branch_id=h.branch_id FOR SHARE;
 SELECT * INTO STRICT h FROM public.warehouse_transfers WHERE id=p_transfer_id FOR UPDATE;
 IF h.status<>'pending' THEN RETURN jsonb_build_object('success',false,'error','INVALID_STATUS'); END IF;
 state:=public.get_fiscal_transfer_pending_state(p_transfer_id,p_action);
 IF state->>'success' IS DISTINCT FROM 'true' OR state->>'ready' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error',COALESCE(state->>'error','FISCAL_TRANSFER_REQUEST_NOT_READY')); END IF;
 v_day:=(state->>'business_date')::date;
 IF v_day IS DISTINCT FROM p_business_date OR v_day<=r.through_date THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_REQUEST_DATE_UNKNOWN'); END IF;
 PERFORM private.fiscal_assert_open_date(r.organization_id,h.branch_id,v_day);
 PERFORM private.fiscal_assert_transfer_request_intent_current(p_transfer_id,h.branch_id,r.organization_id,v_day);
 IF NOT private.fiscal_transfer_pending_sources_current() THEN RAISE EXCEPTION 'FISCAL_TRANSFER_PENDING_SOURCE_DRIFT'; END IF;
 SELECT * INTO STRICT i FROM private.fiscal_transfer_request_intent WHERE transfer_id=p_transfer_id;
 bh:=private.fiscal_transfer_request_header_digest(p_transfer_id);bi:=private.fiscal_transfer_request_items_digest(p_transfer_id);
 IF p_action='revise' THEN
  IF p_reason IS NOT NULL OR jsonb_typeof(p_original_items) IS DISTINCT FROM 'array' OR jsonb_typeof(p_items) IS DISTINCT FROM 'array'
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_REQUEST_INPUT_INVALID'); END IF;
  IF jsonb_array_length(p_original_items)<>1 OR jsonb_array_length(p_items)<>1 OR private.fiscal_raw_transfer_ready(r.organization_id) IS NOT TRUE
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_REQUEST_SCOPE_UNSUPPORTED'); END IF;
  v_result:=private.fiscal_transfer_pending_revise_leaf(p_transfer_id,p_original_items,p_items);
  IF v_result->>'success' IS DISTINCT FROM 'true' THEN RETURN v_result; END IF;
  SELECT started_at INTO v_begin FROM public.business_day_state WHERE branch_id=h.branch_id AND business_date=v_day;
  v_end:=private.business_day_fixed_cutoff(h.branch_id,v_day);
  ctx:=jsonb_build_object('branch',h.branch_id,'organization',r.organization_id,'day',v_day,'start',v_begin,'end',v_end);
  proof:=private.fiscal_raw_transfer_validate(p_transfer_id,ctx);
  IF proof IS NULL THEN RAISE EXCEPTION 'FISCAL_TRANSFER_REQUEST_SOURCE_UNKNOWN'; END IF;
 ELSE
  IF p_original_items IS NOT NULL OR p_items IS NOT NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_REQUEST_INPUT_INVALID'); END IF;
  v_result:=private.fiscal_transfer_pending_reject_leaf(p_transfer_id,p_reason);
  IF v_result->>'success' IS DISTINCT FROM 'true' THEN RETURN v_result; END IF;
  IF NOT EXISTS(SELECT 1 FROM public.warehouse_transfers WHERE id=p_transfer_id AND status='rejected' AND approved_by=auth.uid())
  THEN RAISE EXCEPTION 'FISCAL_TRANSFER_REQUEST_SOURCE_UNKNOWN'; END IF;
 END IF;
 ah:=private.fiscal_transfer_pending_header_digest(p_transfer_id);ai:=private.fiscal_transfer_request_items_digest(p_transfer_id);
 IF ah IS NULL OR ai IS NULL OR EXISTS(SELECT 1 FROM public.inventory_ledger WHERE reference_id=p_transfer_id AND reference_type='warehouse_transfer')
 OR EXISTS(SELECT 1 FROM public.journal_entries WHERE reference_id=p_transfer_id AND reference_type='warehouse_transfer')
 THEN RAISE EXCEPTION 'FISCAL_TRANSFER_REQUEST_SOURCE_UNKNOWN'; END IF;
 UPDATE private.fiscal_period_registry SET evidence_revision=evidence_revision+1 WHERE organization_id=r.organization_id AND branch_id=h.branch_id RETURNING evidence_revision INTO rev;
 IF rev IS NULL THEN RAISE EXCEPTION 'FISCAL_TRANSFER_REQUEST_SOURCE_UNKNOWN'; END IF;
 v_result:=v_result||jsonb_build_object('replay',false,'operation_id',p_operation_id,'committed_revision',rev,'business_date',v_day);
 INSERT INTO private.fiscal_transfer_pending_intent(operation_id,request_operation_id,receipt_id,branch_id,actor_id,work_date,action,request,before_header_digest,before_items_digest,after_header_digest,after_items_digest,result,committed_revision)
 VALUES(p_operation_id,i.operation_id,r.id,h.branch_id,auth.uid(),v_day,p_action,req,bh,bi,ah,ai,v_result,rev);
 RETURN v_result;
EXCEPTION WHEN OTHERS THEN
 RAISE LOG 'fiscal transfer pending failure SQLSTATE %',SQLSTATE;
 RETURN jsonb_build_object('success',false,'error',CASE WHEN SQLERRM~'^FISCAL_[A-Z0-9_]{1,100}$' THEN SQLERRM ELSE 'FISCAL_TRANSFER_REQUEST_FAILED' END);
END; $$;
REVOKE ALL ON FUNCTION public.get_fiscal_transfer_pending_state(uuid,text),public.process_fiscal_transfer_pending_action(uuid,uuid,date,text,jsonb,jsonb,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_fiscal_transfer_pending_state(uuid,text),public.process_fiscal_transfer_pending_action(uuid,uuid,date,text,jsonb,jsonb,text) TO authenticated;
COMMIT;
