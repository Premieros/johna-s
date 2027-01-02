-- Narrow, inactive canonical approved-price raw count application for a
-- same-workday single raw material without unresolved debt. No raw direct
-- adjustment policy substitution, no zero invention, no historical rewrite.
BEGIN;
CREATE FUNCTION private.fiscal_raw_count_apply_ready(p_org uuid) RETURNS boolean
 LANGUAGE sql STABLE SET search_path=pg_catalog AS $$SELECT false$$;
CREATE FUNCTION private.fiscal_raw_count_price_sources_current() RETURNS boolean
 LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT NOT EXISTS(WITH expected(sig,fingerprint,service_expected,definer_expected) AS(VALUES
 ('private.apply_raw_stock_count_last_price(uuid)','4d811facd2b88310c7c981786343ff00',false,true),
 ('private.stock_count_raw_price(uuid,uuid[],timestamp with time zone)','06d17b8cec4353ea28149e7ccde40beb',true,false),
 ('private.raw_issue_approved_v2(uuid,uuid,uuid,numeric,text,text,uuid,text,uuid,timestamp with time zone,timestamp with time zone,jsonb)','216fe5a6f88b28e588a43823c1543241',true,false),
 ('private.raw_receive_approved_v2(uuid,uuid,uuid,numeric,numeric,text,text,uuid,text,uuid,timestamp with time zone,timestamp with time zone,jsonb)','b96e9e096e7f4d0ab3d82384a6c3a9b6',true,false)
 ) SELECT 1 FROM expected x LEFT JOIN pg_proc p ON p.oid=to_regprocedure(x.sig)
 WHERE p.oid IS NULL OR md5(pg_get_functiondef(p.oid)) IS DISTINCT FROM x.fingerprint OR pg_get_userbyid(p.proowner)<>'postgres'
 OR p.prosecdef IS DISTINCT FROM x.definer_expected OR p.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']::text[]
 OR (SELECT array_agg(a::text ORDER BY a::text) FROM unnest(p.proacl)a) IS DISTINCT FROM CASE WHEN x.service_expected THEN ARRAY['postgres=X/postgres','service_role=X/postgres'] ELSE ARRAY['postgres=X/postgres'] END
 OR has_function_privilege('authenticated',p.oid,'EXECUTE') OR has_function_privilege('anon',p.oid,'EXECUTE') OR has_function_privilege('service_role',p.oid,'EXECUTE') IS DISTINCT FROM x.service_expected)
$$;
CREATE TABLE private.fiscal_raw_count_apply_source(
 stock_count_id uuid PRIMARY KEY REFERENCES public.stock_counts(id),
 organization_id uuid NOT NULL REFERENCES public.organizations(id),branch_id uuid NOT NULL REFERENCES public.branches(id),warehouse_id uuid NOT NULL REFERENCES public.warehouses(id),
 raw_material_id uuid NOT NULL REFERENCES public.raw_materials(id),stock_count_item_id uuid NOT NULL UNIQUE REFERENCES public.stock_count_items(id),
 unit_id uuid NOT NULL REFERENCES public.measurement_units(id),source_batch_id uuid NOT NULL REFERENCES public.raw_material_batches(id),
 effective_date date NOT NULL,window_start timestamptz NOT NULL,window_end timestamptz NOT NULL,counted_at timestamptz NOT NULL,applied_at timestamptz NOT NULL,
 CHECK(window_start<window_end AND counted_at>=window_start AND counted_at<window_end AND applied_at>=counted_at AND applied_at<window_end),
 before_quantity numeric NOT NULL,counted_quantity numeric NOT NULL,approved_unit_cost numeric NOT NULL CHECK(approved_unit_cost>0),
 approved_price_source text NOT NULL CHECK(approved_price_source IN('purchase','pricing','stock_count')),
 approved_price_at timestamptz NOT NULL,approved_price_ref text NOT NULL,
 ledger_id bigint NOT NULL UNIQUE REFERENCES public.inventory_ledger(id),journal_id uuid NOT NULL UNIQUE REFERENCES public.journal_entries(id),
 rm_account_id uuid NOT NULL REFERENCES public.chart_of_accounts(id),variance_account_id uuid NOT NULL REFERENCES public.chart_of_accounts(id),CHECK(rm_account_id<>variance_account_id),
 CHECK(before_quantity>=0 AND counted_quantity>=0 AND before_quantity<>counted_quantity)
);
ALTER TABLE private.fiscal_raw_count_apply_source ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_raw_count_apply_source FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_raw_count_apply_source_immutable BEFORE UPDATE OR DELETE ON private.fiscal_raw_count_apply_source FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE FUNCTION private.fiscal_raw_count_debt_digest(p_raw uuid,p_branch uuid)
RETURNS text LANGUAGE sql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
 SELECT md5(COALESCE(jsonb_agg(to_jsonb(d) ORDER BY d.id),'[]'::jsonb)::text) FROM public.raw_fifo_debts d WHERE d.raw_material_id=p_raw AND d.branch_id=p_branch
$$;
CREATE FUNCTION private.fiscal_raw_count_apply_validate(p_count uuid,p_context jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE h public.stock_counts%ROWTYPE;i public.stock_count_items%ROWTYPE;b public.raw_material_batches%ROWTYPE;
 v_org uuid;v_branch uuid;v_day date;v_start timestamptz;v_end timestamptz;v_unit uuid;v_price record;v_current numeric;v_historic numeric;v_delta numeric;
 v_branch_qty numeric;v_mirror numeric;
BEGIN
 IF p_context IS NULL THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_SCOPE_UNVERIFIED'; END IF;
 v_org:=(p_context->>'organization')::uuid;v_branch:=(p_context->>'branch')::uuid;v_day:=(p_context->>'day')::date;
 v_start:=(p_context->>'start')::timestamptz;v_end:=(p_context->>'end')::timestamptz;
 IF private.fiscal_raw_count_apply_ready(v_org) IS NOT TRUE OR NOT private.fiscal_raw_count_price_sources_current() THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_APPROVED_SOURCE_NOT_READY'; END IF;
 IF v_day IS DISTINCT FROM CURRENT_DATE OR v_day IS DISTINCT FROM (statement_timestamp() AT TIME ZONE 'Africa/Cairo')::date
 THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_JOURNAL_DATE_UNKNOWN'; END IF;
 SELECT * INTO STRICT h FROM public.stock_counts WHERE id=p_count AND branch_id=v_branch AND status='approved';
 SELECT * INTO STRICT i FROM public.stock_count_items WHERE stock_count_id=p_count FOR UPDATE;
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
CREATE FUNCTION private.fiscal_raw_count_apply_execute(p_count uuid,p_context jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_result jsonb;h public.stock_counts%ROWTYPE;i public.stock_count_items%ROWTYPE;l public.inventory_ledger%ROWTYPE;
 v_org uuid;v_branch uuid;v_wh uuid;v_raw uuid;v_day date;v_start timestamptz;v_end timestamptz;
 v_before numeric;v_counted numeric;v_delta numeric;v_price numeric;v_value numeric;v_journal uuid;v_in numeric;v_out numeric;v_rm numeric;v_variance numeric;
 v_mirror numeric;v_branch_qty numeric;v_rm_account uuid;v_variance_account uuid;
BEGIN
 IF p_context->>'raw' IS DISTINCT FROM 'true' OR NOT private.fiscal_raw_count_price_sources_current() THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_APPROVED_SOURCE_NOT_READY'; END IF;
 v_org:=(p_context->>'organization')::uuid;v_branch:=(p_context->>'branch')::uuid;v_wh:=(p_context->>'warehouse')::uuid;v_raw:=(p_context->>'material')::uuid;
 v_day:=(p_context->>'day')::date;v_start:=(p_context->>'start')::timestamptz;v_end:=(p_context->>'end')::timestamptz;
 v_before:=(p_context->>'before')::numeric;v_counted:=(p_context->>'counted')::numeric;v_delta:=v_counted-v_before;v_price:=(p_context->>'price')::numeric;v_value:=round(abs(v_delta)*v_price,2);
 v_result:=private.apply_raw_stock_count_last_price(p_count);
 IF v_result->>'success' IS DISTINCT FROM 'true' THEN RETURN v_result; END IF;
 SELECT * INTO STRICT h FROM public.stock_counts WHERE id=p_count AND status='applied' AND branch_id=v_branch AND warehouse_id=v_wh;
 SELECT * INTO STRICT i FROM public.stock_count_items WHERE stock_count_id=p_count AND id=(p_context->>'item')::uuid;
 IF h.created_at IS DISTINCT FROM (p_context->>'counted_at')::timestamptz OR h.applied_at<v_start OR h.applied_at>=v_end
 OR i.raw_material_id IS DISTINCT FROM v_raw OR i.system_quantity IS DISTINCT FROM v_before OR i.counted_quantity IS DISTINCT FROM v_counted OR i.unit_cost IS DISTINCT FROM v_price
 OR private.fiscal_raw_count_debt_digest(v_raw,v_branch) IS DISTINCT FROM p_context->>'debt_digest'
 OR EXISTS(SELECT 1 FROM public.raw_material_batches WHERE raw_material_id=v_raw AND branch_id=v_branch AND quantity<0)
 THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_SOURCE_UNVERIFIED'; END IF;
 SELECT * INTO STRICT l FROM public.inventory_ledger WHERE reference_type='stock_count' AND reference_id=p_count;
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
 SELECT id INTO STRICT v_journal FROM public.journal_entries WHERE branch_id=v_branch AND reference_type='stock_count' AND reference_id=p_count AND entry_date=v_day;
 SELECT account_id INTO v_rm_account FROM public.account_mappings WHERE branch_id=v_branch AND semantic_key='inventory_rm';
 SELECT account_id INTO v_variance_account FROM public.account_mappings WHERE branch_id=v_branch AND semantic_key='stock_variance';
 IF v_rm_account IS NULL OR v_variance_account IS NULL OR v_rm_account=v_variance_account THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_JOURNAL_UNVERIFIED'; END IF;
 SELECT sum(j.debit),sum(j.credit),sum(j.debit-j.credit) FILTER(WHERE j.account_id=v_rm_account),sum(j.credit-j.debit) FILTER(WHERE j.account_id=v_variance_account)
 INTO v_in,v_out,v_rm,v_variance FROM public.journal_entry_lines j WHERE j.journal_entry_id=v_journal;
 IF v_in IS DISTINCT FROM v_value OR v_out IS DISTINCT FROM v_value OR v_rm IS DISTINCT FROM sign(v_delta)*v_value OR v_variance IS DISTINCT FROM sign(v_delta)*v_value
 THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_JOURNAL_UNVERIFIED'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,v_branch,v_day);
 INSERT INTO private.fiscal_raw_count_apply_source(stock_count_id,organization_id,branch_id,warehouse_id,raw_material_id,stock_count_item_id,unit_id,source_batch_id,effective_date,window_start,window_end,counted_at,applied_at,before_quantity,counted_quantity,approved_unit_cost,approved_price_source,approved_price_at,approved_price_ref,ledger_id,journal_id,rm_account_id,variance_account_id)
 VALUES(p_count,v_org,v_branch,v_wh,v_raw,i.id,(p_context->>'unit')::uuid,(p_context->>'source_batch')::uuid,v_day,v_start,v_end,h.created_at,h.applied_at,v_before,v_counted,v_price,p_context->>'price_source',(p_context->>'price_at')::timestamptz,p_context->>'price_ref',l.id,v_journal,v_rm_account,v_variance_account);
 UPDATE private.fiscal_period_registry SET evidence_revision=evidence_revision+1 WHERE organization_id=v_org AND branch_id=v_branch;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 RETURN v_result;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_raw_count_apply_ready(uuid),private.fiscal_raw_count_price_sources_current(),private.fiscal_raw_count_debt_digest(uuid,uuid),private.fiscal_raw_count_apply_validate(uuid,jsonb),private.fiscal_raw_count_apply_execute(uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
DO $bind$
DECLARE d text;marker constant text:='private.fiscal_product_count_apply_ready(v_org) IS NOT TRUE';
 raw_validate constant text:='IF v_item.product_id IS NOT NULL AND v_item.raw_material_id IS NULL AND v_item.counted_quantity<v_item.system_quantity THEN';
 raw_dispatch constant text:='RETURN private.apply_raw_stock_count_last_price(p_stock_count_id);';
BEGIN
 IF NOT private.fiscal_raw_count_price_sources_current() THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_SOURCE_DRIFT: %',
 (SELECT jsonb_agg(jsonb_build_object('signature',p.oid::regprocedure::text,'fingerprint',md5(pg_get_functiondef(p.oid)),'acl',p.proacl,'definer',p.prosecdef,'config',p.proconfig) ORDER BY p.proname)
 FROM pg_proc p WHERE p.oid=ANY(ARRAY[to_regprocedure('private.apply_raw_stock_count_last_price(uuid)'),to_regprocedure('private.stock_count_raw_price(uuid,uuid[],timestamp with time zone)'),to_regprocedure('private.raw_issue_approved_v2(uuid,uuid,uuid,numeric,text,text,uuid,text,uuid,timestamp with time zone,timestamp with time zone,jsonb)'),to_regprocedure('private.raw_receive_approved_v2(uuid,uuid,uuid,numeric,numeric,text,text,uuid,text,uuid,timestamp with time zone,timestamp with time zone,jsonb)')])); END IF;
 d:=pg_get_functiondef('private.fiscal_product_count_apply_enter(uuid)'::regprocedure);
 IF cardinality(string_to_array(d,marker))<>2 THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_ENTER_SOURCE_DRIFT'; END IF;
 EXECUTE replace(d,marker,'(private.fiscal_product_count_apply_ready(v_org) IS NOT TRUE AND private.fiscal_raw_count_apply_ready(v_org) IS NOT TRUE)');
 d:=pg_get_functiondef('private.fiscal_product_count_apply_validate(uuid,uuid,jsonb)'::regprocedure);
 IF cardinality(string_to_array(d,raw_validate))<>2 THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_VALIDATE_SOURCE_DRIFT'; END IF;
 EXECUTE replace(d,raw_validate,'IF v_item.raw_material_id IS NOT NULL AND v_item.product_id IS NULL THEN RETURN private.fiscal_raw_count_apply_validate(p_count,p_context); END IF;'||chr(10)||
 ' IF private.fiscal_product_count_apply_ready(v_org) IS NOT TRUE THEN RAISE EXCEPTION ''FISCAL_PRODUCT_COUNT_SCOPE_UNSUPPORTED''; END IF;'||chr(10)||' '||raw_validate);
 d:=pg_get_functiondef('public.apply_stock_count(uuid)'::regprocedure);
 IF cardinality(string_to_array(d,raw_dispatch))<>2 OR position('v_fiscal_count_context:=private.fiscal_product_count_apply_validate' IN d)=0
 THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_DISPATCH_SOURCE_DRIFT'; END IF;
 EXECUTE replace(d,raw_dispatch,'IF v_fiscal_count_context->>''raw''=''true'' THEN RETURN private.fiscal_raw_count_apply_execute(p_stock_count_id,v_fiscal_count_context); END IF;'||chr(10)||'      '||raw_dispatch);
END $bind$;
COMMIT;
