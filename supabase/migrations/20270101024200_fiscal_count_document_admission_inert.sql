-- Receipt-era stock count document lifecycle. Single measured raw/product
-- count supported by existing exact apply stages; unbound edits/full counts
-- refuse only receipt-era. No activation or actual stock mutation here.
BEGIN;
CREATE TABLE private.fiscal_count_document_admission(
 operation_id uuid PRIMARY KEY,backend_pid integer NOT NULL,transaction_id text NOT NULL,
 actor_id uuid NOT NULL,branch_id uuid NOT NULL,warehouse_id uuid NOT NULL,
 count_id uuid,action text NOT NULL CHECK(action IN('create','submit','approve','reject'))
);
CREATE TABLE private.fiscal_count_document_operation(
 operation_id uuid PRIMARY KEY,receipt_id uuid NOT NULL REFERENCES private.fiscal_prospective_receipt(id),
 organization_id uuid NOT NULL REFERENCES public.organizations(id),branch_id uuid NOT NULL REFERENCES public.branches(id),warehouse_id uuid NOT NULL REFERENCES public.warehouses(id),
 count_id uuid NOT NULL REFERENCES public.stock_counts(id),actor_id uuid NOT NULL REFERENCES public.users(id),work_date date NOT NULL,
 action text NOT NULL CHECK(action IN('create','submit','approve','reject')),request jsonb NOT NULL,
 before_header_digest text,before_items_digest text,after_header_digest text NOT NULL,after_items_digest text NOT NULL,
 result jsonb NOT NULL,committed_revision bigint NOT NULL,
 CHECK((action='create' AND before_header_digest IS NULL AND before_items_digest IS NULL) OR (action<>'create' AND before_header_digest IS NOT NULL AND before_items_digest IS NOT NULL)),
 UNIQUE(count_id,committed_revision)
);
ALTER TABLE private.fiscal_count_document_admission ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.fiscal_count_document_operation ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_count_document_admission,private.fiscal_count_document_operation FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_count_document_operation_immutable BEFORE UPDATE OR DELETE ON private.fiscal_count_document_operation FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

CREATE FUNCTION private.fiscal_count_document_permission(p_action text) RETURNS boolean
 LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT auth.uid() IS NOT NULL AND CASE p_action
 WHEN 'create' THEN public.is_pos_admin() OR public.can_permission('inventory.count.create')
 WHEN 'edit' THEN public.is_pos_admin() OR public.can_permission('inventory.count.create')
 WHEN 'submit' THEN public.is_pos_admin() OR public.can_permission('inventory.count.create')
 WHEN 'approve' THEN public.is_pos_admin() OR public.can_permission('inventory.count.approve')
 WHEN 'reject' THEN public.is_pos_admin() OR public.can_permission('inventory.count.reject')
 ELSE false END
$$;
CREATE FUNCTION private.fiscal_count_document_header_digest(p_count uuid) RETURNS text
 LANGUAGE sql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$SELECT md5(to_jsonb(h)::text) FROM public.stock_counts h WHERE id=p_count$$;
CREATE FUNCTION private.fiscal_count_document_items_digest(p_count uuid) RETURNS text
 LANGUAGE sql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$SELECT md5(jsonb_agg(to_jsonb(i) ORDER BY i.id)::text) FROM public.stock_count_items i WHERE stock_count_id=p_count$$;
CREATE FUNCTION private.fiscal_count_document_guard(p_action text,p_branch uuid,p_warehouse uuid,p_count uuid)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE b uuid:=p_branch;w uuid:=p_warehouse;o uuid;r private.fiscal_prospective_receipt%ROWTYPE;
BEGIN
 IF NOT private.fiscal_count_document_permission(p_action) THEN RETURN; END IF;
 IF p_count IS NOT NULL THEN SELECT branch_id,warehouse_id INTO b,w FROM public.stock_counts WHERE id=p_count; END IF;
 IF b IS NULL OR w IS NULL OR NOT public.user_may_access_branch(b) THEN RETURN; END IF;
 SELECT organization_id INTO o FROM public.branches WHERE id=b;
 SELECT * INTO r FROM private.fiscal_prospective_receipt WHERE organization_id=o;
 IF NOT FOUND THEN RETURN; END IF;
 IF EXISTS(SELECT 1 FROM private.fiscal_count_document_admission a WHERE a.backend_pid=pg_backend_pid()
 AND a.transaction_id=pg_current_xact_id()::text AND a.actor_id=auth.uid() AND a.branch_id=b AND a.warehouse_id=w
 AND a.count_id IS NOT DISTINCT FROM p_count AND a.action=p_action) THEN RETURN; END IF;
 PERFORM private.fiscal_refuse_unbound_stage_after_receipt(o,b);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_count_document_permission(text),private.fiscal_count_document_header_digest(uuid),private.fiscal_count_document_items_digest(uuid),private.fiscal_count_document_guard(text,uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
DO $bind$
DECLARE x record;d text;body text;orig_acl jsonb;orig_config jsonb;marker text;matches text[];code text;pins jsonb:='[]'::jsonb;
BEGIN
 FOR x IN SELECT * FROM (VALUES
 ('public.create_stock_count(uuid,uuid,text,text,jsonb)','create','p_branch_id,p_warehouse_id,NULL::uuid','inventory.count.create'),
 ('public.add_stock_count_item(uuid,uuid,numeric,text)','edit','NULL::uuid,NULL::uuid,p_stock_count_id','inventory.count.create'),
 ('public.update_stock_count_item(uuid,uuid,numeric,text)','edit','NULL::uuid,NULL::uuid,p_stock_count_id','inventory.count.create'),
 ('public.remove_stock_count_item(uuid,uuid)','edit','NULL::uuid,NULL::uuid,p_stock_count_id','inventory.count.create'),
 ('public.submit_stock_count(uuid)','submit','NULL::uuid,NULL::uuid,p_stock_count_id','inventory.count.create'),
 ('public.approve_stock_count(uuid)','approve','NULL::uuid,NULL::uuid,p_stock_count_id','inventory.count.approve'),
 ('public.reject_stock_count(uuid,text)','reject','NULL::uuid,NULL::uuid,p_stock_count_id','inventory.count.reject')
 ) q(sig,action,args,permission) LOOP
  SELECT pg_get_functiondef(p.oid),p.prosrc,to_jsonb(p.proacl),to_jsonb(p.proconfig) INTO d,body,orig_acl,orig_config FROM pg_proc p WHERE p.oid=x.sig::regprocedure AND p.prosecdef AND pg_get_userbyid(p.proowner)='postgres';
  IF NOT FOUND OR position(x.permission IN body)=0 THEN RAISE EXCEPTION 'FISCAL_COUNT_DOCUMENT_SOURCE_DRIFT: %',x.sig; END IF;
  RAISE NOTICE 'FISCAL_COUNT_DOCUMENT_BASELINE % %',x.sig,md5(d);
  matches:=regexp_match(body,E'(\\n[Bb][Ee][Gg][Ii][Nn]\\n[ \\t]+[Bb][Ee][Gg][Ii][Nn]\\n)');
  IF matches IS NULL THEN matches:=regexp_match(body,E'(\\n[Bb][Ee][Gg][Ii][Nn]\\n)'); END IF;
  marker:=matches[1];
  IF marker IS NULL OR cardinality(string_to_array(body,marker))<>2 OR cardinality(string_to_array(d,body))<>2 THEN RAISE EXCEPTION 'FISCAL_COUNT_DOCUMENT_MARKER_DRIFT: %',x.sig; END IF;
  code:='    PERFORM private.fiscal_count_document_guard('||quote_literal(x.action)||','||x.args||');'||chr(10);
  d:=replace(d,body,replace(body,marker,marker||code));body:=replace(body,marker,marker||code);
  EXECUTE d;
  pins:=pins||jsonb_build_array(jsonb_build_object('signature',x.sig,'definition',md5(d),'body',md5(body),'acl',orig_acl,'config',orig_config));
 END LOOP;
 -- Bind the precise derived source and original exposed permission layer.
 EXECUTE format($helper$CREATE FUNCTION private.fiscal_count_document_sources_current() RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $fn$
 SELECT NOT EXISTS(SELECT 1 FROM jsonb_array_elements(%L::jsonb) x LEFT JOIN pg_proc p ON p.oid=to_regprocedure(x->>'signature')
 WHERE p.oid IS NULL OR md5(pg_get_functiondef(p.oid)) IS DISTINCT FROM x->>'definition' OR md5(p.prosrc) IS DISTINCT FROM x->>'body'
 OR COALESCE(to_jsonb(p.proacl),'null'::jsonb) IS DISTINCT FROM x->'acl' OR COALESCE(to_jsonb(p.proconfig),'null'::jsonb) IS DISTINCT FROM x->'config'
 OR NOT p.prosecdef OR pg_get_userbyid(p.proowner)<>'postgres' OR has_function_privilege('anon',p.oid,'EXECUTE') OR NOT has_function_privilege('authenticated',p.oid,'EXECUTE'))
 $fn$;$helper$,pins::text);
 IF NOT private.fiscal_count_document_sources_current() THEN RAISE EXCEPTION 'FISCAL_COUNT_DOCUMENT_SOURCE_DRIFT'; END IF;
END $bind$;
REVOKE ALL ON FUNCTION private.fiscal_count_document_sources_current() FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.fiscal_count_document_chain_current(p_count uuid,p_org uuid,p_branch uuid,p_day date)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE;a private.fiscal_count_document_operation%ROWTYPE;h text;i text;v_status text;v_warehouse uuid;rev bigint:=0;
BEGIN
 SELECT * INTO r FROM private.fiscal_prospective_receipt WHERE organization_id=p_org;
 IF NOT FOUND THEN RETURN NULL; END IF;
 FOR a IN SELECT * FROM private.fiscal_count_document_operation WHERE count_id=p_count ORDER BY committed_revision LOOP
  IF a.receipt_id<>r.id OR a.organization_id<>p_org OR a.branch_id<>p_branch OR a.work_date<>p_day OR a.committed_revision<=rev
  OR (v_warehouse IS NOT NULL AND a.warehouse_id IS DISTINCT FROM v_warehouse) OR a.before_header_digest IS DISTINCT FROM h OR a.before_items_digest IS DISTINCT FROM i
  THEN RAISE EXCEPTION 'FISCAL_COUNT_DOCUMENT_SOURCE_CHANGED'; END IF;
  v_warehouse:=a.warehouse_id;
  CASE a.action WHEN 'create' THEN IF v_status IS NOT NULL THEN RAISE EXCEPTION 'FISCAL_COUNT_DOCUMENT_SOURCE_CHANGED'; END IF;v_status:='draft';
   WHEN 'submit' THEN IF v_status IS DISTINCT FROM 'draft' THEN RAISE EXCEPTION 'FISCAL_COUNT_DOCUMENT_SOURCE_CHANGED'; END IF;v_status:='submitted';
   WHEN 'approve' THEN IF v_status IS DISTINCT FROM 'submitted' THEN RAISE EXCEPTION 'FISCAL_COUNT_DOCUMENT_SOURCE_CHANGED'; END IF;v_status:='approved';
   WHEN 'reject' THEN IF v_status IS DISTINCT FROM 'submitted' THEN RAISE EXCEPTION 'FISCAL_COUNT_DOCUMENT_SOURCE_CHANGED'; END IF;v_status:='rejected';
  END CASE;
  h:=a.after_header_digest;i:=a.after_items_digest;rev:=a.committed_revision;
 END LOOP;
 IF v_status IS NULL OR private.fiscal_count_document_header_digest(p_count) IS DISTINCT FROM h OR private.fiscal_count_document_items_digest(p_count) IS DISTINCT FROM i
 OR NOT EXISTS(SELECT 1 FROM public.stock_counts c WHERE c.id=p_count AND c.status=v_status AND c.branch_id=p_branch AND c.warehouse_id=v_warehouse)
 THEN RAISE EXCEPTION 'FISCAL_COUNT_DOCUMENT_INTENT_REQUIRED'; END IF;
 RETURN v_status;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_count_document_chain_current(uuid,uuid,uuid,date) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.get_fiscal_count_document_state(p_action text,p_branch_id uuid,p_warehouse_id uuid,p_count_id uuid,p_count_type text,p_items jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE b uuid:=p_branch_id;w uuid:=p_warehouse_id;r private.fiscal_prospective_receipt%ROWTYPE;v_day date;k text;item jsonb;
BEGIN
 IF NOT private.fiscal_count_document_permission(p_action) THEN RETURN jsonb_build_object('success',false,'error','NOT_ALLOWED'); END IF;
 IF p_action<>'create' THEN SELECT branch_id,warehouse_id INTO b,w FROM public.stock_counts WHERE id=p_count_id; END IF;
 IF b IS NULL OR w IS NULL OR NOT public.user_may_access_branch(b) THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
 SELECT * INTO r FROM private.fiscal_report_receipt_for_branch(b);
 IF r.id IS NULL THEN RETURN jsonb_build_object('success',true,'mode','legacy'); END IF;
 IF NOT private.fiscal_report_receipt_scope_valid(b,r.id) OR p_action='edit'
 THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_COUNT_DOCUMENT_SCOPE_UNSUPPORTED'); END IF;
 v_day:=private.fiscal_stage_current_fixed_date(r.organization_id,b);
 IF v_day IS NULL OR v_day<=r.through_date THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_COUNT_MEASUREMENT_DATE_UNKNOWN'); END IF;
 IF p_action='create' THEN
  IF p_count_id IS NOT NULL OR p_count_type IS NULL OR p_count_type NOT IN('partial','cycle') OR jsonb_typeof(p_items) IS DISTINCT FROM 'array'
  OR NOT EXISTS(SELECT 1 FROM public.warehouses WHERE id=w AND branch_id=b AND is_active)
  THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_COUNT_DOCUMENT_SCOPE_UNSUPPORTED'); END IF;
  IF jsonb_array_length(p_items)<>1 THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_COUNT_DOCUMENT_SCOPE_UNSUPPORTED'); END IF;
  item:=p_items->0;
  IF jsonb_typeof(item->'counted_quantity') IS DISTINCT FROM 'number' OR (item->'unit_cost' IS NOT NULL AND item->'unit_cost'<>'null'::jsonb) OR NOT ((NULLIF(item->>'raw_material_id','') IS NULL) <> (NULLIF(item->>'product_id','') IS NULL))
  THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_COUNT_DOCUMENT_SCOPE_UNSUPPORTED'); END IF;
  k:=CASE WHEN NULLIF(item->>'raw_material_id','') IS NOT NULL THEN 'raw' ELSE 'product' END;
 ELSE
  SELECT CASE WHEN raw_material_id IS NOT NULL AND product_id IS NULL THEN 'raw' WHEN product_id IS NOT NULL AND raw_material_id IS NULL THEN 'product' END INTO k
   FROM public.stock_count_items WHERE stock_count_id=p_count_id;
  IF (SELECT count(*) FROM public.stock_count_items WHERE stock_count_id=p_count_id)<>1 THEN k:=NULL; END IF;
 END IF;
 IF private.fiscal_stage_ready(r.organization_id) IS NOT TRUE OR NOT COALESCE((k='raw' AND private.fiscal_raw_count_apply_ready(r.organization_id) IS TRUE)
 OR (k='product' AND private.fiscal_product_count_apply_ready(r.organization_id) IS TRUE),false)
 THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_COUNT_DOCUMENT_NOT_READY'); END IF;
 RETURN jsonb_build_object('success',true,'mode','fiscal','ready',true,'business_date',v_day,'branch_id',b,'warehouse_id',w);
END; $$;

CREATE FUNCTION public.process_fiscal_count_document_action(p_operation_id uuid,p_action text,p_business_date date,p_branch_id uuid,p_warehouse_id uuid,p_count_id uuid,p_count_type text,p_notes text,p_items jsonb,p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE b uuid:=p_branch_id;w uuid:=p_warehouse_id;cid uuid:=p_count_id;r private.fiscal_prospective_receipt%ROWTYPE;old private.fiscal_count_document_operation%ROWTYPE;
 state jsonb;req jsonb;v_day date;v_result jsonb;prior_status text;expected text;h public.stock_counts%ROWTYPE;i public.stock_count_items%ROWTYPE;
 bh text;bi text;ah text;ai text;rev bigint;v_start timestamptz;v_end timestamptz;
BEGIN
 IF p_action IS NULL OR p_action NOT IN('create','submit','approve','reject') OR NOT private.fiscal_count_document_permission(p_action) THEN RETURN jsonb_build_object('success',false,'error','NOT_ALLOWED'); END IF;
 IF p_operation_id IS NULL OR p_business_date IS NULL OR octet_length(COALESCE(p_items::text,''))>8192 OR octet_length(COALESCE(p_reason,''))>4096 OR octet_length(COALESCE(p_notes,''))>4096
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_COUNT_DOCUMENT_SCOPE_UNSUPPORTED'); END IF;
 IF p_action<>'create' THEN SELECT branch_id,warehouse_id INTO b,w FROM public.stock_counts WHERE id=p_count_id; END IF;
 IF b IS NULL OR w IS NULL OR NOT public.user_may_access_branch(b) THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
 SELECT * INTO r FROM private.fiscal_report_receipt_for_branch(b);
 IF r.id IS NULL OR NOT private.fiscal_report_receipt_scope_valid(b,r.id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_RECEIPT_REQUIRED'); END IF;
 req:=jsonb_build_object('action',p_action,'branch',p_branch_id,'warehouse',p_warehouse_id,'count',p_count_id,'type',p_count_type,'notes',p_notes,'items',p_items,'reason',p_reason);
 PERFORM pg_advisory_xact_lock(hashtextextended('fiscal-count-document:'||p_operation_id::text,0));
 SELECT * INTO old FROM private.fiscal_count_document_operation WHERE operation_id=p_operation_id;
 IF FOUND THEN
  IF old.receipt_id<>r.id OR old.branch_id<>b OR old.warehouse_id<>w OR old.actor_id<>auth.uid() OR old.work_date<>p_business_date OR old.action<>p_action OR old.request<>req
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_COUNT_DOCUMENT_OPERATION_CONFLICT'); END IF;
  RETURN old.result||jsonb_build_object('replay',true);
 END IF;
 PERFORM 1 FROM private.fiscal_period_registry WHERE organization_id=r.organization_id AND branch_id=b FOR UPDATE;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REGISTRY_REQUIRED'); END IF;
 PERFORM 1 FROM public.branch_settings WHERE branch_id=b FOR SHARE;
 PERFORM 1 FROM public.business_day_state WHERE branch_id=b FOR SHARE;
 state:=public.get_fiscal_count_document_state(p_action,p_branch_id,p_warehouse_id,p_count_id,p_count_type,p_items);
 IF state->>'success' IS DISTINCT FROM 'true' OR state->>'ready' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error',COALESCE(state->>'error','FISCAL_COUNT_DOCUMENT_NOT_READY')); END IF;
 v_day:=(state->>'business_date')::date;
 IF v_day IS DISTINCT FROM p_business_date OR v_day<=r.through_date THEN RETURN jsonb_build_object('success',false,'error','FISCAL_COUNT_MEASUREMENT_DATE_UNKNOWN'); END IF;
 PERFORM private.fiscal_assert_open_date(r.organization_id,b,v_day);
 IF NOT private.fiscal_count_document_sources_current() THEN RAISE EXCEPTION 'FISCAL_COUNT_DOCUMENT_SOURCE_DRIFT'; END IF;
 SELECT started_at INTO v_start FROM public.business_day_state WHERE branch_id=b AND business_date=v_day;
 v_end:=private.business_day_fixed_cutoff(b,v_day);
 IF v_start IS NULL OR v_end IS NULL OR v_start>=v_end THEN RAISE EXCEPTION 'FISCAL_COUNT_MEASUREMENT_DATE_UNKNOWN'; END IF;
 IF p_action='create' THEN
  IF p_reason IS NOT NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_COUNT_DOCUMENT_SCOPE_UNSUPPORTED'); END IF;
  expected:='draft';
 ELSE
  IF p_branch_id IS NOT NULL OR p_warehouse_id IS NOT NULL OR p_count_type IS NOT NULL OR p_notes IS NOT NULL OR p_items IS NOT NULL OR (p_action<>'reject' AND p_reason IS NOT NULL)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_COUNT_DOCUMENT_SCOPE_UNSUPPORTED'); END IF;
  SELECT * INTO STRICT h FROM public.stock_counts WHERE id=cid AND branch_id=b AND warehouse_id=w FOR UPDATE;
  prior_status:=private.fiscal_count_document_chain_current(cid,r.organization_id,b,v_day);
  IF (p_action='submit' AND prior_status IS DISTINCT FROM 'draft') OR (p_action IN('approve','reject') AND prior_status IS DISTINCT FROM 'submitted')
  THEN RETURN jsonb_build_object('success',false,'error','INVALID_STATUS'); END IF;
  expected:=CASE p_action WHEN 'submit' THEN 'submitted' WHEN 'approve' THEN 'approved' ELSE 'rejected' END;
  bh:=private.fiscal_count_document_header_digest(cid);bi:=private.fiscal_count_document_items_digest(cid);
 END IF;
 -- The marker is private and transaction/backend/actor/scope/action bound.
 -- It exists only during the actual canonical call and cannot authorize a
 -- later client statement, another actor, branch, count or action.
 INSERT INTO private.fiscal_count_document_admission(operation_id,backend_pid,transaction_id,actor_id,branch_id,warehouse_id,count_id,action)
 VALUES(p_operation_id,pg_backend_pid(),pg_current_xact_id()::text,auth.uid(),b,w,cid,p_action);
 CASE p_action WHEN 'create' THEN v_result:=public.create_stock_count(b,w,p_count_type,p_notes,p_items);
 WHEN 'submit' THEN v_result:=public.submit_stock_count(cid);
 WHEN 'approve' THEN v_result:=public.approve_stock_count(cid);
 WHEN 'reject' THEN v_result:=public.reject_stock_count(cid,p_reason); END CASE;
 DELETE FROM private.fiscal_count_document_admission WHERE operation_id=p_operation_id;
 IF v_result->>'success' IS DISTINCT FROM 'true' THEN RETURN v_result; END IF;
 IF p_action='create' THEN cid:=(v_result->>'stock_count_id')::uuid; END IF;
 SELECT * INTO STRICT h FROM public.stock_counts c WHERE c.id=cid AND c.branch_id=b AND c.warehouse_id=w AND c.status=expected;
 IF h.created_at<v_start OR h.created_at>=v_end OR h.created_at IS NULL THEN RAISE EXCEPTION 'FISCAL_COUNT_MEASUREMENT_DATE_UNKNOWN'; END IF;
 SELECT * INTO STRICT i FROM public.stock_count_items WHERE stock_count_id=cid;
 IF p_action='create' THEN
  IF h.created_by IS DISTINCT FROM auth.uid() OR i.counted_quantity IS DISTINCT FROM (p_items->0->>'counted_quantity')::numeric
  OR i.system_quantity IS NULL OR i.counted_quantity IS NULL OR i.counted_quantity<0 OR i.counted_quantity=i.system_quantity
  OR i.raw_material_id IS DISTINCT FROM NULLIF(p_items->0->>'raw_material_id','')::uuid OR i.product_id IS DISTINCT FROM NULLIF(p_items->0->>'product_id','')::uuid
  OR (i.product_id IS NOT NULL AND i.counted_quantity<i.system_quantity AND private.fiscal_product_count_negative_ready(r.organization_id) IS NOT TRUE)
  THEN RAISE EXCEPTION 'FISCAL_COUNT_DOCUMENT_SOURCE_UNSUPPORTED'; END IF;
 ELSIF p_action='submit' AND h.submitted_by IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'FISCAL_COUNT_DOCUMENT_SOURCE_CHANGED';
 ELSIF p_action IN('approve','reject') AND h.approved_by IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'FISCAL_COUNT_DOCUMENT_SOURCE_CHANGED';
 END IF;
 IF EXISTS(SELECT 1 FROM public.inventory_ledger WHERE reference_type='stock_count' AND reference_id=cid)
 OR EXISTS(SELECT 1 FROM public.journal_entries WHERE reference_type='stock_count' AND reference_id=cid)
 THEN RAISE EXCEPTION 'FISCAL_COUNT_DOCUMENT_SOURCE_CHANGED'; END IF;
 ah:=private.fiscal_count_document_header_digest(cid);ai:=private.fiscal_count_document_items_digest(cid);
 IF ah IS NULL OR ai IS NULL OR (p_action<>'create' AND ai IS DISTINCT FROM bi) THEN RAISE EXCEPTION 'FISCAL_COUNT_DOCUMENT_SOURCE_CHANGED'; END IF;
 UPDATE private.fiscal_period_registry SET evidence_revision=evidence_revision+1 WHERE organization_id=r.organization_id AND branch_id=b RETURNING evidence_revision INTO rev;
 IF rev IS NULL THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 v_result:=v_result||jsonb_build_object('replay',false,'operation_id',p_operation_id,'committed_revision',rev,'business_date',v_day);
 INSERT INTO private.fiscal_count_document_operation(operation_id,receipt_id,organization_id,branch_id,warehouse_id,count_id,actor_id,work_date,action,request,before_header_digest,before_items_digest,after_header_digest,after_items_digest,result,committed_revision)
 VALUES(p_operation_id,r.id,r.organization_id,b,w,cid,auth.uid(),v_day,p_action,req,bh,bi,ah,ai,v_result,rev);
 RETURN v_result;
EXCEPTION WHEN OTHERS THEN
 RAISE LOG 'fiscal count document failure SQLSTATE %',SQLSTATE;
 RETURN jsonb_build_object('success',false,'error',CASE WHEN SQLERRM~'^FISCAL_[A-Z0-9_]{1,100}$' THEN SQLERRM ELSE 'FISCAL_COUNT_DOCUMENT_FAILED' END);
END; $$;
REVOKE ALL ON FUNCTION public.get_fiscal_count_document_state(text,uuid,uuid,uuid,text,jsonb),public.process_fiscal_count_document_action(uuid,text,date,uuid,uuid,uuid,text,text,jsonb,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_fiscal_count_document_state(text,uuid,uuid,uuid,text,jsonb),public.process_fiscal_count_document_action(uuid,text,date,uuid,uuid,uuid,text,text,jsonb,text) TO authenticated;
-- Existing staged apply validates the immutable approved request chain first.
DO $apply$
DECLARE d text;marker constant text:='THEN RAISE EXCEPTION ''FISCAL_COUNT_MEASUREMENT_DATE_UNKNOWN''; END IF;';
BEGIN
 d:=pg_get_functiondef('private.fiscal_product_count_apply_validate(uuid,uuid,jsonb)'::regprocedure);
 IF cardinality(string_to_array(d,marker))<>2 THEN RAISE EXCEPTION 'FISCAL_COUNT_DOCUMENT_APPLY_BINDING_DRIFT'; END IF;
 EXECUTE replace(d,marker,marker||chr(10)||' IF EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=v_org) AND private.fiscal_count_document_chain_current(p_count,v_org,p_branch,(p_context->>''day'')::date) IS DISTINCT FROM ''approved'' THEN RAISE EXCEPTION ''FISCAL_COUNT_DOCUMENT_INTENT_REQUIRED''; END IF;');
END $apply$;
COMMIT;
