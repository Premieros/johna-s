-- Inert exact ready-product FIFO waste, direct and unified approval origins.
-- Movement valuation only: canonical waste has no observed GL posting.
BEGIN;
CREATE FUNCTION private.fiscal_product_waste_ready(p_org uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$SELECT false$$;
CREATE TABLE private.fiscal_product_waste_admission(
 operation_id uuid PRIMARY KEY,backend_pid integer NOT NULL,transaction_id text NOT NULL,actor_id uuid NOT NULL,
 branch_id uuid NOT NULL,waste_id uuid,action text NOT NULL CHECK(action IN('create','approve','reject'))
);
CREATE TABLE private.fiscal_product_waste_operation(
 operation_id uuid PRIMARY KEY,receipt_id uuid NOT NULL REFERENCES private.fiscal_prospective_receipt(id),
 organization_id uuid NOT NULL REFERENCES public.organizations(id),branch_id uuid NOT NULL REFERENCES public.branches(id),
 warehouse_id uuid NOT NULL REFERENCES public.warehouses(id),product_id uuid NOT NULL REFERENCES public.products(id),
 waste_id uuid NOT NULL REFERENCES public.waste_entries(id),actor_id uuid NOT NULL REFERENCES public.users(id),
 work_date date NOT NULL,window_start timestamptz NOT NULL,window_end timestamptz NOT NULL,
 action text NOT NULL CHECK(action IN('create','approve','reject')),origin text NOT NULL CHECK(origin IN('direct','approval_queue')),
 request jsonb NOT NULL,before_digest text,after_digest text NOT NULL,result jsonb NOT NULL,committed_revision bigint NOT NULL,
 CHECK(window_start<window_end),CHECK((action='create')=(before_digest IS NULL)),UNIQUE(waste_id,committed_revision)
);
CREATE TABLE private.fiscal_product_waste_proof(
 operation_id uuid PRIMARY KEY REFERENCES private.fiscal_product_waste_operation(operation_id),
 receipt_id uuid NOT NULL REFERENCES private.fiscal_prospective_receipt(id),waste_id uuid NOT NULL UNIQUE REFERENCES public.waste_entries(id),
 branch_id uuid NOT NULL REFERENCES public.branches(id),warehouse_id uuid NOT NULL REFERENCES public.warehouses(id),product_id uuid NOT NULL REFERENCES public.products(id),
 work_date date NOT NULL,window_start timestamptz NOT NULL,window_end timestamptz NOT NULL,quantity numeric NOT NULL CHECK(quantity>0),value numeric NOT NULL CHECK(value>0),
 before_quantity numeric NOT NULL,after_quantity numeric NOT NULL,lot_proof jsonb NOT NULL,
 ledger_id bigint NOT NULL UNIQUE REFERENCES public.inventory_ledger(id),movement_id uuid NOT NULL UNIQUE REFERENCES public.inventory_movements(id),
 ledger_digest text NOT NULL,movement_digest text NOT NULL,header_digest text NOT NULL,
 CHECK(window_start<window_end),CHECK(before_quantity-after_quantity=quantity AND after_quantity>=0)
);
ALTER TABLE private.fiscal_product_waste_admission ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.fiscal_product_waste_operation ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.fiscal_product_waste_proof ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_product_waste_admission,private.fiscal_product_waste_operation,private.fiscal_product_waste_proof FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_product_waste_operation_immutable BEFORE UPDATE OR DELETE ON private.fiscal_product_waste_operation FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE TRIGGER fiscal_product_waste_proof_immutable BEFORE UPDATE OR DELETE ON private.fiscal_product_waste_proof FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

CREATE FUNCTION private.fiscal_product_waste_permission(p_action text)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT auth.uid() IS NOT NULL AND CASE WHEN p_action='create' THEN public.can_permission('waste.create') WHEN p_action IN('approve','reject') THEN public.can_permission('waste.approve') ELSE false END
$$;
CREATE FUNCTION private.fiscal_product_waste_guard(p_action text,p_branch uuid,p_waste uuid)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE b uuid:=p_branch;org uuid;
BEGIN
 IF p_waste IS NOT NULL THEN SELECT branch_id INTO b FROM public.waste_entries WHERE id=p_waste; END IF;
 IF b IS NULL OR NOT private.fiscal_product_waste_permission(p_action) OR NOT public.user_may_access_branch(b) THEN RETURN; END IF;
 IF EXISTS(SELECT 1 FROM private.fiscal_product_waste_admission a WHERE a.backend_pid=pg_backend_pid() AND a.transaction_id=pg_current_xact_id()::text
 AND a.actor_id=auth.uid() AND a.branch_id=b AND a.waste_id IS NOT DISTINCT FROM p_waste AND a.action=p_action) THEN RETURN; END IF;
 SELECT organization_id INTO org FROM public.branches WHERE id=b AND is_active;
 PERFORM private.fiscal_refuse_unbound_stage_after_receipt(org,b);
END; $$;
CREATE FUNCTION private.fiscal_product_waste_header_digest(p_waste uuid)
RETURNS text LANGUAGE sql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$SELECT md5(to_jsonb(w)::text) FROM public.waste_entries w WHERE id=p_waste$$;
CREATE FUNCTION private.fiscal_product_waste_batches_digest(p_product uuid,p_excluded jsonb DEFAULT '[]')
RETURNS text LANGUAGE sql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
 SELECT md5(COALESCE(jsonb_agg(to_jsonb(b) ORDER BY b.id)::text,'[]')) FROM public.inventory_batches b WHERE b.product_id=p_product AND NOT (p_excluded ? b.id::text)
$$;
CREATE FUNCTION private.fiscal_product_waste_hashes(p_waste uuid,p_ledger bigint,p_movement uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
 SELECT jsonb_build_object('header',private.fiscal_product_waste_header_digest(p_waste),'ledger',(SELECT md5(to_jsonb(l)::text) FROM public.inventory_ledger l WHERE id=p_ledger),
 'movement',(SELECT md5(to_jsonb(m)::text) FROM public.inventory_movements m WHERE id=p_movement))
$$;
REVOKE ALL ON FUNCTION private.fiscal_product_waste_ready(uuid),private.fiscal_product_waste_permission(text),private.fiscal_product_waste_guard(text,uuid,uuid),
 private.fiscal_product_waste_header_digest(uuid),private.fiscal_product_waste_batches_digest(uuid,jsonb),private.fiscal_product_waste_hashes(uuid,bigint,uuid) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.get_fiscal_product_waste_state(p_action text,p_branch_id uuid,p_waste_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE b uuid:=p_branch_id;r private.fiscal_prospective_receipt%ROWTYPE;day date;w public.waste_entries%ROWTYPE;source private.fiscal_product_waste_operation%ROWTYPE;digest text;
BEGIN
 IF NOT private.fiscal_product_waste_permission(p_action) THEN RETURN jsonb_build_object('success',false,'error','NOT_ALLOWED'); END IF;
 IF p_action<>'create' THEN SELECT * INTO w FROM public.waste_entries WHERE id=p_waste_id;b:=w.branch_id; END IF;
 IF b IS NULL OR NOT public.user_may_access_branch(b) OR (p_branch_id IS NOT NULL AND p_branch_id<>b) THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
 SELECT * INTO r FROM private.fiscal_report_receipt_for_branch(b);
 IF r.id IS NULL THEN RETURN jsonb_build_object('success',true,'mode','legacy'); END IF;
 IF NOT private.fiscal_report_receipt_scope_valid(b,r.id) OR NOT private.fiscal_stage_ready(r.organization_id) OR NOT private.fiscal_product_waste_ready(r.organization_id)
 THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_PRODUCT_WASTE_NOT_READY'); END IF;
 day:=private.fiscal_stage_current_fixed_date(r.organization_id,b);
 IF day IS NULL OR day<=r.through_date OR day IS DISTINCT FROM CURRENT_DATE THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_PRODUCT_WASTE_DATE_UNVERIFIED'); END IF;
 IF p_action='create' THEN
  IF p_waste_id IS NOT NULL THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_PRODUCT_WASTE_SCOPE_UNSUPPORTED'); END IF;
 ELSE
  SELECT * INTO source FROM private.fiscal_product_waste_operation x WHERE x.receipt_id=r.id AND x.organization_id=r.organization_id AND x.branch_id=b AND x.waste_id=p_waste_id AND x.action='create' AND x.work_date=day;
  digest:=private.fiscal_product_waste_header_digest(p_waste_id);
  IF source.operation_id IS NULL OR source.after_digest IS DISTINCT FROM digest OR w.status<>'pending' OR w.product_id IS NULL OR w.raw_material_id IS NOT NULL OR w.inventory_unit_id IS NOT NULL
  OR w.warehouse_id IS DISTINCT FROM source.warehouse_id OR w.product_id IS DISTINCT FROM source.product_id
  THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_PRODUCT_WASTE_SOURCE_UNVERIFIED'); END IF;
 END IF;
 RETURN jsonb_build_object('success',true,'mode','fiscal','ready',true,'branch_id',b,'business_date',day,'source_digest',digest);
END; $$;
REVOKE ALL ON FUNCTION public.get_fiscal_product_waste_state(text,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_fiscal_product_waste_state(text,uuid,uuid) TO authenticated;

CREATE FUNCTION private.fiscal_product_waste_fifo_basis(p_branch uuid,p_wh uuid,p_product uuid,p_qty numeric)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE before numeric;remaining numeric:=p_qty;take numeric;amount numeric:=0;piece numeric;lots jsonb:='[]';excluded jsonb:='[]';lot public.inventory_batches%ROWTYPE;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.products p WHERE p.id=p_product AND p.branch_id=p_branch AND p.is_active AND p.product_type='ready')
 OR NOT EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=p_wh AND w.branch_id=p_branch AND w.is_active)
 OR EXISTS(SELECT 1 FROM public.inventory i WHERE i.product_id=p_product AND (i.branch_id IS DISTINCT FROM p_branch OR i.quantity<0))
 OR EXISTS(SELECT 1 FROM public.inventory_batches x WHERE x.product_id=p_product AND (x.branch_id IS DISTINCT FROM p_branch OR x.quantity<0 OR x.warehouse_id IS NULL))
 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_WASTE_SCOPE_UNSUPPORTED'; END IF;
 PERFORM 1 FROM public.products WHERE id=p_product AND branch_id=p_branch AND is_active AND product_type='ready' FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_PRODUCT_WASTE_SCOPE_UNSUPPORTED'; END IF;
 PERFORM 1 FROM public.warehouses WHERE id=p_wh AND branch_id=p_branch AND is_active FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_PRODUCT_WASTE_SCOPE_UNSUPPORTED'; END IF;
 PERFORM 1 FROM public.inventory WHERE product_id=p_product ORDER BY id FOR UPDATE;
 PERFORM 1 FROM public.inventory_batches WHERE product_id=p_product ORDER BY id FOR UPDATE;
 IF EXISTS(SELECT 1 FROM public.inventory i WHERE i.product_id=p_product AND (i.branch_id IS DISTINCT FROM p_branch OR i.quantity<0))
 OR EXISTS(SELECT 1 FROM public.inventory_batches x WHERE x.product_id=p_product AND (x.branch_id IS DISTINCT FROM p_branch OR x.quantity<0 OR x.warehouse_id IS NULL))
 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_WASTE_SCOPE_UNSUPPORTED'; END IF;
 SELECT quantity INTO before FROM public.inventory WHERE product_id=p_product AND branch_id=p_branch AND warehouse_id=p_wh;
 IF NOT FOUND OR (SELECT count(*) FROM public.inventory WHERE product_id=p_product AND branch_id=p_branch AND warehouse_id=p_wh)<>1
 OR before<p_qty OR before IS DISTINCT FROM (SELECT COALESCE(sum(quantity),0) FROM public.inventory_batches WHERE product_id=p_product AND branch_id=p_branch AND warehouse_id=p_wh)
 OR (SELECT count(*) FROM public.inventory_batches WHERE product_id=p_product)>500
 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_WASTE_STOCK_UNVERIFIED'; END IF;
 FOR lot IN SELECT * FROM public.inventory_batches x WHERE x.product_id=p_product AND x.branch_id=p_branch AND x.warehouse_id=p_wh AND x.quantity>0
 ORDER BY x.expiry_date NULLS LAST,x.created_at,x.id LOOP
  EXIT WHEN remaining<=0;take:=least(remaining,lot.quantity);piece:=take*lot.unit_cost;
  IF lot.unit_cost IS NULL OR lot.unit_cost<=0 OR piece<>round(piece,6) THEN RAISE EXCEPTION 'FISCAL_PRODUCT_WASTE_FIFO_PRICE_UNVERIFIED'; END IF;
  lots:=lots||jsonb_build_array(jsonb_build_object('lot_id',lot.id,'before',to_jsonb(lot),'take',take,'unit_cost',lot.unit_cost,'value',piece));
  excluded:=excluded||jsonb_build_array(lot.id::text);amount:=amount+piece;remaining:=remaining-take;
 END LOOP;
 IF remaining<>0 OR amount<=0 OR amount>=10000000000 OR round(amount,2)<=0 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_WASTE_FIFO_UNVERIFIED'; END IF;
 RETURN jsonb_build_object('before',before,'lots',lots,'excluded',excluded,'unchanged_digest',private.fiscal_product_waste_batches_digest(p_product,excluded),
 'expected_value',round(amount,2),'weighted_cost',round(amount/p_qty,6),'display_cost',round(round(amount/p_qty,6),2));
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_product_waste_fifo_basis(uuid,uuid,uuid,numeric) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.process_fiscal_product_waste_action(p_operation_id uuid,p_action text,p_origin text,p_branch_id uuid,p_waste_id uuid,p_business_date date,p_expected_digest text,p_payload jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE b uuid:=p_branch_id;r private.fiscal_prospective_receipt%ROWTYPE;old private.fiscal_product_waste_operation%ROWTYPE;
 w public.waste_entries%ROWTYPE;before_digest text;after_digest text;state jsonb;req jsonb;locked jsonb;day date;start_at timestamptz;cutoff timestamptz;rev bigint;affected integer;
 wid uuid:=p_waste_id;wh uuid;prod uuid;cat uuid;qty numeric;estimate numeric;v_type text;reason text;expected text;basis jsonb;v_result jsonb;proof jsonb:='[]';x jsonb;lot public.inventory_batches%ROWTYPE;
 l public.inventory_ledger%ROWTYPE;m public.inventory_movements%ROWTYPE;hashes jsonb;v_value numeric;v_before numeric;allowed text[];
BEGIN
 IF p_action NOT IN('create','approve','reject') OR p_origin NOT IN('direct','approval_queue') OR (p_action='create' AND p_origin<>'direct') OR NOT private.fiscal_product_waste_permission(p_action)
 THEN RETURN jsonb_build_object('success',false,'error','NOT_ALLOWED'); END IF;
 IF p_operation_id IS NULL OR p_business_date IS NULL OR jsonb_typeof(p_payload) IS DISTINCT FROM 'object' OR octet_length(p_payload::text)>8000
 OR (p_action='create' AND (p_waste_id IS NOT NULL OR p_expected_digest IS NOT NULL))
 OR (p_action<>'create' AND (p_waste_id IS NULL OR NOT COALESCE(p_expected_digest~'^[0-9a-f]{32}$',false)))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_WASTE_INPUT_UNSUPPORTED'); END IF;
 allowed:=CASE WHEN p_action='create' THEN ARRAY['warehouse_id','product_id','inventory_unit_id','waste_category_id','waste_type','quantity','estimate','reason'] ELSE ARRAY['reason'] END;
 IF EXISTS(SELECT 1 FROM jsonb_object_keys(p_payload) k WHERE NOT k=ANY(allowed)) OR length(COALESCE(p_payload->>'reason',''))>500
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_WASTE_INPUT_UNSUPPORTED'); END IF;
 reason:=p_payload->>'reason';
 IF p_action<>'create' THEN SELECT * INTO w FROM public.waste_entries WHERE id=p_waste_id;b:=w.branch_id; END IF;
 IF b IS NULL OR NOT public.user_may_access_branch(b) OR (p_branch_id IS NOT NULL AND p_branch_id<>b) THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
 SELECT * INTO r FROM private.fiscal_report_receipt_for_branch(b);
 IF r.id IS NULL OR NOT private.fiscal_report_receipt_scope_valid(b,r.id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_RECEIPT_REQUIRED'); END IF;
 req:=jsonb_build_object('action',p_action,'origin',p_origin,'branch',p_branch_id,'waste',p_waste_id,'date',p_business_date,'digest',p_expected_digest,'payload',p_payload);
 PERFORM pg_advisory_xact_lock(hashtextextended('fiscal-product-waste:'||p_operation_id::text,0));
 SELECT * INTO old FROM private.fiscal_product_waste_operation WHERE operation_id=p_operation_id;
 IF FOUND THEN
  IF old.receipt_id<>r.id OR old.branch_id<>b OR old.actor_id<>auth.uid() OR old.work_date<>p_business_date OR old.request<>req
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_WASTE_OPERATION_CONFLICT'); END IF;
  RETURN old.result||jsonb_build_object('replay',true);
 END IF;
 locked:=private.fiscal_scope_revisions(r.organization_id,ARRAY[b]);
 IF locked IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN'); END IF;
 PERFORM 1 FROM public.branch_settings WHERE branch_id=b FOR SHARE;
 PERFORM 1 FROM public.business_day_state WHERE branch_id=b FOR SHARE;
 IF wid IS NOT NULL THEN PERFORM 1 FROM public.waste_entries WHERE id=wid AND branch_id=b FOR UPDATE; END IF;
 state:=public.get_fiscal_product_waste_state(p_action,p_branch_id,p_waste_id);
 IF state->>'success' IS DISTINCT FROM 'true' OR state->>'ready' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error',COALESCE(state->>'error','FISCAL_PRODUCT_WASTE_NOT_READY')); END IF;
 day:=(state->>'business_date')::date;before_digest:=state->>'source_digest';
 IF day IS DISTINCT FROM p_business_date OR before_digest IS DISTINCT FROM p_expected_digest THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_WASTE_SOURCE_CHANGED'); END IF;
 IF NOT private.fiscal_product_waste_sources_current() THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_WASTE_SOURCE_DRIFT'); END IF;
 PERFORM private.fiscal_assert_open_date(r.organization_id,b,day);
 SELECT started_at INTO start_at FROM public.business_day_state WHERE branch_id=b AND business_date=day;
 cutoff:=private.business_day_fixed_cutoff(b,day);
 IF start_at IS NULL OR cutoff IS NULL OR start_at>=cutoff OR transaction_timestamp()<start_at OR statement_timestamp()>=cutoff
 OR (day=r.through_date+1 AND (NOT COALESCE(pg_input_is_valid(r.final_boundaries->b::text->>'window_end','timestamp with time zone'),false) OR start_at IS DISTINCT FROM (r.final_boundaries->b::text->>'window_end')::timestamptz))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_WASTE_DATE_UNVERIFIED'); END IF;
 IF p_action='create' THEN
  IF p_payload->>'inventory_unit_id' IS NOT NULL OR NOT COALESCE(pg_input_is_valid(p_payload->>'product_id','uuid'),false)
  OR NOT COALESCE(pg_input_is_valid(p_payload->>'warehouse_id','uuid'),false) OR NOT COALESCE(pg_input_is_valid(p_payload->>'waste_category_id','uuid'),false)
  OR p_payload->>'waste_type' IS NULL OR p_payload->>'waste_type' NOT IN('finished_good','expired','damaged')
  OR jsonb_typeof(p_payload->'quantity') IS DISTINCT FROM 'number' OR jsonb_typeof(p_payload->'estimate') IS DISTINCT FROM 'number'
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_WASTE_SCOPE_UNSUPPORTED'); END IF;
  wh:=(p_payload->>'warehouse_id')::uuid;prod:=(p_payload->>'product_id')::uuid;cat:=(p_payload->>'waste_category_id')::uuid;
  qty:=(p_payload->>'quantity')::numeric;estimate:=(p_payload->>'estimate')::numeric;v_type:=p_payload->>'waste_type';
  IF qty<=0 OR qty>1000000 OR qty<>round(qty,4) OR estimate<0 OR estimate>1000000 OR estimate<>round(estimate,2)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_WASTE_INPUT_UNSUPPORTED'); END IF;
  PERFORM 1 FROM public.warehouses WHERE id=wh AND branch_id=b AND is_active FOR SHARE;IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','WAREHOUSE_BRANCH_MISMATCH'); END IF;
  PERFORM 1 FROM public.products WHERE id=prod AND branch_id=b AND product_type='ready' AND is_active FOR SHARE;IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_WASTE_SCOPE_UNSUPPORTED'); END IF;
  PERFORM 1 FROM public.waste_categories WHERE id=cat AND is_active FOR SHARE;IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','WASTE_CATEGORY_NOT_FOUND'); END IF;
  expected:='pending';
 ELSE
  SELECT * INTO STRICT w FROM public.waste_entries WHERE id=wid AND branch_id=b AND status='pending';
  wh:=w.warehouse_id;prod:=w.product_id;qty:=w.quantity;expected:=CASE WHEN p_action='approve' THEN 'approved' ELSE 'rejected' END;
  IF p_action='approve' THEN basis:=private.fiscal_product_waste_fifo_basis(b,wh,prod,qty); END IF;
 END IF;
 IF wid IS NOT NULL AND (EXISTS(SELECT 1 FROM public.inventory_ledger WHERE reference_type='waste' AND reference_id=wid)
 OR EXISTS(SELECT 1 FROM public.inventory_movements WHERE movement_type='waste' AND reference_id=wid)
 OR EXISTS(SELECT 1 FROM public.journal_entries WHERE reference_type='waste' AND reference_id=wid))
 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_WASTE_SOURCE_CHANGED'; END IF;
 INSERT INTO private.fiscal_product_waste_admission(operation_id,backend_pid,transaction_id,actor_id,branch_id,waste_id,action)
 VALUES(p_operation_id,pg_backend_pid(),pg_current_xact_id()::text,auth.uid(),b,wid,p_action);
 IF p_action='create' THEN
  wid:=public.create_waste_entry(b,cat,v_type,qty,estimate,reason,NULL,NULL,prod,wh,NULL);
  v_result:=jsonb_build_object('success',true,'waste_id',wid,'status','pending');
 ELSIF p_origin='approval_queue' THEN
  v_result:=public.decide_operational_approval('waste',wid,p_action='approve',reason);
  IF v_result->>'success' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'FISCAL_PRODUCT_WASTE_NATIVE_FAILED'; END IF;
 ELSE
  PERFORM public.approve_waste(wid,p_action='approve',reason);
  v_result:=jsonb_build_object('success',true,'waste_id',wid,'status',expected);
 END IF;
 DELETE FROM private.fiscal_product_waste_admission WHERE operation_id=p_operation_id;
 SELECT * INTO STRICT w FROM public.waste_entries WHERE id=wid AND branch_id=b AND warehouse_id=wh AND product_id=prod AND status=expected;
 IF w.quantity<>qty OR w.raw_material_id IS NOT NULL OR w.inventory_unit_id IS NOT NULL OR w.created_at<start_at OR w.created_at>=cutoff
 OR (p_action='create' AND (w.created_by IS DISTINCT FROM auth.uid() OR w.employee_id IS DISTINCT FROM auth.uid() OR w.unit_cost<>estimate OR w.approved_total_cost IS NOT NULL OR w.waste_category_id IS DISTINCT FROM cat OR w.waste_type IS DISTINCT FROM v_type OR w.reason IS DISTINCT FROM NULLIF(btrim(reason),'')))
 OR (p_action='reject' AND w.rejection_reason IS DISTINCT FROM reason)
 OR (p_action<>'create' AND (w.approved_by IS DISTINCT FROM auth.uid() OR w.approved_at IS NULL OR w.approved_at<start_at OR w.approved_at>=cutoff))
 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_WASTE_SOURCE_CHANGED'; END IF;
 IF p_action='approve' THEN
  v_before:=(basis->>'before')::numeric;v_value:=(basis->>'expected_value')::numeric;
  FOR x IN SELECT z FROM jsonb_array_elements(basis->'lots') z LOOP
   SELECT * INTO STRICT lot FROM public.inventory_batches WHERE id=(x->>'lot_id')::uuid;
   IF lot.quantity IS DISTINCT FROM (x->'before'->>'quantity')::numeric-(x->>'take')::numeric
   OR (to_jsonb(lot)-'quantity') IS DISTINCT FROM (x->'before'-'quantity')
   THEN RAISE EXCEPTION 'FISCAL_PRODUCT_WASTE_FIFO_UNVERIFIED'; END IF;
   proof:=proof||jsonb_build_array(jsonb_build_object('lot_id',lot.id,'before_quantity',(x->'before'->>'quantity')::numeric,'after_quantity',lot.quantity,'taken',(x->>'take')::numeric,'unit_cost',(x->>'unit_cost')::numeric,'value',(x->>'value')::numeric));
  END LOOP;
  IF private.fiscal_product_waste_batches_digest(prod,basis->'excluded') IS DISTINCT FROM basis->>'unchanged_digest'
  OR (SELECT quantity FROM public.inventory WHERE product_id=prod AND branch_id=b AND warehouse_id=wh) IS DISTINCT FROM v_before-qty
  OR w.approved_total_cost IS DISTINCT FROM v_value OR w.unit_cost IS DISTINCT FROM (basis->>'display_cost')::numeric
  THEN RAISE EXCEPTION 'FISCAL_PRODUCT_WASTE_FIFO_UNVERIFIED'; END IF;
  SELECT * INTO STRICT l FROM public.inventory_ledger WHERE reference_type='waste' AND reference_id=wid;
  SELECT * INTO STRICT m FROM public.inventory_movements WHERE movement_type='waste' AND reference_id=wid;
  IF l.branch_id<>b OR l.warehouse_id<>wh OR l.product_id<>prod OR l.raw_material_id IS NOT NULL OR l.entry_type<>'waste'
  OR l.quantity<>-qty OR l.before_qty<>v_before OR l.after_qty<>v_before-qty OR l.unit_cost IS DISTINCT FROM (basis->>'weighted_cost')::numeric OR l.total_cost<>-v_value
  OR l.created_by IS DISTINCT FROM auth.uid() OR l.created_at<start_at OR l.created_at>=cutoff
  OR m.branch_id<>b OR m.warehouse_id<>wh OR m.product_id<>prod OR m.quantity<>-qty OR m.created_at<start_at OR m.created_at>=cutoff
  THEN RAISE EXCEPTION 'FISCAL_PRODUCT_WASTE_MOVEMENT_UNVERIFIED'; END IF;
  hashes:=private.fiscal_product_waste_hashes(wid,l.id,m.id);
  IF hashes->>'header' IS NULL OR hashes->>'ledger' IS NULL OR hashes->>'movement' IS NULL THEN RAISE EXCEPTION 'FISCAL_PRODUCT_WASTE_SOURCE_CHANGED'; END IF;
 ELSE
  IF EXISTS(SELECT 1 FROM public.inventory_ledger WHERE reference_type='waste' AND reference_id=wid)
  OR EXISTS(SELECT 1 FROM public.inventory_movements WHERE movement_type='waste' AND reference_id=wid)
  THEN RAISE EXCEPTION 'FISCAL_PRODUCT_WASTE_SOURCE_CHANGED'; END IF;
 END IF;
 -- Canonical waste is inventory movement, not a journal. Do not fabricate one
 -- or treat its value as a certified GL reconciliation.
 IF EXISTS(SELECT 1 FROM public.journal_entries WHERE reference_type='waste' AND reference_id=wid)
 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_WASTE_GL_SOURCE_UNSUPPORTED'; END IF;
 after_digest:=private.fiscal_product_waste_header_digest(wid);
 IF after_digest IS NULL OR after_digest IS NOT DISTINCT FROM before_digest OR private.fiscal_stage_current_fixed_date(r.organization_id,b) IS DISTINCT FROM day
 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_WASTE_SOURCE_CHANGED'; END IF;
 rev:=(locked->>b::text)::bigint;
 UPDATE private.fiscal_period_registry f SET evidence_revision=evidence_revision+1 WHERE f.organization_id=r.organization_id AND f.branch_id=b AND f.evidence_revision=rev;
 GET DIAGNOSTICS affected=ROW_COUNT;IF affected<>1 THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 v_result:=v_result||jsonb_build_object('waste_id',wid,'replay',false,'operation_id',p_operation_id,'business_date',day,'committed_revision',rev+1,'recorded_value',v_value,'gl_posted',false);
 INSERT INTO private.fiscal_product_waste_operation(operation_id,receipt_id,organization_id,branch_id,warehouse_id,product_id,waste_id,actor_id,work_date,window_start,window_end,action,origin,request,before_digest,after_digest,result,committed_revision)
 VALUES(p_operation_id,r.id,r.organization_id,b,wh,prod,wid,auth.uid(),day,start_at,cutoff,p_action,p_origin,req,before_digest,after_digest,v_result,rev+1);
 IF p_action='approve' THEN
 INSERT INTO private.fiscal_product_waste_proof(operation_id,receipt_id,waste_id,branch_id,warehouse_id,product_id,work_date,window_start,window_end,quantity,value,before_quantity,after_quantity,lot_proof,ledger_id,movement_id,ledger_digest,movement_digest,header_digest)
 VALUES(p_operation_id,r.id,wid,b,wh,prod,day,start_at,cutoff,qty,v_value,v_before,v_before-qty,proof,l.id,m.id,hashes->>'ledger',hashes->>'movement',hashes->>'header');
 END IF;
 RETURN v_result;
EXCEPTION WHEN OTHERS THEN
 RAISE LOG 'fiscal product waste failed SQLSTATE %',SQLSTATE;
 RETURN jsonb_build_object('success',false,'error',CASE WHEN SQLERRM~'^[A-Z][A-Z0-9_]{1,100}$' THEN SQLERRM ELSE 'FISCAL_PRODUCT_WASTE_FAILED' END);
END; $$;
REVOKE ALL ON FUNCTION public.process_fiscal_product_waste_action(uuid,text,text,uuid,uuid,date,text,jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.process_fiscal_product_waste_action(uuid,text,text,uuid,uuid,date,text,jsonb) TO authenticated;

DO $waste_bind$
DECLARE x record;d text;acl jsonb;cfg jsonb;
BEGIN
 FOR x IN SELECT * FROM (VALUES
 ('public.create_waste_entry(uuid,uuid,text,numeric,numeric,text,uuid,uuid,uuid,uuid,uuid)','PERFORM private.fiscal_refuse_unbound_backoffice_branch(p_branch_id,''waste.create'');','PERFORM private.fiscal_product_waste_guard(''create'',p_branch_id,NULL::uuid);'),
 ('public.approve_waste(uuid,boolean,text)','PERFORM private.fiscal_refuse_unbound_backoffice_branch((SELECT branch_id FROM public.waste_entries WHERE id=p_waste_id),''waste.approve'');','PERFORM private.fiscal_product_waste_guard(CASE WHEN p_approve THEN ''approve'' ELSE ''reject'' END,NULL::uuid,p_waste_id);')
 ) v(sig,anchor,replacement) LOOP
  SELECT pg_get_functiondef(p.oid),to_jsonb(p.proacl),to_jsonb(p.proconfig) INTO d,acl,cfg FROM pg_proc p WHERE p.oid=x.sig::regprocedure AND p.prosecdef AND pg_get_userbyid(p.proowner)='postgres';
  IF NOT FOUND OR cardinality(string_to_array(d,x.anchor))<>2 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_WASTE_SOURCE_DRIFT:%',x.sig; END IF;
  EXECUTE replace(d,x.anchor,x.replacement);
  IF NOT EXISTS(SELECT 1 FROM pg_proc p WHERE p.oid=x.sig::regprocedure AND to_jsonb(p.proacl) IS NOT DISTINCT FROM acl AND to_jsonb(p.proconfig) IS NOT DISTINCT FROM cfg) THEN RAISE EXCEPTION 'FISCAL_PRODUCT_WASTE_ACL_DRIFT:%',x.sig; END IF;
 END LOOP;
END $waste_bind$;
DO $retired_direct$
DECLARE d text;acl jsonb;cfg jsonb;
 marker constant text:='SELECT name INTO v_unit_name FROM public.inventory_units WHERE id=p_unit_id AND unit_type=''manufactured'' AND is_active=true AND (branch_id=p_branch_id OR branch_id IS NULL);';
BEGIN
 SELECT pg_get_functiondef(p.oid),to_jsonb(p.proacl),to_jsonb(p.proconfig) INTO d,acl,cfg
 FROM pg_proc p WHERE p.oid='public.produce_inventory_unit(uuid,numeric,uuid,uuid,text)'::regprocedure AND p.prosecdef AND pg_get_userbyid(p.proowner)='postgres';
 IF NOT FOUND OR cardinality(string_to_array(d,marker))<>2 OR position('PRODUCTION_NOT_ALLOWED' IN d)=0 OR position('WAREHOUSE_NOT_FOUND' IN d)=0
 THEN RAISE EXCEPTION 'FISCAL_RETIRED_PRODUCTION_SOURCE_DRIFT'; END IF;
 -- After the exact application/service and warehouse integrity checks,
 -- refuse new unbound receipt-era manufacture. No new production feature.
 EXECUTE replace(d,marker,$m$PERFORM private.fiscal_refuse_unbound_stage_after_receipt((SELECT organization_id FROM public.branches WHERE id=p_branch_id),p_branch_id);
  $m$||marker);
 IF NOT EXISTS(SELECT 1 FROM pg_proc p WHERE p.oid='public.produce_inventory_unit(uuid,numeric,uuid,uuid,text)'::regprocedure AND to_jsonb(p.proacl) IS NOT DISTINCT FROM acl AND to_jsonb(p.proconfig) IS NOT DISTINCT FROM cfg)
 THEN RAISE EXCEPTION 'FISCAL_RETIRED_PRODUCTION_ACL_DRIFT'; END IF;
END $retired_direct$;
DO $waste_pins$
DECLARE pins jsonb;
BEGIN
 SELECT jsonb_agg(jsonb_build_object('signature',s,'definition',md5(pg_get_functiondef(s::regprocedure)),'acl',COALESCE(to_jsonb(p.proacl),'null'::jsonb),'config',COALESCE(to_jsonb(p.proconfig),'null'::jsonb)) ORDER BY s) INTO pins
 FROM (VALUES ('public.create_waste_entry(uuid,uuid,text,numeric,numeric,text,uuid,uuid,uuid,uuid,uuid)'),('public.approve_waste(uuid,boolean,text)'),('public.decide_operational_approval(text,uuid,boolean,text)')) v(s) JOIN pg_proc p ON p.oid=s::regprocedure;
 IF jsonb_array_length(pins)<>3 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_WASTE_SOURCE_DRIFT'; END IF;
 EXECUTE format($helper$CREATE FUNCTION private.fiscal_product_waste_sources_current() RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $fn$
 SELECT NOT EXISTS(SELECT 1 FROM jsonb_array_elements(%L::jsonb) x LEFT JOIN pg_proc p ON p.oid=to_regprocedure(x->>'signature')
 WHERE p.oid IS NULL OR md5(pg_get_functiondef(p.oid)) IS DISTINCT FROM x->>'definition' OR COALESCE(to_jsonb(p.proacl),'null'::jsonb) IS DISTINCT FROM x->'acl'
 OR COALESCE(to_jsonb(p.proconfig),'null'::jsonb) IS DISTINCT FROM x->'config' OR NOT p.prosecdef OR pg_get_userbyid(p.proowner)<>'postgres' OR has_function_privilege('anon',p.oid,'EXECUTE')) $fn$;$helper$,pins::text);
END $waste_pins$;
REVOKE ALL ON FUNCTION private.fiscal_product_waste_sources_current() FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.fiscal_recorded_product_waste_movements(p_receipt uuid,p_branch uuid,p_wh uuid,p_product uuid,p_day date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE;f private.fiscal_product_waste_proof%ROWTYPE;hashes jsonb;n integer:=0;qty numeric:=0;value numeric:=0;v_start timestamptz;v_end timestamptz;
BEGIN
 IF auth.uid() IS NULL OR NOT public.can_review_fiscal_period(p_branch) OR NOT public.user_may_access_branch(p_branch) OR NOT public.can_permission('inventory.ledger.view')
 OR NOT public.can_permission('inventory.view') OR NOT public.can_permission('warehouses.view') OR p_wh IS NULL OR p_product IS NULL OR p_day IS NULL
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_WASTE_REPORT_ACCESS_REQUIRED'); END IF;
 SELECT * INTO r FROM private.fiscal_prospective_receipt WHERE id=p_receipt;
 IF NOT FOUND OR NOT private.fiscal_stage_owner(r.organization_id) OR NOT private.fiscal_report_receipt_scope_valid(p_branch,r.id)
 OR p_day<>r.through_date+1 OR private.fiscal_old_daily_report_guard(p_branch,r.through_date,NULL)->>'success' IS DISTINCT FROM 'true'
 OR NOT COALESCE(pg_input_is_valid(r.final_boundaries->p_branch::text->>'window_end','timestamp with time zone'),false)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_WASTE_REPORT_BOUNDARY_UNVERIFIED'); END IF;
 v_start:=(r.final_boundaries->p_branch::text->>'window_end')::timestamptz;
 SELECT min(window_end) INTO v_end FROM private.fiscal_product_waste_proof WHERE receipt_id=r.id AND branch_id=p_branch AND warehouse_id=p_wh AND product_id=p_product AND work_date=p_day;
 IF v_end IS NOT NULL AND (v_end<=v_start OR EXISTS(SELECT 1 FROM private.fiscal_product_waste_proof x WHERE x.receipt_id=r.id AND x.branch_id=p_branch AND x.warehouse_id=p_wh AND x.product_id=p_product AND x.work_date=p_day AND (x.window_start<>v_start OR x.window_end<>v_end)))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_WASTE_REPORT_WINDOW_UNVERIFIED'); END IF;
 IF EXISTS(SELECT 1 FROM public.inventory_ledger l WHERE l.branch_id=p_branch AND l.warehouse_id=p_wh AND l.product_id=p_product AND l.reference_type='waste' AND l.created_at>=v_start AND (v_end IS NULL OR l.created_at<v_end)
 AND NOT EXISTS(SELECT 1 FROM private.fiscal_product_waste_proof z WHERE z.receipt_id=r.id AND z.branch_id=p_branch AND z.warehouse_id=p_wh AND z.product_id=p_product AND z.ledger_id=l.id))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_WASTE_REPORT_UNBOUND_MOVEMENT'); END IF;
 FOR f IN SELECT * FROM private.fiscal_product_waste_proof WHERE receipt_id=r.id AND branch_id=p_branch AND warehouse_id=p_wh AND product_id=p_product AND work_date=p_day ORDER BY waste_id LOOP
  n:=n+1;IF n>500 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_WASTE_REPORT_LIMIT'); END IF;
  hashes:=private.fiscal_product_waste_hashes(f.waste_id,f.ledger_id,f.movement_id);
  IF hashes->>'header' IS DISTINCT FROM f.header_digest OR hashes->>'ledger' IS DISTINCT FROM f.ledger_digest OR hashes->>'movement' IS DISTINCT FROM f.movement_digest
  OR NOT EXISTS(SELECT 1 FROM public.waste_entries w WHERE w.id=f.waste_id AND w.branch_id=p_branch AND w.warehouse_id=p_wh AND w.product_id=p_product AND w.status='approved' AND w.approved_total_cost=f.value AND w.quantity=f.quantity)
  OR NOT EXISTS(SELECT 1 FROM public.inventory_ledger l WHERE l.id=f.ledger_id AND l.reference_id=f.waste_id AND l.reference_type='waste' AND l.quantity=-f.quantity AND l.total_cost=-f.value AND l.created_at>=v_start AND l.created_at<v_end)
  OR (SELECT sum((x->>'taken')::numeric) FROM jsonb_array_elements(f.lot_proof)x) IS DISTINCT FROM f.quantity
  OR (SELECT round(sum((x->>'value')::numeric),2) FROM jsonb_array_elements(f.lot_proof)x) IS DISTINCT FROM f.value
  OR EXISTS(SELECT 1 FROM public.journal_entries WHERE reference_type='waste' AND reference_id=f.waste_id)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PRODUCT_WASTE_REPORT_SOURCE_CHANGED'); END IF;
  qty:=qty+f.quantity;value:=value+f.value;
 END LOOP;
 RETURN jsonb_build_object('success',true,'recorded_waste_available',n>0,'recorded_waste_documents',n,'recorded_quantity_removed',CASE WHEN n>0 THEN qty END,
 'recorded_fifo_value',CASE WHEN n>0 THEN value END,'gl_posted',false,'opening_assessed',false,'full_balance',false);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_recorded_product_waste_movements(uuid,uuid,uuid,uuid,date) FROM PUBLIC,anon,authenticated,service_role;
DO $report$
DECLARE d text;anchor constant text:=$m$'recorded_procurement_grn_movement',CASE WHEN side='new' AND v_kind='product' AND p_warehouse_id IS NOT NULL THEN private.fiscal_recorded_procurement_grn_movements(r.id,p_branch_id,p_warehouse_id,p_item_id,p_to) ELSE NULL END,'full_quantity',NULL,'full_value',NULL);$m$;
BEGIN
 d:=pg_get_functiondef('public.get_fiscal_recorded_financial_archive(uuid,date,date,text,uuid,text,uuid,uuid)'::regprocedure);
 IF cardinality(string_to_array(d,anchor))<>2 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_WASTE_REPORT_SOURCE_DRIFT'; END IF;
 EXECUTE replace(d,anchor,$m$'recorded_procurement_grn_movement',CASE WHEN side='new' AND v_kind='product' AND p_warehouse_id IS NOT NULL THEN private.fiscal_recorded_procurement_grn_movements(r.id,p_branch_id,p_warehouse_id,p_item_id,p_to) ELSE NULL END,
 'recorded_product_waste_movement',CASE WHEN side='new' AND v_kind='product' AND p_warehouse_id IS NOT NULL THEN private.fiscal_recorded_product_waste_movements(r.id,p_branch_id,p_warehouse_id,p_item_id,p_to) ELSE NULL END,'full_quantity',NULL,'full_value',NULL);$m$);
END $report$;
COMMIT;
