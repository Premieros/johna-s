-- Private prospective multi-line raw count: exact same-day canonical document,
-- one native net variance journal, latest approved price per line, no debt/unknown
-- source/zero net or mixed product path. Independent readiness remains false.
BEGIN;
CREATE FUNCTION private.fiscal_raw_multicount_apply_ready(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$SELECT false$$;
CREATE TABLE private.fiscal_raw_multicount_apply_source(
 stock_count_id uuid NOT NULL REFERENCES public.stock_counts(id),
 organization_id uuid NOT NULL REFERENCES public.organizations(id),branch_id uuid NOT NULL REFERENCES public.branches(id),warehouse_id uuid NOT NULL REFERENCES public.warehouses(id),
 raw_material_id uuid NOT NULL REFERENCES public.raw_materials(id),stock_count_item_id uuid PRIMARY KEY REFERENCES public.stock_count_items(id),
 unit_id uuid NOT NULL REFERENCES public.measurement_units(id),source_batch_id uuid NOT NULL REFERENCES public.raw_material_batches(id),
 effective_date date NOT NULL,window_start timestamptz NOT NULL,window_end timestamptz NOT NULL,counted_at timestamptz NOT NULL,applied_at timestamptz NOT NULL,
 CHECK(window_start<window_end AND counted_at>=window_start AND counted_at<window_end AND applied_at>=counted_at AND applied_at<window_end),
 before_quantity numeric NOT NULL,counted_quantity numeric NOT NULL,approved_unit_cost numeric NOT NULL CHECK(approved_unit_cost>0),
 approved_price_source text NOT NULL CHECK(approved_price_source IN('purchase','pricing','stock_count')),
 approved_price_at timestamptz NOT NULL,approved_price_ref text NOT NULL,
 ledger_id bigint NOT NULL UNIQUE REFERENCES public.inventory_ledger(id),journal_id uuid NOT NULL REFERENCES public.journal_entries(id),
 rm_account_id uuid NOT NULL REFERENCES public.chart_of_accounts(id),variance_account_id uuid NOT NULL REFERENCES public.chart_of_accounts(id),CHECK(rm_account_id<>variance_account_id),
 CHECK(before_quantity>=0 AND counted_quantity>=0 AND before_quantity<>counted_quantity)
);
ALTER TABLE private.fiscal_raw_multicount_apply_source ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_raw_multicount_apply_source FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_raw_multicount_apply_source_immutable BEFORE UPDATE OR DELETE ON private.fiscal_raw_multicount_apply_source FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE FUNCTION private.fiscal_raw_multicount_validate_line(p_count uuid,p_item uuid,p_context jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE h public.stock_counts%ROWTYPE;i public.stock_count_items%ROWTYPE;b public.raw_material_batches%ROWTYPE;
 v_org uuid;v_branch uuid;v_day date;v_start timestamptz;v_end timestamptz;v_unit uuid;v_price record;v_current numeric;v_historic numeric;v_delta numeric;
 v_branch_qty numeric;v_mirror numeric;
BEGIN
 IF p_context IS NULL THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_SCOPE_UNVERIFIED'; END IF;
 v_org:=(p_context->>'organization')::uuid;v_branch:=(p_context->>'branch')::uuid;v_day:=(p_context->>'day')::date;
 v_start:=(p_context->>'start')::timestamptz;v_end:=(p_context->>'end')::timestamptz;
 IF private.fiscal_raw_multicount_apply_ready(v_org) IS NOT TRUE OR NOT private.fiscal_raw_count_price_sources_current() THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_APPROVED_SOURCE_NOT_READY'; END IF;
 IF v_day IS DISTINCT FROM CURRENT_DATE OR v_day IS DISTINCT FROM (statement_timestamp() AT TIME ZONE 'Africa/Cairo')::date
 THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_JOURNAL_DATE_UNKNOWN'; END IF;
 SELECT * INTO STRICT h FROM public.stock_counts WHERE id=p_count AND branch_id=v_branch AND status='approved';
 SELECT * INTO STRICT i FROM public.stock_count_items WHERE stock_count_id=p_count AND id=p_item FOR UPDATE;
 IF h.created_at IS NULL OR h.created_at<v_start OR h.created_at>=v_end OR h.approved_at IS NULL OR h.approved_at<h.created_at OR h.approved_at>=v_end
 OR h.approved_at>statement_timestamp() OR h.created_at>statement_timestamp()
 THEN RAISE EXCEPTION 'FISCAL_COUNT_MEASUREMENT_DATE_UNKNOWN'; END IF;
 IF i.raw_material_id IS NULL OR i.product_id IS NOT NULL OR i.counted_quantity IS NULL OR i.counted_quantity<0 OR i.system_quantity IS NULL OR i.system_quantity<=0
 OR i.counted_quantity=i.system_quantity OR NOT EXISTS(SELECT 1 FROM public.warehouses WHERE id=h.warehouse_id AND branch_id=v_branch AND is_active)
 THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_SCOPE_UNVERIFIED'; END IF;
 SELECT unit_id INTO v_unit FROM public.raw_materials WHERE id=i.raw_material_id AND branch_id=v_branch AND is_active FOR SHARE;
 IF NOT FOUND OR v_unit IS NULL OR NOT EXISTS(SELECT 1 FROM public.measurement_units WHERE id=v_unit AND is_active)
 THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_UNIT_UNVERIFIED'; END IF;
 IF NOT pg_try_advisory_xact_lock(hashtextextended(i.raw_material_id::text||':'||v_branch::text,0)) THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_STOCK_BUSY'; END IF;
 IF private.raw_last_price_enabled(v_branch,h.warehouse_id,i.raw_material_id) IS DISTINCT FROM true
 OR EXISTS(SELECT 1 FROM public.raw_fifo_debts WHERE raw_material_id=i.raw_material_id AND branch_id=v_branch AND settled_quantity<debt_quantity)
 OR EXISTS(SELECT 1 FROM public.raw_material_batches WHERE raw_material_id=i.raw_material_id AND branch_id=v_branch AND (quantity<0 OR warehouse_id IS NULL))
 THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_DEBT_OR_MODE_UNSUPPORTED'; END IF;
 IF (SELECT count(*) FROM public.raw_material_batches WHERE raw_material_id=i.raw_material_id AND branch_id=v_branch AND warehouse_id=h.warehouse_id AND quantity>0)<>1
 THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_LOT_UNVERIFIED'; END IF;
 SELECT * INTO STRICT b FROM public.raw_material_batches WHERE raw_material_id=i.raw_material_id AND branch_id=v_branch AND warehouse_id=h.warehouse_id AND quantity>0 FOR UPDATE;
 SELECT quantity INTO v_current FROM public.raw_material_warehouse_inventory WHERE raw_material_id=i.raw_material_id AND branch_id=v_branch AND warehouse_id=h.warehouse_id;
 SELECT COALESCE(sum(quantity),0) INTO v_historic FROM public.inventory_ledger WHERE raw_material_id=i.raw_material_id AND branch_id=v_branch AND warehouse_id=h.warehouse_id AND created_at<=h.created_at;
 SELECT COALESCE(sum(quantity),0) INTO v_branch_qty FROM public.raw_material_batches WHERE raw_material_id=i.raw_material_id AND branch_id=v_branch;
 SELECT quantity INTO v_mirror FROM public.raw_material_inventory WHERE raw_material_id=i.raw_material_id AND branch_id=v_branch FOR UPDATE;
 IF v_current IS DISTINCT FROM i.system_quantity OR b.quantity IS DISTINCT FROM v_current OR v_historic IS DISTINCT FROM v_current OR v_mirror IS DISTINCT FROM v_branch_qty
 OR EXISTS(SELECT 1 FROM public.inventory_ledger WHERE raw_material_id=i.raw_material_id AND branch_id=v_branch AND warehouse_id=h.warehouse_id AND created_at>h.created_at)
 OR EXISTS(SELECT 1 FROM public.inventory_ledger WHERE reference_type='stock_count' AND reference_id=p_count)
 OR EXISTS(SELECT 1 FROM public.journal_entries WHERE reference_type='stock_count' AND reference_id=p_count)
 THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_SOURCE_QUANTITY_UNVERIFIED'; END IF;
 SELECT * INTO STRICT v_price FROM private.stock_count_raw_price(v_branch,ARRAY[i.raw_material_id],statement_timestamp());
 v_delta:=i.counted_quantity-i.system_quantity;
 -- The existing resolver may synthesize catalog_zero for absent price.
 -- This fiscal route accepts only exact positive approved recorded evidence.
 IF v_price.unit_cost IS NULL OR v_price.unit_cost<=0 OR v_price.price_source NOT IN('purchase','pricing','stock_count')
 OR v_price.priced_at IS NULL OR v_price.priced_at>statement_timestamp() OR NULLIF(btrim(v_price.reference_number),'') IS NULL
 OR abs(v_delta)*v_price.unit_cost IS DISTINCT FROM round(abs(v_delta)*v_price.unit_cost,2)
 THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_APPROVED_PRICE_UNAVAILABLE'; END IF;
 RETURN p_context||jsonb_build_object('raw',true,'warehouse',h.warehouse_id,'material',i.raw_material_id,'item',i.id,'unit',v_unit,'source_batch',b.id,
 'batch_before',to_jsonb(b),'before',v_current,'counted',i.counted_quantity,'counted_at',h.created_at,'branch_before',v_branch_qty,
 'price',v_price.unit_cost,'price_source',v_price.price_source,'price_at',v_price.priced_at,'price_ref',v_price.reference_number,
 'debt_digest',private.fiscal_raw_count_debt_digest(i.raw_material_id,v_branch));
END; $$;
CREATE FUNCTION private.fiscal_raw_multicount_verify_line(p_count uuid,p_context jsonb,p_journal uuid)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE h public.stock_counts%ROWTYPE;i public.stock_count_items%ROWTYPE;l public.inventory_ledger%ROWTYPE;
 v_org uuid;v_branch uuid;v_wh uuid;v_raw uuid;v_day date;v_start timestamptz;v_end timestamptz;
 v_before numeric;v_counted numeric;v_delta numeric;v_price numeric;v_value numeric;v_journal uuid;v_in numeric;v_out numeric;v_rm numeric;v_variance numeric;
 v_mirror numeric;v_branch_qty numeric;v_rm_account uuid;v_variance_account uuid;
BEGIN
 IF p_context->>'raw' IS DISTINCT FROM 'true' OR NOT private.fiscal_raw_count_price_sources_current() THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_APPROVED_SOURCE_NOT_READY'; END IF;
 v_org:=(p_context->>'organization')::uuid;v_branch:=(p_context->>'branch')::uuid;v_wh:=(p_context->>'warehouse')::uuid;v_raw:=(p_context->>'material')::uuid;
 v_day:=(p_context->>'day')::date;v_start:=(p_context->>'start')::timestamptz;v_end:=(p_context->>'end')::timestamptz;
 v_before:=(p_context->>'before')::numeric;v_counted:=(p_context->>'counted')::numeric;v_delta:=v_counted-v_before;v_price:=(p_context->>'price')::numeric;v_value:=round(abs(v_delta)*v_price,2);
 SELECT * INTO STRICT h FROM public.stock_counts WHERE id=p_count AND status='applied' AND branch_id=v_branch AND warehouse_id=v_wh;
 SELECT * INTO STRICT i FROM public.stock_count_items WHERE stock_count_id=p_count AND id=(p_context->>'item')::uuid;
 IF h.created_at IS DISTINCT FROM (p_context->>'counted_at')::timestamptz OR h.applied_at<v_start OR h.applied_at>=v_end
 OR i.raw_material_id IS DISTINCT FROM v_raw OR i.system_quantity IS DISTINCT FROM v_before OR i.counted_quantity IS DISTINCT FROM v_counted OR i.unit_cost IS DISTINCT FROM v_price
 OR private.fiscal_raw_count_debt_digest(v_raw,v_branch) IS DISTINCT FROM p_context->>'debt_digest'
 OR EXISTS(SELECT 1 FROM public.raw_material_batches WHERE raw_material_id=v_raw AND branch_id=v_branch AND quantity<0)
 THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_SOURCE_UNVERIFIED'; END IF;
 SELECT * INTO STRICT l FROM public.inventory_ledger WHERE reference_type='stock_count' AND reference_id=p_count AND raw_material_id=v_raw;
 IF l.raw_material_id IS DISTINCT FROM v_raw OR l.product_id IS NOT NULL OR l.branch_id IS DISTINCT FROM v_branch OR l.warehouse_id IS DISTINCT FROM v_wh
 OR l.entry_type IS DISTINCT FROM 'adjustment' OR l.quantity IS DISTINCT FROM v_delta OR l.unit_cost IS DISTINCT FROM v_price OR l.total_cost IS DISTINCT FROM v_delta*v_price
 OR l.before_qty IS DISTINCT FROM v_before OR l.after_qty IS DISTINCT FROM v_counted OR l.created_at IS DISTINCT FROM h.created_at
 OR l.approved_cost_basis IS DISTINCT FROM 'approved_last_known' OR l.approved_price_source IS DISTINCT FROM p_context->>'price_source'
 OR l.approved_price_at IS DISTINCT FROM (p_context->>'price_at')::timestamptz OR l.approved_price_ref IS DISTINCT FROM p_context->>'price_ref'
 OR l.approved_cost_recorded_at IS NULL OR l.approved_cost_recorded_at<v_start OR l.approved_cost_recorded_at>=v_end
 THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_APPROVED_LEDGER_UNVERIFIED'; END IF;
 IF v_delta>0 THEN
  IF NOT EXISTS(SELECT 1 FROM public.raw_material_batches b WHERE b.id=(p_context->>'source_batch')::uuid AND to_jsonb(b)=p_context->'batch_before')
  OR (SELECT count(*) FROM public.raw_material_batches WHERE raw_material_id=v_raw AND branch_id=v_branch AND warehouse_id=v_wh AND source_id=p_count AND quantity=v_delta AND unit_cost=v_price AND source_type='stock_count')<>1
  THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_LOT_UNVERIFIED'; END IF;
 ELSE
  IF NOT EXISTS(SELECT 1 FROM public.raw_material_batches b WHERE b.id=(p_context->>'source_batch')::uuid AND b.quantity=v_counted
   AND b.unit_cost=(p_context->'batch_before'->>'unit_cost')::numeric AND b.batch_number=p_context->'batch_before'->>'batch_number')
  THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_LOT_UNVERIFIED'; END IF;
 END IF;
 SELECT COALESCE(sum(quantity),0) INTO v_branch_qty FROM public.raw_material_batches WHERE raw_material_id=v_raw AND branch_id=v_branch;
 SELECT quantity INTO v_mirror FROM public.raw_material_inventory WHERE raw_material_id=v_raw AND branch_id=v_branch;
 IF v_branch_qty IS DISTINCT FROM (p_context->>'branch_before')::numeric+v_delta OR v_mirror IS DISTINCT FROM v_branch_qty
 OR NOT EXISTS(SELECT 1 FROM public.raw_material_warehouse_inventory WHERE raw_material_id=v_raw AND branch_id=v_branch AND warehouse_id=v_wh AND quantity=v_counted)
 THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_SOURCE_QUANTITY_UNVERIFIED'; END IF;
 SELECT id INTO STRICT v_journal FROM public.journal_entries WHERE id=p_journal AND branch_id=v_branch AND reference_type='stock_count' AND reference_id=p_count AND entry_date=v_day;
 SELECT account_id INTO v_rm_account FROM public.account_mappings WHERE branch_id=v_branch AND semantic_key='inventory_rm';
 SELECT account_id INTO v_variance_account FROM public.account_mappings WHERE branch_id=v_branch AND semantic_key='stock_variance';
 IF v_rm_account IS NULL OR v_variance_account IS NULL OR v_rm_account=v_variance_account THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_JOURNAL_UNVERIFIED'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,v_branch,v_day);
 INSERT INTO private.fiscal_raw_multicount_apply_source(stock_count_id,organization_id,branch_id,warehouse_id,raw_material_id,stock_count_item_id,unit_id,source_batch_id,effective_date,window_start,window_end,counted_at,applied_at,before_quantity,counted_quantity,approved_unit_cost,approved_price_source,approved_price_at,approved_price_ref,ledger_id,journal_id,rm_account_id,variance_account_id)
 VALUES(p_count,v_org,v_branch,v_wh,v_raw,i.id,(p_context->>'unit')::uuid,(p_context->>'source_batch')::uuid,v_day,v_start,v_end,h.created_at,h.applied_at,v_before,v_counted,v_price,p_context->>'price_source',(p_context->>'price_at')::timestamptz,p_context->>'price_ref',l.id,v_journal,v_rm_account,v_variance_account);
 RETURN;
END; $$;

CREATE FUNCTION private.fiscal_raw_multicount_input_valid(p_items jsonb,p_branch uuid)
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE n integer;
BEGIN
 IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' THEN RETURN false; END IF;
 n:=jsonb_array_length(p_items);
 IF n NOT BETWEEN 2 AND 20 OR EXISTS(SELECT 1 FROM jsonb_array_elements(p_items)x WHERE jsonb_typeof(x) IS DISTINCT FROM 'object') THEN RETURN false; END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_items)x WHERE NOT COALESCE(pg_input_is_valid(x->>'raw_material_id','uuid'),false)
  OR jsonb_typeof(x->'counted_quantity') IS DISTINCT FROM 'number' OR NULLIF(x->>'product_id','') IS NOT NULL
  OR (x ? 'unit_cost' AND x->'unit_cost'<>'null'::jsonb)
  OR EXISTS(SELECT 1 FROM jsonb_object_keys(x)k WHERE k NOT IN('raw_material_id','product_id','counted_quantity','reason','unit_cost')))
 THEN RETURN false; END IF;
 IF (SELECT count(DISTINCT (x->>'raw_material_id')::uuid) FROM jsonb_array_elements(p_items)x)<>n OR EXISTS(
  SELECT 1 FROM jsonb_array_elements(p_items)x WHERE (x->>'counted_quantity')::numeric<0 OR (x->>'counted_quantity')::numeric>1000000
  OR (x->>'counted_quantity')::numeric<>round((x->>'counted_quantity')::numeric,4)
  OR NOT EXISTS(SELECT 1 FROM public.raw_materials m WHERE m.id=(x->>'raw_material_id')::uuid AND m.branch_id=p_branch AND m.is_active))
 THEN RETURN false; END IF;
 RETURN true;
END; $$;
CREATE FUNCTION private.fiscal_raw_multicount_validate(p_count uuid,p_context jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE i record;v_lines jsonb:='[]';line jsonb;n integer;net numeric:=0;org uuid;
BEGIN
 IF p_context IS NULL THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_SCOPE_UNVERIFIED'; END IF;
 org:=(p_context->>'organization')::uuid;
 IF private.fiscal_raw_multicount_apply_ready(org) IS NOT TRUE OR NOT private.fiscal_raw_count_price_sources_current() THEN RAISE EXCEPTION 'FISCAL_RAW_MULTICOUNT_NOT_READY'; END IF;
 SELECT count(*) INTO n FROM public.stock_count_items WHERE stock_count_id=p_count;
 IF n NOT BETWEEN 2 AND 20 OR (SELECT count(DISTINCT raw_material_id) FROM public.stock_count_items WHERE stock_count_id=p_count AND product_id IS NULL)<>n
 THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_SCOPE_UNVERIFIED'; END IF;
 FOR i IN SELECT id FROM public.stock_count_items WHERE stock_count_id=p_count ORDER BY raw_material_id LOOP
  line:=private.fiscal_raw_multicount_validate_line(p_count,i.id,p_context);
  net:=net+((line->>'counted')::numeric-(line->>'before')::numeric)*(line->>'price')::numeric;
  v_lines:=v_lines||jsonb_build_array(line);
 END LOOP;
 IF net=0 OR abs(net)>=10000000000 THEN RAISE EXCEPTION 'FISCAL_RAW_MULTICOUNT_NET_VARIANCE_UNSUPPORTED'; END IF;
 RETURN p_context||jsonb_build_object('raw_multi',true,'lines',v_lines,'net_variance',net);
END; $$;
CREATE FUNCTION private.fiscal_raw_multicount_execute(p_count uuid,p_context jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE org uuid;branch uuid;work_date date;jid uuid;rm uuid;variance uuid;net numeric;n integer;affected integer;line jsonb;outcome jsonb;
 deb numeric;cred numeric;rm_net numeric;variance_net numeric;
BEGIN
 IF p_context->>'raw_multi' IS DISTINCT FROM 'true' OR NOT private.fiscal_raw_count_price_sources_current()
 THEN RAISE EXCEPTION 'FISCAL_RAW_MULTICOUNT_NOT_READY'; END IF;
 org:=(p_context->>'organization')::uuid;branch:=(p_context->>'branch')::uuid;work_date:=(p_context->>'day')::date;
 net:=(p_context->>'net_variance')::numeric;n:=jsonb_array_length(p_context->'lines');
 IF private.fiscal_raw_multicount_apply_ready(org) IS NOT TRUE OR n NOT BETWEEN 2 AND 20 OR net=0 THEN RAISE EXCEPTION 'FISCAL_RAW_MULTICOUNT_NOT_READY'; END IF;
 outcome:=private.apply_raw_stock_count_last_price(p_count);
 IF outcome->>'success' IS DISTINCT FROM 'true' THEN RETURN outcome; END IF;
 IF (outcome->>'items_applied')::integer IS DISTINCT FROM n OR (SELECT count(*) FROM public.inventory_ledger WHERE reference_type='stock_count' AND reference_id=p_count)<>n
 OR (SELECT count(*) FROM public.journal_entries WHERE reference_type='stock_count' AND reference_id=p_count)<>1
 THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_SOURCE_UNVERIFIED'; END IF;
 SELECT id INTO STRICT jid FROM public.journal_entries WHERE branch_id=branch AND reference_type='stock_count' AND reference_id=p_count AND entry_date=work_date;
 IF outcome->>'journal_entry_id' IS DISTINCT FROM jid::text THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_JOURNAL_UNVERIFIED'; END IF;
 rm:=public.resolve_account_key(branch,'inventory_rm');variance:=public.resolve_account_key(branch,'stock_variance');
 IF rm IS NULL OR variance IS NULL OR rm=variance THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_JOURNAL_UNVERIFIED'; END IF;
 SELECT sum(debit),sum(credit),sum(debit-credit) FILTER(WHERE account_id=rm),sum(credit-debit) FILTER(WHERE account_id=variance)
 INTO deb,cred,rm_net,variance_net FROM public.journal_entry_lines WHERE journal_entry_id=jid;
 IF deb IS DISTINCT FROM abs(net) OR cred IS DISTINCT FROM abs(net) OR rm_net IS DISTINCT FROM net OR variance_net IS DISTINCT FROM net
 OR (SELECT count(*) FROM public.journal_entry_lines WHERE journal_entry_id=jid)<>2
 OR EXISTS(SELECT 1 FROM public.journal_entry_lines WHERE journal_entry_id=jid AND account_id NOT IN(rm,variance))
 THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_JOURNAL_UNVERIFIED'; END IF;
 FOR line IN SELECT x FROM jsonb_array_elements(p_context->'lines')x LOOP
  PERFORM private.fiscal_raw_multicount_verify_line(p_count,line,jid);
 END LOOP;
 IF (SELECT count(*) FROM private.fiscal_raw_multicount_apply_source WHERE stock_count_id=p_count)<>n THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_SOURCE_UNVERIFIED'; END IF;
 PERFORM private.fiscal_assert_open_date(org,branch,work_date);
 UPDATE private.fiscal_period_registry r SET evidence_revision=evidence_revision+1 WHERE r.organization_id=org AND r.branch_id=branch;
 GET DIAGNOSTICS affected=ROW_COUNT; IF affected<>1 THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 RETURN outcome;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_raw_multicount_apply_ready(uuid),private.fiscal_raw_multicount_validate_line(uuid,uuid,jsonb),
 private.fiscal_raw_multicount_verify_line(uuid,jsonb,uuid),private.fiscal_raw_multicount_input_valid(jsonb,uuid),private.fiscal_raw_multicount_validate(uuid,jsonb),
 private.fiscal_raw_multicount_execute(uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
DO $multi_count$
DECLARE d text;v record;
BEGIN
 d:=pg_get_functiondef('private.fiscal_product_count_apply_enter(uuid)'::regprocedure);
 FOR v IN SELECT * FROM (VALUES
 ($m$(private.fiscal_product_count_apply_ready(v_org) IS NOT TRUE AND private.fiscal_raw_count_apply_ready(v_org) IS NOT TRUE)$m$,
 $m$(private.fiscal_product_count_apply_ready(v_org) IS NOT TRUE AND private.fiscal_raw_count_apply_ready(v_org) IS NOT TRUE AND private.fiscal_raw_multicount_apply_ready(v_org) IS NOT TRUE)$m$)
 )q(anchor,replacement) LOOP
  IF cardinality(string_to_array(d,v.anchor))<>2 THEN RAISE EXCEPTION 'FISCAL_RAW_MULTICOUNT_ENTER_DRIFT'; END IF;
  d:=replace(d,v.anchor,v.replacement);
 END LOOP; EXECUTE d;
 d:=pg_get_functiondef('private.fiscal_product_count_apply_validate(uuid,uuid,jsonb)'::regprocedure);
 FOR v IN SELECT * FROM (VALUES
 ($m$IF NOT EXISTS(SELECT 1 FROM public.warehouses WHERE id=v_header.warehouse_id AND branch_id=p_branch AND is_active)$m$,
 $m$IF (SELECT count(*) FROM public.stock_count_items WHERE stock_count_id=p_count)>1 THEN RETURN private.fiscal_raw_multicount_validate(p_count,p_context); END IF;
 IF NOT EXISTS(SELECT 1 FROM public.warehouses WHERE id=v_header.warehouse_id AND branch_id=p_branch AND is_active)$m$)
 )q(anchor,replacement) LOOP
  IF cardinality(string_to_array(d,v.anchor))<>2 THEN RAISE EXCEPTION 'FISCAL_RAW_MULTICOUNT_VALIDATE_DRIFT'; END IF;
  d:=replace(d,v.anchor,v.replacement);
 END LOOP; EXECUTE d;
 d:=pg_get_functiondef('public.apply_stock_count(uuid)'::regprocedure);
 FOR v IN SELECT * FROM (VALUES
 ($m$IF v_fiscal_count_context->>'raw'='true' THEN RETURN private.fiscal_raw_count_apply_execute(p_stock_count_id,v_fiscal_count_context); END IF;$m$,
 $m$IF v_fiscal_count_context->>'raw_multi'='true' THEN RETURN private.fiscal_raw_multicount_execute(p_stock_count_id,v_fiscal_count_context); END IF;
      IF v_fiscal_count_context->>'raw'='true' THEN RETURN private.fiscal_raw_count_apply_execute(p_stock_count_id,v_fiscal_count_context); END IF;$m$)
 )q(anchor,replacement) LOOP
  IF cardinality(string_to_array(d,v.anchor))<>2 THEN RAISE EXCEPTION 'FISCAL_RAW_MULTICOUNT_APPLY_DRIFT'; END IF;
  d:=replace(d,v.anchor,v.replacement);
 END LOOP; EXECUTE d;
 d:=pg_get_functiondef('public.get_fiscal_count_document_state(text,uuid,uuid,uuid,text,jsonb)'::regprocedure);
 FOR v IN SELECT * FROM (VALUES
 ($m$IF jsonb_array_length(p_items)<>1 THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_COUNT_DOCUMENT_SCOPE_UNSUPPORTED'); END IF;
  item:=p_items->0;$m$,
 $m$IF jsonb_array_length(p_items)>1 THEN
   IF NOT private.fiscal_raw_multicount_input_valid(p_items,b) THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_COUNT_DOCUMENT_SCOPE_UNSUPPORTED'); END IF;
   k:='raw_multi';
  ELSE
   IF jsonb_array_length(p_items)<>1 THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_COUNT_DOCUMENT_SCOPE_UNSUPPORTED'); END IF;
  item:=p_items->0;$m$),
 ($m$k:=CASE WHEN NULLIF(item->>'raw_material_id','') IS NOT NULL THEN 'raw' ELSE 'product' END;
 ELSE$m$,
 $m$k:=CASE WHEN NULLIF(item->>'raw_material_id','') IS NOT NULL THEN 'raw' ELSE 'product' END;
  END IF;
 ELSE$m$),
 ($m$IF (SELECT count(*) FROM public.stock_count_items WHERE stock_count_id=p_count_id)<>1 THEN k:=NULL; END IF;$m$,
 $m$IF (SELECT count(*) FROM public.stock_count_items WHERE stock_count_id=p_count_id)<>1 THEN
   IF (SELECT count(*) FROM public.stock_count_items WHERE stock_count_id=p_count_id) BETWEEN 2 AND 20
   AND (SELECT count(DISTINCT raw_material_id) FROM public.stock_count_items WHERE stock_count_id=p_count_id AND product_id IS NULL)=(SELECT count(*) FROM public.stock_count_items WHERE stock_count_id=p_count_id)
   THEN k:='raw_multi'; ELSE k:=NULL; END IF;
  END IF;$m$),
 ($m$OR (k='product' AND private.fiscal_product_count_apply_ready(r.organization_id) IS TRUE),false)$m$,
 $m$OR (k='product' AND private.fiscal_product_count_apply_ready(r.organization_id) IS TRUE)
 OR (k='raw_multi' AND private.fiscal_raw_multicount_apply_ready(r.organization_id) IS TRUE),false)$m$)
 )q(anchor,replacement) LOOP
  IF cardinality(string_to_array(d,v.anchor))<>2 THEN RAISE EXCEPTION 'FISCAL_RAW_MULTICOUNT_STATE_DRIFT'; END IF;
  d:=replace(d,v.anchor,v.replacement);
 END LOOP; EXECUTE d;
 d:=pg_get_functiondef('public.process_fiscal_count_document_action(uuid,text,date,uuid,uuid,uuid,text,text,jsonb,text)'::regprocedure);
 FOR v IN SELECT * FROM (VALUES
 ($m$SELECT * INTO STRICT i FROM public.stock_count_items WHERE stock_count_id=cid;
 IF p_action='create' THEN
  IF h.created_by IS DISTINCT FROM auth.uid() OR i.counted_quantity IS DISTINCT FROM (p_items->0->>'counted_quantity')::numeric$m$,
 $m$IF (SELECT count(*) FROM public.stock_count_items WHERE stock_count_id=cid)=1 THEN SELECT * INTO STRICT i FROM public.stock_count_items WHERE stock_count_id=cid; END IF;
 IF p_action='create' THEN
  IF jsonb_array_length(p_items)>1 THEN
   IF h.created_by IS DISTINCT FROM auth.uid() OR NOT private.fiscal_raw_multicount_input_valid(p_items,b)
    OR (SELECT count(*) FROM public.stock_count_items WHERE stock_count_id=cid)<>jsonb_array_length(p_items)
    OR EXISTS(SELECT 1 FROM jsonb_array_elements(p_items)x WHERE
     (SELECT count(*) FROM public.stock_count_items z WHERE z.stock_count_id=cid AND z.raw_material_id=(x->>'raw_material_id')::uuid AND z.product_id IS NULL
     AND z.counted_quantity=(x->>'counted_quantity')::numeric AND z.system_quantity IS NOT NULL AND z.counted_quantity>=0 AND z.counted_quantity<>z.system_quantity
     AND z.reason IS NOT DISTINCT FROM NULLIF(x->>'reason',''))<>1)
   THEN RAISE EXCEPTION 'FISCAL_COUNT_DOCUMENT_SOURCE_UNSUPPORTED'; END IF;
  ELSE
  IF h.created_by IS DISTINCT FROM auth.uid() OR i.counted_quantity IS DISTINCT FROM (p_items->0->>'counted_quantity')::numeric$m$),
 ($m$THEN RAISE EXCEPTION 'FISCAL_COUNT_DOCUMENT_SOURCE_UNSUPPORTED'; END IF;
 ELSIF p_action='submit'$m$,
 $m$THEN RAISE EXCEPTION 'FISCAL_COUNT_DOCUMENT_SOURCE_UNSUPPORTED'; END IF;
  END IF;
 ELSIF p_action='submit'$m$)
 )q(anchor,replacement) LOOP
  IF cardinality(string_to_array(d,v.anchor))<>2 THEN RAISE EXCEPTION 'FISCAL_RAW_MULTICOUNT_DOCUMENT_DRIFT'; END IF;
  d:=replace(d,v.anchor,v.replacement);
 END LOOP; EXECUTE d;
END $multi_count$;
-- The existing new-period report includes verified multi-line count evidence
-- only if the whole document, including sibling movement and net journal,
-- is still identical to its immutable receipt; never an opening/full balance.
CREATE VIEW private.fiscal_raw_all_count_apply_source AS
 SELECT f.*,false AS multi,(counted_quantity-before_quantity)*approved_unit_cost AS journal_expected_amount FROM private.fiscal_raw_count_apply_source f
 UNION ALL
 SELECT f.*,true AS multi,sum((counted_quantity-before_quantity)*approved_unit_cost) OVER(PARTITION BY stock_count_id) AS journal_expected_amount
 FROM private.fiscal_raw_multicount_apply_source f;
REVOKE ALL ON private.fiscal_raw_all_count_apply_source FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION private.fiscal_raw_multicount_report_doc_current(p_org uuid,p_branch uuid,p_wh uuid,p_count uuid,p_day date)
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE n integer;jid uuid;rm uuid;variance uuid;net numeric;d numeric;c numeric;rd numeric;vd numeric;
BEGIN
 SELECT count(*),sum((counted_quantity-before_quantity)*approved_unit_cost) INTO n,net
 FROM private.fiscal_raw_multicount_apply_source f WHERE f.stock_count_id=p_count;
 IF n NOT BETWEEN 2 AND 20 OR net IS NULL OR net=0
 OR (SELECT count(DISTINCT raw_material_id) FROM private.fiscal_raw_multicount_apply_source WHERE stock_count_id=p_count)<>n
 OR (SELECT count(DISTINCT journal_id) FROM private.fiscal_raw_multicount_apply_source WHERE stock_count_id=p_count)<>1
 OR EXISTS(SELECT 1 FROM private.fiscal_raw_multicount_apply_source f WHERE f.stock_count_id=p_count
  AND (f.organization_id<>p_org OR f.branch_id<>p_branch OR f.warehouse_id<>p_wh OR f.effective_date<>p_day))
 OR (SELECT count(*) FROM public.stock_count_items WHERE stock_count_id=p_count)<>n
 OR (SELECT count(*) FROM public.inventory_ledger WHERE reference_type='stock_count' AND reference_id=p_count)<>n
 OR (SELECT count(*) FROM public.journal_entries WHERE reference_type='stock_count' AND reference_id=p_count)<>1
 THEN RETURN false; END IF;
 SELECT f.journal_id,f.rm_account_id,f.variance_account_id INTO jid,rm,variance FROM private.fiscal_raw_multicount_apply_source f WHERE f.stock_count_id=p_count ORDER BY stock_count_item_id LIMIT 1;
 IF jid IS NULL OR rm IS NULL OR variance IS NULL OR rm=variance
 OR EXISTS(SELECT 1 FROM private.fiscal_raw_multicount_apply_source f WHERE f.stock_count_id=p_count AND (f.journal_id<>jid OR f.rm_account_id<>rm OR f.variance_account_id<>variance))
 OR NOT EXISTS(SELECT 1 FROM public.journal_entries j WHERE j.id=jid AND j.branch_id=p_branch AND j.reference_type='stock_count' AND j.reference_id=p_count AND j.entry_date=p_day)
 THEN RETURN false; END IF;
 IF EXISTS(SELECT 1 FROM private.fiscal_raw_multicount_apply_source f
  LEFT JOIN public.inventory_ledger l ON l.id=f.ledger_id AND l.reference_id=f.stock_count_id AND l.reference_type='stock_count' AND l.branch_id=f.branch_id AND l.warehouse_id=f.warehouse_id AND l.raw_material_id=f.raw_material_id
  LEFT JOIN public.stock_counts h ON h.id=f.stock_count_id AND h.branch_id=f.branch_id AND h.warehouse_id=f.warehouse_id
  LEFT JOIN public.stock_count_items i ON i.id=f.stock_count_item_id AND i.stock_count_id=f.stock_count_id AND i.raw_material_id=f.raw_material_id
  WHERE f.stock_count_id=p_count AND (
   l.id IS NULL OR l.product_id IS NOT NULL OR l.entry_type IS DISTINCT FROM 'adjustment' OR l.quantity IS DISTINCT FROM f.counted_quantity-f.before_quantity
   OR l.unit_cost IS DISTINCT FROM f.approved_unit_cost OR l.total_cost IS DISTINCT FROM (f.counted_quantity-f.before_quantity)*f.approved_unit_cost
   OR l.created_at IS DISTINCT FROM f.counted_at OR l.before_qty IS DISTINCT FROM f.before_quantity OR l.after_qty IS DISTINCT FROM f.counted_quantity
   OR l.approved_cost_basis IS DISTINCT FROM 'approved_last_known' OR l.approved_price_source IS DISTINCT FROM f.approved_price_source
   OR l.approved_price_at IS DISTINCT FROM f.approved_price_at OR l.approved_price_ref IS DISTINCT FROM f.approved_price_ref
   OR l.approved_cost_recorded_at IS NULL OR l.approved_cost_recorded_at<f.window_start OR l.approved_cost_recorded_at>=f.window_end
   OR h.status IS DISTINCT FROM 'applied' OR h.created_at IS DISTINCT FROM f.counted_at OR h.applied_at IS DISTINCT FROM f.applied_at
   OR i.product_id IS NOT NULL OR i.system_quantity IS DISTINCT FROM f.before_quantity OR i.counted_quantity IS DISTINCT FROM f.counted_quantity OR i.unit_cost IS DISTINCT FROM f.approved_unit_cost))
 THEN RETURN false; END IF;
 SELECT sum(debit),sum(credit),sum(debit-credit) FILTER(WHERE account_id=rm),sum(credit-debit) FILTER(WHERE account_id=variance) INTO d,c,rd,vd FROM public.journal_entry_lines WHERE journal_entry_id=jid;
 RETURN d IS NOT DISTINCT FROM abs(net) AND c IS NOT DISTINCT FROM abs(net) AND rd IS NOT DISTINCT FROM net AND vd IS NOT DISTINCT FROM net
 AND (SELECT count(*) FROM public.journal_entry_lines WHERE journal_entry_id=jid)=2
 AND NOT EXISTS(SELECT 1 FROM public.journal_entry_lines WHERE journal_entry_id=jid AND account_id NOT IN(rm,variance));
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_raw_multicount_report_doc_current(uuid,uuid,uuid,uuid,date) FROM PUBLIC,anon,authenticated,service_role;
DO $multi_report$
DECLARE d text;marker constant text:='OR v.journal_debit IS DISTINCT FROM abs(amount) OR v.journal_credit IS DISTINCT FROM abs(amount) OR v.inventory_rm IS DISTINCT FROM amount OR v.stock_variance IS DISTINCT FROM amount';
BEGIN
 d:=pg_get_functiondef('private.fiscal_recorded_raw_count_movements(uuid,uuid,uuid,uuid,date)'::regprocedure);
 IF cardinality(string_to_array(d,'private.fiscal_raw_count_apply_source'))<>5 OR cardinality(string_to_array(d,marker))<>2 THEN RAISE EXCEPTION 'FISCAL_RAW_MULTICOUNT_REPORT_DRIFT'; END IF;
 d:=replace(d,'private.fiscal_raw_count_apply_source','private.fiscal_raw_all_count_apply_source');
 d:=replace(d,marker,'OR v.journal_debit IS DISTINCT FROM abs(v.journal_expected_amount) OR v.journal_credit IS DISTINCT FROM abs(v.journal_expected_amount)
  OR v.inventory_rm IS DISTINCT FROM v.journal_expected_amount OR v.stock_variance IS DISTINCT FROM v.journal_expected_amount
  OR (v.multi AND NOT private.fiscal_raw_multicount_report_doc_current(p_org,p_branch,p_warehouse,v.stock_count_id,p_day))');
 EXECUTE d;
END $multi_report$;
COMMIT;