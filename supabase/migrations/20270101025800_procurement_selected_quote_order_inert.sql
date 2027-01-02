-- Explicit selected-quotation -> actual purchase order handoff, ordinary mode only.
-- New selection provenance and unique durable link prevent duplicate PO.
-- Receipt-era source remains refused until complete fiscal procurement chain.
BEGIN;
CREATE TABLE private.procurement_quote_selection_source(
 quotation_id uuid PRIMARY KEY REFERENCES public.supplier_quotations(id),
 branch_id uuid NOT NULL REFERENCES public.branches(id),
 supplier_id uuid NOT NULL REFERENCES public.suppliers(id),
 rfq_id uuid NOT NULL REFERENCES public.rfqs(id),
 selected_by uuid NOT NULL REFERENCES public.users(id),
 source_digest text NOT NULL,selected_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
CREATE TABLE private.procurement_quote_order_link(
 quotation_id uuid PRIMARY KEY REFERENCES private.procurement_quote_selection_source(quotation_id),
 purchase_id uuid NOT NULL UNIQUE REFERENCES public.purchases(id),branch_id uuid NOT NULL REFERENCES public.branches(id),
 supplier_id uuid NOT NULL REFERENCES public.suppliers(id),warehouse_id uuid NOT NULL REFERENCES public.warehouses(id),
 actor_id uuid NOT NULL REFERENCES public.users(id),request jsonb NOT NULL,result jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
CREATE TABLE private.procurement_quote_order_admission(
 quotation_id uuid NOT NULL,backend_pid integer NOT NULL,transaction_id text NOT NULL,actor_id uuid NOT NULL,branch_id uuid NOT NULL,
 PRIMARY KEY(quotation_id,backend_pid,transaction_id)
);
ALTER TABLE private.procurement_quote_selection_source ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.procurement_quote_order_link ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.procurement_quote_order_admission ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.procurement_quote_selection_source,private.procurement_quote_order_link,private.procurement_quote_order_admission FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER procurement_quote_selection_immutable BEFORE UPDATE OR DELETE ON private.procurement_quote_selection_source FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE TRIGGER procurement_quote_order_link_immutable BEFORE UPDATE OR DELETE ON private.procurement_quote_order_link FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

CREATE FUNCTION private.procurement_quote_source_digest(p_quote uuid)
RETURNS text LANGUAGE sql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
 SELECT md5(jsonb_build_object('header',to_jsonb(q),'items',(SELECT COALESCE(jsonb_agg(to_jsonb(i) ORDER BY i.id),'[]'::jsonb) FROM public.supplier_quotation_items i WHERE i.quotation_id=q.id))::text) FROM public.supplier_quotations q WHERE q.id=p_quote
$$;
CREATE FUNCTION private.procurement_record_selected_quote(p_quote uuid)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE q public.supplier_quotations%ROWTYPE;digest text;
BEGIN
 SELECT * INTO q FROM public.supplier_quotations WHERE id=p_quote AND status='selected';
 IF NOT FOUND OR auth.uid() IS NULL OR NOT public.can_permission('purchases.manage') OR NOT public.user_may_access_branch(q.branch_id)
 OR q.rfq_id IS NULL OR NOT EXISTS(SELECT 1 FROM public.rfqs r WHERE r.id=q.rfq_id AND r.branch_id=q.branch_id AND r.status='awarded')
 OR NOT EXISTS(SELECT 1 FROM public.suppliers s WHERE s.id=q.supplier_id AND s.branch_id=q.branch_id) THEN RETURN; END IF;
 digest:=private.procurement_quote_source_digest(q.id);
 IF digest IS NULL OR NOT private.procurement_quote_order_sources_current() THEN RAISE EXCEPTION 'PROCUREMENT_QUOTE_SOURCE_UNVERIFIED'; END IF;
 INSERT INTO private.procurement_quote_selection_source(quotation_id,branch_id,supplier_id,rfq_id,selected_by,source_digest)
 VALUES(q.id,q.branch_id,q.supplier_id,q.rfq_id,auth.uid(),digest);
END; $$;
REVOKE ALL ON FUNCTION private.procurement_quote_source_digest(uuid),private.procurement_record_selected_quote(uuid) FROM PUBLIC,anon,authenticated,service_role;
DO $selection$
DECLARE d text;body text;oldacl jsonb;oldconfig jsonb;anchor constant text:='UPDATE public.supplier_quotations SET status = ''selected'' WHERE id = v_quote.id;';marker constant text:=E'\nBEGIN\n';
BEGIN
 SELECT pg_get_functiondef(p.oid),p.prosrc,to_jsonb(p.proacl),to_jsonb(p.proconfig) INTO d,body,oldacl,oldconfig
 FROM pg_proc p WHERE p.oid='public.select_supplier_quotation(uuid)'::regprocedure AND p.prosecdef AND pg_get_userbyid(p.proowner)='postgres';
 IF NOT FOUND OR cardinality(string_to_array(d,anchor))<>2 OR cardinality(string_to_array(body,marker))<>2 OR cardinality(string_to_array(d,body))<>2
 THEN RAISE EXCEPTION 'PROCUREMENT_QUOTE_SELECTION_SOURCE_DRIFT'; END IF;
 -- The receipt-era selector is unbound until full quote/RFQ lifecycle is admitted.
 d:=replace(d,anchor,anchor||chr(10)||' PERFORM private.procurement_record_selected_quote(v_quote.id);');
 -- Match the unchanged prosrc prefix still present in the altered definition.
 IF cardinality(string_to_array(d,marker))<>2 THEN RAISE EXCEPTION 'PROCUREMENT_QUOTE_SELECTION_SOURCE_DRIFT'; END IF;
 d:=replace(d,marker,marker||' PERFORM private.fiscal_refuse_unbound_backoffice_branch((SELECT branch_id FROM public.supplier_quotations WHERE id=p_quotation_id),''purchases.manage'');'||chr(10));
 EXECUTE d;
 IF NOT EXISTS(SELECT 1 FROM pg_proc p WHERE p.oid='public.select_supplier_quotation(uuid)'::regprocedure AND to_jsonb(p.proacl) IS NOT DISTINCT FROM oldacl AND to_jsonb(p.proconfig) IS NOT DISTINCT FROM oldconfig) THEN RAISE EXCEPTION 'PROCUREMENT_QUOTE_SELECTION_ACL_DRIFT'; END IF;
END $selection$;

CREATE FUNCTION public.get_procurement_selected_quote_order_state(p_quotation_id uuid,p_branch_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE q public.supplier_quotations%ROWTYPE;s private.procurement_quote_selection_source%ROWTYPE;l private.procurement_quote_order_link%ROWTYPE;org uuid;warehouses jsonb;
BEGIN
 IF auth.uid() IS NULL OR NOT public.can_permission('purchases.manage') THEN RETURN jsonb_build_object('success',false,'error','NOT_ALLOWED'); END IF;
 IF p_branch_id IS NULL OR NOT public.user_may_access_branch(p_branch_id) THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
 SELECT b.organization_id INTO org FROM public.branches b JOIN public.organizations o ON o.id=b.organization_id WHERE b.id=p_branch_id AND b.is_active AND o.is_active;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
 SELECT * INTO q FROM public.supplier_quotations WHERE id=p_quotation_id AND branch_id=p_branch_id AND status='selected';
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','QUOTATION_NOT_SELECTED'); END IF;
 SELECT * INTO l FROM private.procurement_quote_order_link WHERE quotation_id=q.id AND branch_id=p_branch_id AND supplier_id=q.supplier_id;
 IF FOUND THEN
  IF NOT EXISTS(SELECT 1 FROM public.purchases p WHERE p.id=l.purchase_id AND p.branch_id=l.branch_id AND p.supplier_id=l.supplier_id AND p.warehouse_id=l.warehouse_id) THEN RETURN jsonb_build_object('success',false,'error','PROCUREMENT_QUOTE_ORDER_SOURCE_CHANGED'); END IF;
  RETURN jsonb_build_object('success',true,'ready',false,'already_created',true,'purchase_id',l.purchase_id,'invoice_number',l.result->>'invoice_number');
 END IF;
 IF EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=org) THEN RETURN jsonb_build_object('success',true,'ready',false,'error','FISCAL_PROCUREMENT_QUOTE_ORDER_NOT_READY'); END IF;
 IF NOT private.procurement_quote_order_sources_current() THEN RETURN jsonb_build_object('success',true,'ready',false,'error','PROCUREMENT_QUOTE_ORDER_SOURCE_CHANGED'); END IF;
 SELECT * INTO s FROM private.procurement_quote_selection_source WHERE quotation_id=q.id AND branch_id=p_branch_id AND supplier_id=q.supplier_id AND rfq_id=q.rfq_id;
 IF NOT FOUND OR s.source_digest IS DISTINCT FROM private.procurement_quote_source_digest(q.id)
 THEN RETURN jsonb_build_object('success',true,'ready',false,'error','PROCUREMENT_QUOTE_SELECTION_UNVERIFIED'); END IF;
 IF NOT EXISTS(SELECT 1 FROM public.rfqs r WHERE r.id=q.rfq_id AND r.branch_id=p_branch_id AND r.status='awarded')
 OR (SELECT count(*) FROM public.supplier_quotations x WHERE x.rfq_id=q.rfq_id AND x.status='selected')<>1
 OR NOT EXISTS(SELECT 1 FROM public.suppliers x WHERE x.id=q.supplier_id AND x.branch_id=p_branch_id)
 OR EXISTS(SELECT 1 FROM public.rfqs r JOIN public.purchase_requests p ON p.id=r.request_id WHERE r.id=q.rfq_id AND (p.branch_id<>p_branch_id OR p.status<>'approved'))
 OR EXISTS(SELECT 1 FROM public.rfqs r JOIN public.purchases p ON p.request_id=r.request_id WHERE r.id=q.rfq_id AND p.branch_id=p_branch_id)
 THEN RETURN jsonb_build_object('success',true,'ready',false,'error','PROCUREMENT_QUOTE_ORDER_SOURCE_CHANGED'); END IF;
 IF NOT EXISTS(SELECT 1 FROM public.supplier_quotation_items i WHERE i.quotation_id=q.id)
 OR (SELECT count(*) FROM public.supplier_quotation_items i WHERE i.quotation_id=q.id)>100
 OR (SELECT sum(i.quantity*i.unit_cost) FROM public.supplier_quotation_items i WHERE i.quotation_id=q.id) IS DISTINCT FROM q.total
 OR q.total<=0 OR EXISTS(SELECT 1 FROM public.supplier_quotation_items i WHERE i.quotation_id=q.id AND (i.quantity<=0 OR i.unit_cost<=0 OR i.total<>i.quantity*i.unit_cost 
 OR (i.product_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.products p WHERE p.id=i.product_id AND p.branch_id=p_branch_id AND p.is_active))
 OR (i.raw_material_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.raw_materials m WHERE m.id=i.raw_material_id AND m.branch_id=p_branch_id AND m.is_active))
 OR (i.product_id IS NULL)=(i.raw_material_id IS NULL)))
 THEN RETURN jsonb_build_object('success',true,'ready',false,'error','PROCUREMENT_QUOTE_ITEMS_UNSUPPORTED'); END IF;
 SELECT COALESCE(jsonb_agg(jsonb_build_object('id',w.id,'name',w.name) ORDER BY w.name,w.id),'[]'::jsonb) INTO warehouses FROM public.warehouses w WHERE w.branch_id=p_branch_id AND w.is_active;
 IF jsonb_array_length(warehouses)=0 THEN RETURN jsonb_build_object('success',true,'ready',false,'error','WAREHOUSE_REQUIRED'); END IF;
 RETURN jsonb_build_object('success',true,'ready',true,'quotation_id',q.id,'quotation_number',q.quotation_number,'supplier_id',q.supplier_id,'total',q.total,'warehouses',warehouses,'source_digest',s.source_digest);
END; $$;

CREATE FUNCTION public.process_procurement_selected_quote_order(p_quotation_id uuid,p_branch_id uuid,p_supplier_id uuid,p_warehouse_id uuid,p_payment_method text,p_notes text,p_source_digest text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE q public.supplier_quotations%ROWTYPE;l private.procurement_quote_order_link%ROWTYPE;r jsonb;state jsonb;request jsonb;pid uuid;v_org uuid;amt numeric;cnt integer;v_request_id uuid;method text:=lower(btrim(COALESCE(p_payment_method,'cash')));
BEGIN
 IF auth.uid() IS NULL OR NOT public.can_permission('purchases.manage') THEN RETURN jsonb_build_object('success',false,'error','NOT_ALLOWED'); END IF;
 IF p_branch_id IS NULL OR NOT public.user_may_access_branch(p_branch_id) THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
 IF p_quotation_id IS NULL OR p_supplier_id IS NULL OR p_warehouse_id IS NULL OR method NOT IN('cash','credit') OR length(COALESCE(p_notes,''))>1000 OR NOT COALESCE(p_source_digest~'^[0-9a-f]{32}$',false)
 THEN RETURN jsonb_build_object('success',false,'error','PROCUREMENT_QUOTE_ORDER_INPUT_UNSUPPORTED'); END IF;
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch_id AND is_active;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
 PERFORM 1 FROM public.organizations WHERE id=v_org AND is_active FOR KEY SHARE NOWAIT;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
 PERFORM private.fiscal_refuse_unbound_stage_after_receipt(v_org,p_branch_id);
 PERFORM 1 FROM public.branches WHERE id=p_branch_id AND organization_id=v_org AND is_active FOR SHARE;
 IF NOT FOUND OR NOT public.user_may_access_branch(p_branch_id) OR NOT public.can_permission('purchases.manage') THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
 IF NOT private.procurement_quote_order_sources_current() THEN RETURN jsonb_build_object('success',false,'error','PROCUREMENT_QUOTE_ORDER_SOURCE_CHANGED'); END IF;
 SELECT * INTO q FROM public.supplier_quotations WHERE id=p_quotation_id AND branch_id=p_branch_id AND supplier_id=p_supplier_id AND status='selected' FOR UPDATE;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','QUOTATION_NOT_SELECTED'); END IF;
 request:=jsonb_build_object('branch',p_branch_id,'supplier',p_supplier_id,'warehouse',p_warehouse_id,'method',method,'notes',p_notes,'source_digest',p_source_digest);
 SELECT * INTO l FROM private.procurement_quote_order_link WHERE quotation_id=q.id;
 IF FOUND THEN
  IF l.branch_id=p_branch_id AND l.supplier_id=p_supplier_id AND l.request=request AND EXISTS(SELECT 1 FROM public.purchases p WHERE p.id=l.purchase_id AND p.branch_id=l.branch_id AND p.supplier_id=l.supplier_id AND p.warehouse_id=l.warehouse_id)
  THEN RETURN l.result||jsonb_build_object('replay',true); END IF;
  RETURN jsonb_build_object('success',false,'error','PROCUREMENT_QUOTE_ORDER_ALREADY_CREATED'); END IF;
 -- Lock the branch-local source and exact selected quotation lines before native creation.
 SELECT request_id INTO v_request_id FROM public.rfqs WHERE id=q.rfq_id AND branch_id=p_branch_id AND status='awarded' FOR UPDATE;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','PROCUREMENT_QUOTE_ORDER_SOURCE_CHANGED'); END IF;
 IF v_request_id IS NOT NULL THEN PERFORM 1 FROM public.purchase_requests WHERE id=v_request_id AND branch_id=p_branch_id AND status='approved' FOR UPDATE; IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','PROCUREMENT_QUOTE_ORDER_SOURCE_CHANGED'); END IF; END IF;
 PERFORM 1 FROM public.supplier_quotation_items WHERE quotation_id=q.id ORDER BY id FOR SHARE;
 state:=public.get_procurement_selected_quote_order_state(q.id,p_branch_id);
 IF state->>'success' IS DISTINCT FROM 'true' OR state->>'ready' IS DISTINCT FROM 'true' OR state->>'source_digest' IS DISTINCT FROM p_source_digest
 THEN RETURN jsonb_build_object('success',false,'error',COALESCE(state->>'error','PROCUREMENT_QUOTE_ORDER_SOURCE_CHANGED')); END IF;
 PERFORM 1 FROM public.warehouses WHERE id=p_warehouse_id AND branch_id=p_branch_id AND is_active FOR SHARE;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','WAREHOUSE_BRANCH_MISMATCH'); END IF;
 PERFORM 1 FROM public.suppliers WHERE id=p_supplier_id AND branch_id=p_branch_id FOR SHARE;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','SUPPLIER_NOT_IN_BRANCH'); END IF;
 PERFORM 1 FROM public.products p JOIN public.supplier_quotation_items i ON i.product_id=p.id WHERE i.quotation_id=q.id ORDER BY p.id FOR SHARE OF p;
 PERFORM 1 FROM public.raw_materials m JOIN public.supplier_quotation_items i ON i.raw_material_id=m.id WHERE i.quotation_id=q.id ORDER BY m.id FOR SHARE OF m;
 SELECT count(*),sum(i.quantity*i.unit_cost) INTO cnt,amt FROM public.supplier_quotation_items i WHERE quotation_id=q.id;
 IF cnt NOT BETWEEN 1 AND 100 OR amt IS NULL OR amt<=0 OR amt IS DISTINCT FROM q.total
 OR EXISTS(SELECT 1 FROM public.supplier_quotation_items i WHERE i.quotation_id=q.id AND (i.quantity<=0 OR i.unit_cost<=0 OR i.total<>i.quantity*i.unit_cost OR
 (i.product_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.products p WHERE p.id=i.product_id AND p.branch_id=p_branch_id AND p.is_active)) OR
 (i.raw_material_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.raw_materials m WHERE m.id=i.raw_material_id AND m.branch_id=p_branch_id AND m.is_active))
 OR (i.product_id IS NULL)=(i.raw_material_id IS NULL)))
 THEN RETURN jsonb_build_object('success',false,'error','PROCUREMENT_QUOTE_ITEMS_UNSUPPORTED'); END IF;
 INSERT INTO private.procurement_quote_order_admission(quotation_id,backend_pid,transaction_id,actor_id,branch_id) VALUES(q.id,pg_backend_pid(),pg_current_xact_id()::text,auth.uid(),p_branch_id);
 r:=public.create_purchase_order(p_branch_id,p_supplier_id,p_warehouse_id,method,p_notes,NULL,q.id);
 DELETE FROM private.procurement_quote_order_admission WHERE quotation_id=q.id AND backend_pid=pg_backend_pid() AND transaction_id=pg_current_xact_id()::text;
 IF r->>'success' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'PROCUREMENT_QUOTE_ORDER_NATIVE_FAILURE'; END IF;
 pid:=(r->>'purchase_id')::uuid;
 IF NOT EXISTS(SELECT 1 FROM public.purchases p WHERE p.id=pid AND p.branch_id=p_branch_id AND p.supplier_id=p_supplier_id AND p.warehouse_id=p_warehouse_id AND p.status='draft' AND p.total=amt AND p.subtotal=amt AND p.paid_amount=0 AND p.payment_method=method AND p.request_id IS NOT DISTINCT FROM v_request_id)
 OR (SELECT count(*) FROM public.purchase_items WHERE purchase_id=pid)<>cnt
 OR EXISTS(SELECT product_id,raw_material_id,quantity,unit_cost,total FROM public.supplier_quotation_items WHERE quotation_id=q.id EXCEPT ALL SELECT product_id,raw_material_id,quantity,unit_cost,total FROM public.purchase_items WHERE purchase_id=pid)
 OR EXISTS(SELECT 1 FROM public.journal_entries WHERE reference_type='purchase' AND reference_id=pid)
 OR EXISTS(SELECT 1 FROM public.inventory_ledger WHERE reference_id=pid AND reference_type='purchase')
 THEN RAISE EXCEPTION 'PROCUREMENT_QUOTE_ORDER_SOURCE_CHANGED'; END IF;
 r:=r||jsonb_build_object('replay',false);
 INSERT INTO private.procurement_quote_order_link(quotation_id,purchase_id,branch_id,supplier_id,warehouse_id,actor_id,request,result) VALUES(q.id,pid,p_branch_id,p_supplier_id,p_warehouse_id,auth.uid(),request,r);
 RETURN r;
EXCEPTION WHEN OTHERS THEN
 RAISE LOG 'selected quotation purchase order failed SQLSTATE %',SQLSTATE;
 RETURN jsonb_build_object('success',false,'error',CASE WHEN SQLERRM~'^(PROCUREMENT_|FISCAL_)[A-Z0-9_]{1,100}$' THEN SQLERRM ELSE 'PROCUREMENT_QUOTE_ORDER_FAILED' END);
END; $$;
REVOKE ALL ON FUNCTION public.get_procurement_selected_quote_order_state(uuid,uuid),public.process_procurement_selected_quote_order(uuid,uuid,uuid,uuid,text,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_procurement_selected_quote_order_state(uuid,uuid),public.process_procurement_selected_quote_order(uuid,uuid,uuid,uuid,text,text,text) TO authenticated;

-- Canonical newly stamped quote calls converge on the same durable link.
-- Existing legacy no-quote/nonstamped behavior is not changed.
DO $create$
DECLARE d text;acl jsonb;cfg jsonb;marker constant text:='PERFORM private.fiscal_refuse_unbound_backoffice_branch(p_branch_id,''purchases.manage'');';
BEGIN
 SELECT pg_get_functiondef(p.oid),to_jsonb(p.proacl),to_jsonb(p.proconfig) INTO d,acl,cfg FROM pg_proc p WHERE p.oid='public.create_purchase_order(uuid,uuid,uuid,text,text,jsonb,uuid)'::regprocedure AND p.prosecdef AND pg_get_userbyid(p.proowner)='postgres';
 IF NOT FOUND OR cardinality(string_to_array(d,marker))<>2 THEN RAISE EXCEPTION 'PROCUREMENT_QUOTE_ORDER_SOURCE_DRIFT'; END IF;
 EXECUTE replace(d,marker,marker||$m$
 IF auth.uid() IS NOT NULL AND public.can_permission('purchases.manage') AND public.user_may_access_branch(p_branch_id)
 AND p_quotation_id IS NOT NULL AND EXISTS(SELECT 1 FROM private.procurement_quote_selection_source s WHERE s.quotation_id=p_quotation_id AND s.branch_id=p_branch_id)
 AND NOT EXISTS(SELECT 1 FROM private.procurement_quote_order_admission a WHERE a.quotation_id=p_quotation_id AND a.backend_pid=pg_backend_pid() AND a.transaction_id=pg_current_xact_id()::text AND a.actor_id=auth.uid() AND a.branch_id=p_branch_id) THEN
  IF p_items IS NOT NULL THEN RETURN jsonb_build_object('success',false,'error','PROCUREMENT_QUOTE_ORDER_INPUT_UNSUPPORTED'); END IF;
  RETURN public.process_procurement_selected_quote_order(p_quotation_id,p_branch_id,p_supplier_id,p_warehouse_id,p_payment_method,p_notes,(SELECT source_digest FROM private.procurement_quote_selection_source WHERE quotation_id=p_quotation_id));
 END IF;$m$);
 IF NOT EXISTS(SELECT 1 FROM pg_proc p WHERE p.oid='public.create_purchase_order(uuid,uuid,uuid,text,text,jsonb,uuid)'::regprocedure AND to_jsonb(p.proacl) IS NOT DISTINCT FROM acl AND to_jsonb(p.proconfig) IS NOT DISTINCT FROM cfg) THEN RAISE EXCEPTION 'PROCUREMENT_QUOTE_ORDER_ACL_DRIFT'; END IF;
END $create$;
-- Preserve both current canonical receipt permissions in fiscal refusal.
CREATE OR REPLACE FUNCTION private.fiscal_refuse_unbound_backoffice_branch(p_branch uuid,p_permission text)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid;
BEGIN
 IF p_branch IS NULL OR auth.uid() IS NULL OR NOT (CASE WHEN p_permission='__opening__' THEN (public.is_pos_admin() OR public.can_permission('accounts.manage')) WHEN p_permission='__receive__' THEN (public.can_permission('procurement.receive') OR public.can_permission('purchases.manage')) ELSE public.can_permission(p_permission) END) OR NOT public.user_may_access_branch(p_branch) THEN RETURN; END IF;
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 PERFORM private.fiscal_refuse_unbound_stage_after_receipt(v_org,p_branch);
END; $$;
DO $receiving$
DECLARE d text;anchor constant text:='PERFORM private.fiscal_refuse_unbound_backoffice_branch((SELECT branch_id FROM public.purchases WHERE id=p_purchase_id),''purchases.manage'');';acl jsonb;cfg jsonb;
BEGIN
 SELECT pg_get_functiondef(p.oid),to_jsonb(p.proacl),to_jsonb(p.proconfig) INTO d,acl,cfg FROM pg_proc p WHERE p.oid='public.receive_purchase_order(uuid,jsonb)'::regprocedure AND p.prosecdef;
 IF NOT FOUND OR cardinality(string_to_array(d,anchor))<>2 OR position('public.can_permission(''procurement.receive'') OR public.can_permission(''purchases.manage'')' IN d)=0 THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_RECEIVE_SOURCE_DRIFT'; END IF;
 EXECUTE replace(d,anchor,replace(anchor,'''purchases.manage''','''__receive__'''));
 IF NOT EXISTS(SELECT 1 FROM pg_proc p WHERE p.oid='public.receive_purchase_order(uuid,jsonb)'::regprocedure AND to_jsonb(p.proacl) IS NOT DISTINCT FROM acl AND to_jsonb(p.proconfig) IS NOT DISTINCT FROM cfg) THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_RECEIVE_ACL_DRIFT'; END IF;
END $receiving$;
DO $pin$
DECLARE pins jsonb;
BEGIN
 -- Use schema-qualified signatures independent of the migration/session search_path.
 SELECT jsonb_agg(jsonb_build_object('signature',s,'definition',md5(pg_get_functiondef(s::regprocedure)),'acl',COALESCE(to_jsonb(p.proacl),'null'::jsonb),'config',COALESCE(to_jsonb(p.proconfig),'null'::jsonb)) ORDER BY s) INTO pins
 FROM (VALUES ('public.select_supplier_quotation(uuid)'),('public.create_purchase_order(uuid,uuid,uuid,text,text,jsonb,uuid)'),('public.receive_purchase_order(uuid,jsonb)')) v(s) JOIN pg_proc p ON p.oid=s::regprocedure;
 IF jsonb_array_length(pins)<>3 THEN RAISE EXCEPTION 'PROCUREMENT_QUOTE_ORDER_SOURCE_DRIFT'; END IF;
 EXECUTE format($helper$CREATE FUNCTION private.procurement_quote_order_sources_current() RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $fn$
  SELECT NOT EXISTS(SELECT 1 FROM jsonb_array_elements(%L::jsonb) x LEFT JOIN pg_proc p ON p.oid=to_regprocedure(x->>'signature')
  WHERE p.oid IS NULL OR md5(pg_get_functiondef(p.oid)) IS DISTINCT FROM x->>'definition' OR COALESCE(to_jsonb(p.proacl),'null'::jsonb) IS DISTINCT FROM x->'acl'
  OR COALESCE(to_jsonb(p.proconfig),'null'::jsonb) IS DISTINCT FROM x->'config' OR NOT p.prosecdef OR pg_get_userbyid(p.proowner)<>'postgres' OR has_function_privilege('anon',p.oid,'EXECUTE'))
 $fn$;$helper$,pins::text);
END $pin$;
REVOKE ALL ON FUNCTION private.procurement_quote_order_sources_current() FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
