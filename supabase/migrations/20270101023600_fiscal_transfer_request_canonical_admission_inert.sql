-- Inactive receipt-aware request creation for transfers that the existing
-- exact product/raw approval path is able to validate. No activation.
BEGIN;
CREATE FUNCTION private.fiscal_refuse_unbound_transfer_request(p_from uuid,p_to uuid)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE b uuid;v_org uuid;
BEGIN
 IF auth.uid() IS NULL OR p_from IS NULL OR p_to IS NULL
 OR NOT public.user_may_access_branch(p_from) OR NOT public.user_may_access_branch(p_to) THEN RETURN; END IF;
 FOR b IN SELECT DISTINCT x FROM unnest(ARRAY[p_from,p_to]) x ORDER BY x LOOP
  SELECT organization_id INTO v_org FROM public.branches WHERE id=b AND is_active;
  PERFORM private.fiscal_refuse_unbound_stage_after_receipt(v_org,b);
 END LOOP;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_refuse_unbound_transfer_request(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
DO $bind$
DECLARE d text;body text;expected constant text:=$pinned$CREATE OR REPLACE FUNCTION public.create_warehouse_transfer(p_from_warehouse_id uuid, p_to_warehouse_id uuid, p_branch_id uuid, p_items jsonb, p_reason text DEFAULT NULL::text, p_notes text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_transfer_id uuid;
  v_number text;
  v_item jsonb;
  v_validated_item jsonb;
  v_validated_items jsonb := '[]'::jsonb;
  v_item_type text;
  v_source_id uuid;
  v_destination_id uuid;
  v_requested_destination_id uuid;
  v_qty numeric(14,4);
  v_unit_cost numeric(14,4);
  v_to_branch_id uuid;
  v_source_unit uuid;
  v_destination_unit uuid;
  v_destination_prices jsonb;
BEGIN
  IF auth.uid() IS NULL THEN RETURN jsonb_build_object('success', false, 'error', 'AUTH_REQUIRED'); END IF;
  IF NOT public.is_pos_admin() AND NOT public.can_permission('inventory.transfer.create') THEN
    RETURN jsonb_build_object('success', false, 'error', 'NOT_ALLOWED');
  END IF;
  IF p_from_warehouse_id IS NULL OR p_to_warehouse_id IS NULL OR p_from_warehouse_id = p_to_warehouse_id THEN
    RETURN jsonb_build_object('success', false, 'error', 'INVALID_WAREHOUSES');
  END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'EMPTY_CART');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.warehouses WHERE id = p_from_warehouse_id AND branch_id = p_branch_id AND is_active) THEN
    RETURN jsonb_build_object('success', false, 'error', 'SOURCE_WAREHOUSE_BRANCH_MISMATCH');
  END IF;

  SELECT branch_id INTO v_to_branch_id FROM public.warehouses WHERE id = p_to_warehouse_id AND is_active;
  IF v_to_branch_id IS NULL THEN RETURN jsonb_build_object('success', false, 'error', 'DESTINATION_WAREHOUSE_NOT_FOUND'); END IF;
  IF NOT public.user_may_access_branch(p_branch_id) OR NOT public.user_may_access_branch(v_to_branch_id) THEN
    RETURN jsonb_build_object('success', false, 'error', 'BRANCH_MISMATCH');
  END IF;

  -- Resolve every line before creating a header, so invalid input cannot leave partial transfers.
  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    v_item_type := COALESCE(NULLIF(v_item->>'item_type', ''), 'product');
    BEGIN
      v_qty := COALESCE((v_item->>'quantity')::numeric, 0);
      v_unit_cost := COALESCE((v_item->>'unit_cost')::numeric, 0);
      v_source_id := COALESCE(NULLIF(v_item->>'item_id', '')::uuid, NULLIF(v_item->>'product_id', '')::uuid, NULLIF(v_item->>'raw_material_id', '')::uuid);
      v_requested_destination_id := NULLIF(v_item->>'destination_item_id', '')::uuid;
    EXCEPTION WHEN OTHERS THEN
      RETURN jsonb_build_object('success', false, 'error', 'INVALID_ITEM');
    END;
    IF v_source_id IS NULL OR v_qty <= 0 OR v_item_type NOT IN ('product', 'raw_material') THEN
      RETURN jsonb_build_object('success', false, 'error', 'INVALID_ITEM');
    END IF;

    v_destination_id := NULL;
    IF v_item_type = 'product' THEN
      IF NOT EXISTS (SELECT 1 FROM public.products WHERE id = v_source_id AND branch_id = p_branch_id AND is_active) THEN
        RETURN jsonb_build_object('success', false, 'error', 'PRODUCT_BRANCH_MISMATCH', 'product_id', v_source_id);
      END IF;

      IF p_branch_id = v_to_branch_id THEN
        IF v_requested_destination_id IS NOT NULL AND v_requested_destination_id <> v_source_id THEN
          RETURN jsonb_build_object('success', false, 'error', 'DESTINATION_ITEM_BRANCH_MISMATCH', 'product_id', v_source_id);
        END IF;
        v_destination_id := v_source_id;
      ELSE
        IF v_requested_destination_id IS NULL THEN
          RETURN jsonb_build_object('success', false, 'error', 'DESTINATION_ITEM_REQUIRED', 'product_id', v_source_id, 'destination_branch_id', v_to_branch_id);
        END IF;
        SELECT p.id INTO v_destination_id
        FROM public.products p
        WHERE p.id = v_requested_destination_id AND p.branch_id = v_to_branch_id AND p.is_active;
        IF v_destination_id IS NULL THEN
          RETURN jsonb_build_object('success', false, 'error', 'DESTINATION_ITEM_BRANCH_MISMATCH', 'product_id', v_source_id, 'destination_item_id', v_requested_destination_id);
        END IF;
      END IF;
    ELSE
      SELECT unit_id INTO v_source_unit FROM public.raw_materials WHERE id = v_source_id AND branch_id = p_branch_id AND is_active;
      IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'error', 'RAW_MATERIAL_BRANCH_MISMATCH', 'raw_material_id', v_source_id);
      END IF;
      IF p_branch_id = v_to_branch_id THEN
        IF v_requested_destination_id IS NOT NULL AND v_requested_destination_id <> v_source_id THEN
          RETURN jsonb_build_object('success', false, 'error', 'DESTINATION_ITEM_BRANCH_MISMATCH', 'raw_material_id', v_source_id);
        END IF;
        v_requested_destination_id := v_source_id;
      END IF;
      IF v_requested_destination_id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'DESTINATION_ITEM_REQUIRED', 'raw_material_id', v_source_id, 'destination_branch_id', v_to_branch_id);
      END IF;
      SELECT r.id, r.unit_id INTO v_destination_id, v_destination_unit
      FROM public.raw_materials r
      WHERE r.id = v_requested_destination_id AND r.branch_id = v_to_branch_id AND r.is_active;
      IF v_destination_id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'DESTINATION_ITEM_BRANCH_MISMATCH', 'raw_material_id', v_source_id, 'destination_item_id', v_requested_destination_id);
      END IF;
      IF v_source_unit IS DISTINCT FROM v_destination_unit THEN
        RETURN jsonb_build_object('success',false,'error','TRANSFER_UNIT_MISMATCH');
      END IF;
    END IF;

    v_validated_items := v_validated_items || jsonb_build_array(jsonb_build_object(
      'item_type', v_item_type, 'source_id', v_source_id, 'destination_id', v_destination_id,
      'quantity', v_qty, 'unit_cost', v_unit_cost
    ));
  END LOOP;

  -- DESTINATION_RAW_PRICE_QUOTE: one canonical batch, scoped to the receiver.
  IF p_branch_id IS DISTINCT FROM v_to_branch_id THEN
    SELECT jsonb_object_agg(p.raw_material_id::text,to_jsonb(p)) INTO v_destination_prices
    FROM private.stock_count_raw_price(v_to_branch_id,ARRAY(
      SELECT DISTINCT (i->>'destination_id')::uuid FROM jsonb_array_elements(v_validated_items) i
      WHERE i->>'item_type'='raw_material'
    ),NULL) p;
  END IF;

  v_number := (public.next_document_number('transfer')->>'number')::text;
  INSERT INTO public.warehouse_transfers (transfer_number, from_warehouse_id, to_warehouse_id, branch_id, to_branch_id, reason, notes, requested_by)
  VALUES (v_number, p_from_warehouse_id, p_to_warehouse_id, p_branch_id, v_to_branch_id, p_reason, p_notes, auth.uid())
  RETURNING id INTO v_transfer_id;

  FOR v_validated_item IN SELECT * FROM jsonb_array_elements(v_validated_items) LOOP
    v_item_type := v_validated_item->>'item_type';
    v_source_id := (v_validated_item->>'source_id')::uuid;
    v_destination_id := (v_validated_item->>'destination_id')::uuid;
    v_qty := (v_validated_item->>'quantity')::numeric;
    v_unit_cost := (v_validated_item->>'unit_cost')::numeric;
    IF v_item_type = 'product' THEN
      INSERT INTO public.warehouse_transfer_items (transfer_id, product_id, destination_product_id, quantity, unit_cost)
      VALUES (v_transfer_id, v_source_id, v_destination_id, v_qty, v_unit_cost);
    ELSE
      INSERT INTO public.warehouse_transfer_items (transfer_id, raw_material_id, destination_raw_material_id, quantity, unit_cost)
      VALUES (v_transfer_id, v_source_id, v_destination_id, v_qty,
        CASE WHEN p_branch_id IS DISTINCT FROM v_to_branch_id
          THEN COALESCE((v_destination_prices->v_destination_id::text->>'unit_cost')::numeric,0)
          ELSE v_unit_cost END);
    END IF;
  END LOOP;

  RETURN jsonb_build_object('success', true, 'transfer_id', v_transfer_id, 'transfer_number', v_number, 'source_branch_id', p_branch_id, 'destination_branch_id', v_to_branch_id);
EXCEPTION WHEN OTHERS THEN
  RETURN jsonb_build_object('success', false, 'error', 'TRANSACTION_FAILED', 'detail', SQLERRM);
END;
$function$
$pinned$;
 marker constant text:=E'  -- Resolve every line before creating a header, so invalid input cannot leave partial transfers.';
 pub constant text:='public.create_warehouse_transfer(uuid,uuid,uuid,jsonb,text,text)';
 leaf constant text:='private.fiscal_transfer_request_leaf(uuid,uuid,uuid,jsonb,text,text)';
 ld text;gd text;gb text;
BEGIN
 SELECT pg_get_functiondef(p.oid),p.prosrc INTO d,body FROM pg_proc p WHERE p.oid=pub::regprocedure
 AND p.prosecdef AND pg_get_userbyid(p.proowner)='postgres'
 AND (SELECT array_agg(x::text ORDER BY x::text) FROM unnest(p.proacl)x)=ARRAY['authenticated=X/postgres','postgres=X/postgres','service_role=X/postgres'];
 IF d IS DISTINCT FROM expected OR cardinality(string_to_array(body,marker))<>2 THEN RAISE EXCEPTION 'FISCAL_TRANSFER_REQUEST_PINNED_SOURCE_DRIFT'; END IF;
 ld:=replace(d,'CREATE OR REPLACE FUNCTION public.create_warehouse_transfer(','CREATE OR REPLACE FUNCTION private.fiscal_transfer_request_leaf(');
 EXECUTE ld;
 EXECUTE 'REVOKE ALL ON FUNCTION '||leaf||' FROM PUBLIC,anon,authenticated,service_role';
 gd:=replace(d,marker,'  PERFORM private.fiscal_refuse_unbound_transfer_request(p_branch_id,v_to_branch_id);'||chr(10)||chr(10)||marker);
 gb:=replace(body,marker,'  PERFORM private.fiscal_refuse_unbound_transfer_request(p_branch_id,v_to_branch_id);'||chr(10)||chr(10)||marker);
 EXECUTE gd;
 EXECUTE format($helper$CREATE FUNCTION private.fiscal_transfer_request_source_current()
 RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $fn$
 SELECT EXISTS(SELECT 1 FROM pg_proc a,pg_proc b WHERE a.oid=%L::regprocedure AND b.oid=%L::regprocedure
 AND md5(pg_get_functiondef(a.oid))=%L AND md5(a.prosrc)=%L AND md5(pg_get_functiondef(b.oid))=%L AND md5(b.prosrc)=%L
 AND a.prosecdef AND b.prosecdef AND a.proconfig IS NOT DISTINCT FROM b.proconfig
 AND pg_get_userbyid(a.proowner)='postgres' AND pg_get_userbyid(b.proowner)='postgres'
 AND (SELECT array_agg(x::text ORDER BY x::text) FROM unnest(a.proacl)x)=ARRAY['authenticated=X/postgres','postgres=X/postgres','service_role=X/postgres']
 AND (SELECT array_agg(x::text ORDER BY x::text) FROM unnest(b.proacl)x)=ARRAY['postgres=X/postgres']) $fn$;$helper$,pub,leaf,md5(gd),md5(gb),md5(ld),md5(body));
 IF NOT private.fiscal_transfer_request_source_current() THEN RAISE EXCEPTION 'FISCAL_TRANSFER_REQUEST_TRANSFORM_DRIFT'; END IF;
END $bind$;
REVOKE ALL ON FUNCTION private.fiscal_transfer_request_source_current() FROM PUBLIC,anon,authenticated,service_role;
CREATE TABLE private.fiscal_transfer_request_intent(
 operation_id uuid PRIMARY KEY,organization_id uuid NOT NULL REFERENCES public.organizations(id),branch_id uuid NOT NULL REFERENCES public.branches(id),
 actor_id uuid NOT NULL REFERENCES public.users(id),receipt_id uuid NOT NULL REFERENCES private.fiscal_prospective_receipt(id),
 work_date date NOT NULL,request jsonb NOT NULL,transfer_id uuid NOT NULL UNIQUE REFERENCES public.warehouse_transfers(id),
 header_digest text NOT NULL,items_digest text NOT NULL,result jsonb NOT NULL,committed_revision bigint NOT NULL
);
ALTER TABLE private.fiscal_transfer_request_intent ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_transfer_request_intent FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_transfer_request_intent_immutable BEFORE UPDATE OR DELETE ON private.fiscal_transfer_request_intent
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

CREATE FUNCTION private.fiscal_transfer_request_header_digest(p_transfer uuid) RETURNS text
 LANGUAGE sql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$SELECT md5(to_jsonb(h)::text) FROM public.warehouse_transfers h WHERE id=p_transfer AND status='pending'$$;
CREATE FUNCTION private.fiscal_transfer_request_items_digest(p_transfer uuid) RETURNS text
 LANGUAGE sql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$SELECT md5(jsonb_agg(to_jsonb(i) ORDER BY i.id)::text) FROM public.warehouse_transfer_items i WHERE i.transfer_id=p_transfer$$;
REVOKE ALL ON FUNCTION private.fiscal_transfer_request_header_digest(uuid),private.fiscal_transfer_request_items_digest(uuid) FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION public.get_fiscal_transfer_request_state(p_branch_id uuid,p_from_warehouse_id uuid,p_to_warehouse_id uuid,p_items jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE d uuid;r private.fiscal_prospective_receipt%ROWTYPE;t private.fiscal_prospective_receipt%ROWTYPE;v_day date;k text;
BEGIN
 IF auth.uid() IS NULL OR NOT (public.is_pos_admin() OR public.can_permission('inventory.transfer.create')) THEN RETURN jsonb_build_object('success',false,'error','NOT_ALLOWED'); END IF;
 SELECT branch_id INTO d FROM public.warehouses WHERE id=p_to_warehouse_id AND is_active;
 IF p_branch_id IS NULL OR d IS NULL OR NOT public.user_may_access_branch(p_branch_id) OR NOT public.user_may_access_branch(d)
 OR NOT EXISTS(SELECT 1 FROM public.warehouses WHERE id=p_from_warehouse_id AND branch_id=p_branch_id AND is_active)
 THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
 SELECT * INTO r FROM private.fiscal_report_receipt_for_branch(p_branch_id);
 SELECT * INTO t FROM private.fiscal_report_receipt_for_branch(d);
 IF r.id IS NULL AND t.id IS NULL THEN RETURN jsonb_build_object('success',true,'mode','legacy'); END IF;
 IF r.id IS NULL OR r.id IS DISTINCT FROM t.id OR d<>p_branch_id OR p_from_warehouse_id=p_to_warehouse_id
 OR NOT private.fiscal_report_receipt_scope_valid(p_branch_id,r.id)
 OR jsonb_typeof(p_items) IS DISTINCT FROM 'array'
 THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_TRANSFER_REQUEST_SCOPE_UNSUPPORTED'); END IF;
 IF jsonb_array_length(p_items)<>1 THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_TRANSFER_REQUEST_SCOPE_UNSUPPORTED'); END IF;
 k:=COALESCE(NULLIF(p_items->0->>'item_type',''),'product');
 v_day:=private.fiscal_stage_current_fixed_date(r.organization_id,p_branch_id);
 IF v_day IS NULL OR v_day<=r.through_date THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_TRANSFER_REQUEST_DATE_UNKNOWN'); END IF;
 IF private.fiscal_stage_ready(r.organization_id) IS NOT TRUE OR NOT ((k='raw_material' AND private.fiscal_raw_transfer_ready(r.organization_id) IS TRUE)
 OR (k='product' AND private.fiscal_product_transfer_ready(r.organization_id) IS TRUE))
 THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_TRANSFER_REQUEST_NOT_READY'); END IF;
 RETURN jsonb_build_object('success',true,'mode','fiscal','ready',true,'business_date',v_day);
END; $$;

CREATE FUNCTION public.process_fiscal_transfer_request(p_operation_id uuid,p_branch_id uuid,p_business_date date,p_from_warehouse_id uuid,p_to_warehouse_id uuid,p_items jsonb,p_reason text,p_notes text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE;old private.fiscal_transfer_request_intent%ROWTYPE;req jsonb;state jsonb;
 v_result jsonb;tid uuid;h public.warehouse_transfers%ROWTYPE;v_day date;v_begin timestamptz;v_end timestamptz;ctx jsonb;proof jsonb;rev bigint;items_digest text;k text;
BEGIN
 IF auth.uid() IS NULL OR NOT (public.is_pos_admin() OR public.can_permission('inventory.transfer.create')) THEN RETURN jsonb_build_object('success',false,'error','NOT_ALLOWED'); END IF;
 IF p_branch_id IS NULL OR NOT public.user_may_access_branch(p_branch_id) THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
 IF p_operation_id IS NULL OR p_business_date IS NULL OR p_from_warehouse_id IS NULL OR p_to_warehouse_id IS NULL
 OR jsonb_typeof(p_items) IS DISTINCT FROM 'array' OR octet_length(p_items::text)>8192 OR octet_length(COALESCE(p_reason,''))>4096 OR octet_length(COALESCE(p_notes,''))>4096
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_REQUEST_INPUT_INVALID'); END IF;
 SELECT * INTO r FROM private.fiscal_report_receipt_for_branch(p_branch_id);
 IF r.id IS NULL OR NOT private.fiscal_report_receipt_scope_valid(p_branch_id,r.id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_RECEIPT_REQUIRED'); END IF;
 req:=jsonb_build_object('from',p_from_warehouse_id,'to',p_to_warehouse_id,'items',p_items,'reason',p_reason,'notes',p_notes);
 PERFORM pg_advisory_xact_lock(hashtextextended('fiscal-transfer-request:'||p_operation_id::text,0));
 SELECT * INTO old FROM private.fiscal_transfer_request_intent WHERE operation_id=p_operation_id;
 IF FOUND THEN
  IF old.organization_id<>r.organization_id OR old.branch_id<>p_branch_id OR old.actor_id<>auth.uid() OR old.receipt_id<>r.id OR old.work_date<>p_business_date OR old.request<>req
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_REQUEST_OPERATION_CONFLICT'); END IF;
  RETURN old.result||jsonb_build_object('replay',true);
 END IF;
 PERFORM 1 FROM private.fiscal_period_registry WHERE organization_id=r.organization_id AND branch_id=p_branch_id FOR UPDATE;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REGISTRY_REQUIRED'); END IF;
 PERFORM 1 FROM public.branch_settings WHERE branch_id=p_branch_id FOR SHARE;
 PERFORM 1 FROM public.business_day_state WHERE branch_id=p_branch_id FOR SHARE;
 state:=public.get_fiscal_transfer_request_state(p_branch_id,p_from_warehouse_id,p_to_warehouse_id,p_items);
 IF state->>'success' IS DISTINCT FROM 'true' OR state->>'ready' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error',COALESCE(state->>'error','FISCAL_TRANSFER_REQUEST_NOT_READY')); END IF;
 v_day:=(state->>'business_date')::date;
 IF v_day IS DISTINCT FROM p_business_date OR p_business_date<=r.through_date THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TRANSFER_REQUEST_DATE_UNKNOWN'); END IF;
 PERFORM private.fiscal_assert_open_date(r.organization_id,p_branch_id,v_day);
 IF NOT private.fiscal_transfer_request_source_current() THEN RAISE EXCEPTION 'FISCAL_TRANSFER_REQUEST_PINNED_SOURCE_DRIFT'; END IF;
 SELECT started_at INTO v_begin FROM public.business_day_state WHERE branch_id=p_branch_id AND business_date=v_day;
 v_end:=private.business_day_fixed_cutoff(p_branch_id,v_day);
 IF v_begin IS NULL OR v_end IS NULL OR v_begin>=v_end THEN RAISE EXCEPTION 'FISCAL_TRANSFER_REQUEST_DATE_UNKNOWN'; END IF;
 -- Exact canonical leaf performs existing item/warehouse authorization and
 -- creates a pending document, never stock/GL posting. Validate its actual
 -- pending rows using the same existing proof used at approval.
 v_result:=private.fiscal_transfer_request_leaf(p_from_warehouse_id,p_to_warehouse_id,p_branch_id,p_items,p_reason,p_notes);
 IF v_result->>'success' IS DISTINCT FROM 'true' THEN RETURN v_result; END IF;
 tid:=(v_result->>'transfer_id')::uuid;
 SELECT * INTO STRICT h FROM public.warehouse_transfers WHERE id=tid AND branch_id=p_branch_id AND to_branch_id=p_branch_id AND status='pending';
 IF h.requested_by IS DISTINCT FROM auth.uid() OR h.from_warehouse_id<>p_from_warehouse_id OR h.to_warehouse_id<>p_to_warehouse_id
 THEN RAISE EXCEPTION 'FISCAL_TRANSFER_REQUEST_SOURCE_UNKNOWN'; END IF;
 ctx:=jsonb_build_object('branch',p_branch_id,'organization',r.organization_id,'day',v_day,'start',v_begin,'end',v_end);
 k:=COALESCE(NULLIF(p_items->0->>'item_type',''),'product');
 IF k='raw_material' THEN proof:=private.fiscal_raw_transfer_validate(tid,ctx);
 ELSE proof:=private.fiscal_product_transfer_validate(tid,ctx); END IF;
 IF proof IS NULL OR EXISTS(SELECT 1 FROM public.inventory_ledger WHERE reference_id=tid AND reference_type='warehouse_transfer')
 OR EXISTS(SELECT 1 FROM public.journal_entries WHERE reference_id=tid AND reference_type='warehouse_transfer')
 THEN RAISE EXCEPTION 'FISCAL_TRANSFER_REQUEST_SOURCE_UNKNOWN'; END IF;
 items_digest:=private.fiscal_transfer_request_items_digest(tid);
 UPDATE private.fiscal_period_registry SET evidence_revision=evidence_revision+1 WHERE organization_id=r.organization_id AND branch_id=p_branch_id RETURNING evidence_revision INTO rev;
 IF rev IS NULL OR items_digest IS NULL THEN RAISE EXCEPTION 'FISCAL_TRANSFER_REQUEST_SOURCE_UNKNOWN'; END IF;
 v_result:=v_result||jsonb_build_object('replay',false,'operation_id',p_operation_id,'committed_revision',rev,'business_date',v_day);
 INSERT INTO private.fiscal_transfer_request_intent(operation_id,organization_id,branch_id,actor_id,receipt_id,work_date,request,transfer_id,header_digest,items_digest,result,committed_revision)
 VALUES(p_operation_id,r.organization_id,p_branch_id,auth.uid(),r.id,v_day,req,tid,private.fiscal_transfer_request_header_digest(tid),items_digest,v_result,rev);
 RETURN v_result;
EXCEPTION WHEN OTHERS THEN
 RAISE LOG 'fiscal transfer request failure SQLSTATE %',SQLSTATE;
 RETURN jsonb_build_object('success',false,'error',CASE WHEN SQLERRM~'^FISCAL_[A-Z0-9_]{1,100}$' THEN SQLERRM ELSE 'FISCAL_TRANSFER_REQUEST_FAILED' END);
END; $$;
REVOKE ALL ON FUNCTION public.get_fiscal_transfer_request_state(uuid,uuid,uuid,jsonb),public.process_fiscal_transfer_request(uuid,uuid,date,uuid,uuid,jsonb,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_fiscal_transfer_request_state(uuid,uuid,uuid,jsonb),public.process_fiscal_transfer_request(uuid,uuid,date,uuid,uuid,jsonb,text,text) TO authenticated;
-- A receipt-era request must have its own unchanged canonical request
-- source. The existing approval proof is still independently authoritative.
CREATE FUNCTION private.fiscal_assert_transfer_request_intent_current(p_transfer uuid,p_branch uuid,p_org uuid,p_day date)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE;i private.fiscal_transfer_request_intent%ROWTYPE;hd text;ln text;
BEGIN
 SELECT * INTO r FROM private.fiscal_prospective_receipt WHERE organization_id=p_org;
 IF NOT FOUND THEN RETURN; END IF;
 SELECT * INTO i FROM private.fiscal_transfer_request_intent WHERE transfer_id=p_transfer AND branch_id=p_branch AND organization_id=p_org AND receipt_id=r.id AND work_date=p_day;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_TRANSFER_REQUEST_INTENT_REQUIRED'; END IF;
 hd:=private.fiscal_transfer_request_header_digest(p_transfer);
 ln:=private.fiscal_transfer_request_items_digest(p_transfer);
 IF hd IS DISTINCT FROM i.header_digest OR ln IS DISTINCT FROM i.items_digest THEN RAISE EXCEPTION 'FISCAL_TRANSFER_REQUEST_SOURCE_CHANGED'; END IF;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_assert_transfer_request_intent_current(uuid,uuid,uuid,date) FROM PUBLIC,anon,authenticated,service_role;
DO $approval$
DECLARE d text;marker constant text:='RETURN jsonb_build_object(''branch'',h.branch_id,''organization'',v_org,''day'',v_day,''start'',v_start,''end'',v_end);';
BEGIN
 d:=pg_get_functiondef('private.fiscal_product_transfer_enter(uuid)'::regprocedure);
 IF cardinality(string_to_array(d,marker))<>2
 THEN RAISE EXCEPTION 'FISCAL_TRANSFER_REQUEST_APPROVAL_BINDING_DRIFT'; END IF;
 EXECUTE replace(d,marker,'IF h.created_at>=v_start AND h.created_at<v_end THEN PERFORM private.fiscal_assert_transfer_request_intent_current(p_transfer,h.branch_id,v_org,v_day); END IF;'||chr(10)||' '||marker);
END $approval$;
-- Unbound pending revisions/rejections must not change a receipt-era
-- request. Keep supported ordinary non-receipt operations unchanged.
CREATE FUNCTION private.fiscal_refuse_unbound_transfer_pending(p_transfer uuid)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE h public.warehouse_transfers%ROWTYPE;
BEGIN
 IF auth.uid() IS NULL OR NOT(public.is_pos_admin() OR public.can_permission('inventory.transfer.approve')) THEN RETURN; END IF;
 SELECT * INTO h FROM public.warehouse_transfers WHERE id=p_transfer AND status='pending';
 IF NOT FOUND THEN RETURN; END IF;
 PERFORM private.fiscal_refuse_unbound_transfer_request(h.branch_id,COALESCE(h.to_branch_id,h.branch_id));
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_refuse_unbound_transfer_pending(uuid) FROM PUBLIC,anon,authenticated,service_role;
DO $pending$
DECLARE d text;s text;marker text;
BEGIN
 FOR s,marker IN SELECT * FROM (VALUES
 ('public.revise_pending_warehouse_transfer(uuid,jsonb,jsonb)','  -- Serialize revisions and approvals by locking the same transfer header.'),
 ('public.reject_warehouse_transfer(uuid,text)','  SELECT wt.* INTO v_transfer')
 ) a(s,m) LOOP
  d:=pg_get_functiondef(s::regprocedure);
  IF cardinality(string_to_array(d,marker))<>2 OR position('inventory.transfer.approve' IN d)=0 THEN RAISE EXCEPTION 'FISCAL_TRANSFER_PENDING_SOURCE_DRIFT'; END IF;
  EXECUTE replace(d,marker,'  BEGIN PERFORM private.fiscal_refuse_unbound_transfer_pending(p_transfer_id); EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object(''success'',false,''error'',SQLERRM); END;'||chr(10)||marker);
 END LOOP;
END $pending$;

COMMIT;
