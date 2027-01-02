-- Separate exact no-journal net-zero approved raw multi-count proof. The
-- physical signed movements are still recorded at approved prices; zero net
-- journal is not an opening balance and not absence of stock movement.
BEGIN;
CREATE FUNCTION private.fiscal_raw_multicount_zero_ready(p_org uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$SELECT false$$;
CREATE TABLE private.fiscal_raw_multicount_zero_apply_source(
 stock_count_id uuid NOT NULL REFERENCES public.stock_counts(id),
 organization_id uuid NOT NULL REFERENCES public.organizations(id),branch_id uuid NOT NULL REFERENCES public.branches(id),warehouse_id uuid NOT NULL REFERENCES public.warehouses(id),
 raw_material_id uuid NOT NULL REFERENCES public.raw_materials(id),stock_count_item_id uuid PRIMARY KEY REFERENCES public.stock_count_items(id),
 unit_id uuid NOT NULL REFERENCES public.measurement_units(id),source_batch_id uuid NOT NULL REFERENCES public.raw_material_batches(id),
 effective_date date NOT NULL,window_start timestamptz NOT NULL,window_end timestamptz NOT NULL,counted_at timestamptz NOT NULL,applied_at timestamptz NOT NULL,
 CHECK(window_start<window_end AND counted_at>=window_start AND counted_at<window_end AND applied_at>=counted_at AND applied_at<window_end),
 before_quantity numeric NOT NULL,counted_quantity numeric NOT NULL,approved_unit_cost numeric NOT NULL CHECK(approved_unit_cost>0),
 approved_price_source text NOT NULL CHECK(approved_price_source IN('purchase','pricing','stock_count')),
 approved_price_at timestamptz NOT NULL,approved_price_ref text NOT NULL,
 ledger_id bigint NOT NULL UNIQUE REFERENCES public.inventory_ledger(id),journal_id uuid CHECK(journal_id IS NULL),
 rm_account_id uuid NOT NULL REFERENCES public.chart_of_accounts(id),variance_account_id uuid NOT NULL REFERENCES public.chart_of_accounts(id),CHECK(rm_account_id<>variance_account_id),
 CHECK(before_quantity>=0 AND counted_quantity>=0 AND before_quantity<>counted_quantity)
);
ALTER TABLE private.fiscal_raw_multicount_zero_apply_source ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_raw_multicount_zero_apply_source FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_raw_multicount_zero_apply_source_immutable BEFORE UPDATE OR DELETE ON private.fiscal_raw_multicount_zero_apply_source FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE FUNCTION private.fiscal_raw_multicount_zero_verify_line(p_count uuid,p_context jsonb)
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
 IF EXISTS(SELECT 1 FROM public.journal_entries WHERE reference_type='stock_count' AND reference_id=p_count) THEN RAISE EXCEPTION 'FISCAL_RAW_MULTICOUNT_ZERO_JOURNAL_UNEXPECTED'; END IF;
 v_journal:=NULL;
 SELECT account_id INTO v_rm_account FROM public.account_mappings WHERE branch_id=v_branch AND semantic_key='inventory_rm';
 SELECT account_id INTO v_variance_account FROM public.account_mappings WHERE branch_id=v_branch AND semantic_key='stock_variance';
 IF v_rm_account IS NULL OR v_variance_account IS NULL OR v_rm_account=v_variance_account THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_JOURNAL_UNVERIFIED'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,v_branch,v_day);
 INSERT INTO private.fiscal_raw_multicount_zero_apply_source(stock_count_id,organization_id,branch_id,warehouse_id,raw_material_id,stock_count_item_id,unit_id,source_batch_id,effective_date,window_start,window_end,counted_at,applied_at,before_quantity,counted_quantity,approved_unit_cost,approved_price_source,approved_price_at,approved_price_ref,ledger_id,journal_id,rm_account_id,variance_account_id)
 VALUES(p_count,v_org,v_branch,v_wh,v_raw,i.id,(p_context->>'unit')::uuid,(p_context->>'source_batch')::uuid,v_day,v_start,v_end,h.created_at,h.applied_at,v_before,v_counted,v_price,p_context->>'price_source',(p_context->>'price_at')::timestamptz,p_context->>'price_ref',l.id,v_journal,v_rm_account,v_variance_account);
 RETURN;
END; $$;


CREATE FUNCTION private.fiscal_raw_multicount_zero_execute(p_count uuid,p_context jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE org uuid;branch uuid;work_date date;n integer;affected integer;line jsonb;outcome jsonb;net numeric;
BEGIN
 IF p_context->>'raw_multi' IS DISTINCT FROM 'true' OR NOT private.fiscal_raw_count_price_sources_current()
 THEN RAISE EXCEPTION 'FISCAL_RAW_MULTICOUNT_NOT_READY'; END IF;
 org:=(p_context->>'organization')::uuid;branch:=(p_context->>'branch')::uuid;work_date:=(p_context->>'day')::date;
 net:=(p_context->>'net_variance')::numeric;n:=jsonb_array_length(p_context->'lines');
 IF private.fiscal_raw_multicount_apply_ready(org) IS NOT TRUE OR private.fiscal_raw_multicount_zero_ready(org) IS NOT TRUE
 OR n NOT BETWEEN 2 AND 20 OR net IS DISTINCT FROM 0
 THEN RAISE EXCEPTION 'FISCAL_RAW_MULTICOUNT_NET_VARIANCE_UNSUPPORTED'; END IF;
 IF (SELECT sum(((x->>'counted')::numeric-(x->>'before')::numeric)*(x->>'price')::numeric) FROM jsonb_array_elements(p_context->'lines')x) IS DISTINCT FROM 0
 OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(p_context->'lines')x WHERE (x->>'counted')::numeric>(x->>'before')::numeric)
 OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(p_context->'lines')x WHERE (x->>'counted')::numeric<(x->>'before')::numeric)
 THEN RAISE EXCEPTION 'FISCAL_RAW_MULTICOUNT_NET_VARIANCE_UNSUPPORTED'; END IF;
 outcome:=private.apply_raw_stock_count_last_price(p_count);
 IF outcome->>'success' IS DISTINCT FROM 'true' THEN RETURN outcome; END IF;
 IF (outcome->>'items_applied')::integer IS DISTINCT FROM n OR outcome->>'journal_entry_id' IS NOT NULL
 OR (SELECT count(*) FROM public.inventory_ledger WHERE reference_type='stock_count' AND reference_id=p_count)<>n
 OR EXISTS(SELECT 1 FROM public.journal_entries WHERE reference_type='stock_count' AND reference_id=p_count)
 THEN RAISE EXCEPTION 'FISCAL_RAW_MULTICOUNT_ZERO_JOURNAL_UNEXPECTED'; END IF;
 FOR line IN SELECT x FROM jsonb_array_elements(p_context->'lines')x LOOP
  PERFORM private.fiscal_raw_multicount_zero_verify_line(p_count,line);
 END LOOP;
 IF (SELECT count(*) FROM private.fiscal_raw_multicount_zero_apply_source WHERE stock_count_id=p_count)<>n
 THEN RAISE EXCEPTION 'FISCAL_RAW_COUNT_SOURCE_UNVERIFIED'; END IF;
 PERFORM private.fiscal_assert_open_date(org,branch,work_date);
 UPDATE private.fiscal_period_registry r SET evidence_revision=evidence_revision+1 WHERE r.organization_id=org AND r.branch_id=branch;
 GET DIAGNOSTICS affected=ROW_COUNT; IF affected<>1 THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 RETURN outcome;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_raw_multicount_zero_ready(uuid),private.fiscal_raw_multicount_zero_verify_line(uuid,jsonb),private.fiscal_raw_multicount_zero_execute(uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
CREATE OR REPLACE VIEW private.fiscal_raw_all_count_apply_source AS
 SELECT f.*,false AS multi,(counted_quantity-before_quantity)*approved_unit_cost AS journal_expected_amount,false AS zero_net FROM private.fiscal_raw_count_apply_source f
 UNION ALL
 SELECT f.*,true AS multi,sum((counted_quantity-before_quantity)*approved_unit_cost) OVER(PARTITION BY stock_count_id) AS journal_expected_amount,false AS zero_net
 FROM private.fiscal_raw_multicount_apply_source f
 UNION ALL SELECT f.*,true AS multi,0::numeric AS journal_expected_amount,true AS zero_net FROM private.fiscal_raw_multicount_zero_apply_source f;
REVOKE ALL ON private.fiscal_raw_all_count_apply_source FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION private.fiscal_raw_multicount_zero_report_doc_current(p_org uuid,p_branch uuid,p_wh uuid,p_count uuid,p_day date)
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE n integer;jid uuid;rm uuid;variance uuid;net numeric;d numeric;c numeric;rd numeric;vd numeric;
BEGIN
 SELECT count(*),sum((counted_quantity-before_quantity)*approved_unit_cost) INTO n,net
 FROM private.fiscal_raw_multicount_zero_apply_source f WHERE f.stock_count_id=p_count;
 IF n NOT BETWEEN 2 AND 20 OR net IS DISTINCT FROM 0
 OR (SELECT count(DISTINCT raw_material_id) FROM private.fiscal_raw_multicount_zero_apply_source WHERE stock_count_id=p_count)<>n
 OR EXISTS(SELECT 1 FROM private.fiscal_raw_multicount_zero_apply_source WHERE stock_count_id=p_count AND journal_id IS NOT NULL)
 OR EXISTS(SELECT 1 FROM private.fiscal_raw_multicount_zero_apply_source f WHERE f.stock_count_id=p_count
  AND (f.organization_id<>p_org OR f.branch_id<>p_branch OR f.warehouse_id<>p_wh OR f.effective_date<>p_day))
 OR (SELECT count(*) FROM public.stock_count_items WHERE stock_count_id=p_count)<>n
 OR (SELECT count(*) FROM public.inventory_ledger WHERE reference_type='stock_count' AND reference_id=p_count)<>n
 OR EXISTS(SELECT 1 FROM public.journal_entries WHERE reference_type='stock_count' AND reference_id=p_count)
 THEN RETURN false; END IF;
 SELECT f.rm_account_id,f.variance_account_id INTO rm,variance FROM private.fiscal_raw_multicount_zero_apply_source f WHERE f.stock_count_id=p_count ORDER BY stock_count_item_id LIMIT 1;
 IF rm IS NULL OR variance IS NULL OR rm=variance
 OR EXISTS(SELECT 1 FROM private.fiscal_raw_multicount_zero_apply_source f WHERE f.stock_count_id=p_count AND (f.rm_account_id<>rm OR f.variance_account_id<>variance))
 THEN RETURN false; END IF;
 IF EXISTS(SELECT 1 FROM private.fiscal_raw_multicount_zero_apply_source f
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
 RETURN true;
END; $$;

REVOKE ALL ON FUNCTION private.fiscal_raw_multicount_zero_report_doc_current(uuid,uuid,uuid,uuid,date) FROM PUBLIC,anon,authenticated,service_role;
DO $zero_multi$
DECLARE d text;v record;
BEGIN
 d:=pg_get_functiondef('private.fiscal_raw_multicount_validate(uuid,jsonb)'::regprocedure);
 FOR v IN SELECT * FROM (VALUES
 ($m$IF net=0 OR abs(net)>=10000000000 THEN RAISE EXCEPTION 'FISCAL_RAW_MULTICOUNT_NET_VARIANCE_UNSUPPORTED'; END IF;$m$,
 $m$IF (net=0 AND private.fiscal_raw_multicount_zero_ready(org) IS NOT TRUE) OR abs(net)>=10000000000 THEN RAISE EXCEPTION 'FISCAL_RAW_MULTICOUNT_NET_VARIANCE_UNSUPPORTED'; END IF;$m$)
 )q(anchor,replacement) LOOP
 IF cardinality(string_to_array(d,v.anchor))<>2 THEN RAISE EXCEPTION 'FISCAL_RAW_MULTICOUNT_ZERO_VALIDATE_DRIFT'; END IF;
 d:=replace(d,v.anchor,v.replacement); END LOOP; EXECUTE d;
 d:=pg_get_functiondef('private.fiscal_raw_multicount_execute(uuid,jsonb)'::regprocedure);
 FOR v IN SELECT * FROM (VALUES
 ($m$IF private.fiscal_raw_multicount_apply_ready(org) IS NOT TRUE OR n NOT BETWEEN 2 AND 20 OR net=0 THEN RAISE EXCEPTION 'FISCAL_RAW_MULTICOUNT_NOT_READY'; END IF;$m$,
 $m$IF net=0 THEN RETURN private.fiscal_raw_multicount_zero_execute(p_count,p_context); END IF;
 IF private.fiscal_raw_multicount_apply_ready(org) IS NOT TRUE OR n NOT BETWEEN 2 AND 20 THEN RAISE EXCEPTION 'FISCAL_RAW_MULTICOUNT_NOT_READY'; END IF;$m$)
 )q(anchor,replacement) LOOP
 IF cardinality(string_to_array(d,v.anchor))<>2 THEN RAISE EXCEPTION 'FISCAL_RAW_MULTICOUNT_ZERO_EXECUTE_DRIFT'; END IF;
 d:=replace(d,v.anchor,v.replacement); END LOOP; EXECUTE d;
 d:=pg_get_functiondef('private.fiscal_recorded_raw_count_movements(uuid,uuid,uuid,uuid,date)'::regprocedure);
 FOR v IN SELECT * FROM (VALUES
 ($m$OR v.journal_date IS DISTINCT FROM p_day$m$,
 $m$OR (NOT v.zero_net AND v.journal_date IS DISTINCT FROM p_day) OR (v.zero_net AND v.journal_date IS NOT NULL)$m$),
 ($m$OR v.journal_debit IS DISTINCT FROM abs(v.journal_expected_amount) OR v.journal_credit IS DISTINCT FROM abs(v.journal_expected_amount)
  OR v.inventory_rm IS DISTINCT FROM v.journal_expected_amount OR v.stock_variance IS DISTINCT FROM v.journal_expected_amount
  OR (v.multi AND NOT private.fiscal_raw_multicount_report_doc_current(p_org,p_branch,p_warehouse,v.stock_count_id,p_day))$m$,
 $m$OR (NOT v.zero_net AND (v.journal_debit IS DISTINCT FROM abs(v.journal_expected_amount) OR v.journal_credit IS DISTINCT FROM abs(v.journal_expected_amount)
  OR v.inventory_rm IS DISTINCT FROM v.journal_expected_amount OR v.stock_variance IS DISTINCT FROM v.journal_expected_amount
  OR (v.multi AND NOT private.fiscal_raw_multicount_report_doc_current(p_org,p_branch,p_warehouse,v.stock_count_id,p_day))))
  OR (v.zero_net AND (v.journal_id IS NOT NULL OR v.journal_debit IS NOT NULL OR v.journal_credit IS NOT NULL OR v.inventory_rm IS NOT NULL OR v.stock_variance IS NOT NULL
  OR NOT private.fiscal_raw_multicount_zero_report_doc_current(p_org,p_branch,p_warehouse,v.stock_count_id,p_day)))$m$),
 ($m$'recorded_approved_movement_value',value,'approved_price_basis',true,'opening_assessed',false,'full_balance',false);$m$,
 $m$'recorded_approved_movement_value',value,'approved_price_basis',true,'recorded_zero_net_documents',
  (SELECT count(*) FROM private.fiscal_raw_all_count_apply_source f WHERE f.organization_id=p_org AND f.branch_id=p_branch AND f.warehouse_id=p_warehouse AND f.raw_material_id=p_raw AND f.effective_date=p_day AND f.zero_net),
  'opening_assessed',false,'full_balance',false);$m$)
 )q(anchor,replacement) LOOP
 IF cardinality(string_to_array(d,v.anchor))<>2 THEN RAISE EXCEPTION 'FISCAL_RAW_MULTICOUNT_ZERO_REPORT_DRIFT'; END IF;
 d:=replace(d,v.anchor,v.replacement); END LOOP; EXECUTE d;
END $zero_multi$;
COMMIT;