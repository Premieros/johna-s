-- Inert extension of existing product count proof: one known FIFO source lot.
BEGIN;
CREATE FUNCTION private.fiscal_product_count_negative_ready(p_org uuid) RETURNS boolean
 LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$;
CREATE TABLE private.fiscal_product_count_negative_source(
 stock_count_id uuid PRIMARY KEY REFERENCES public.stock_counts(id),
 branch_id uuid NOT NULL REFERENCES public.branches(id), warehouse_id uuid NOT NULL REFERENCES public.warehouses(id),
 product_id uuid NOT NULL REFERENCES public.products(id), base_unit_id uuid NOT NULL REFERENCES public.product_units(id),
 source_batch_id uuid NOT NULL REFERENCES public.inventory_batches(id), effective_date date NOT NULL,
 counted_at timestamptz NOT NULL, applied_at timestamptz NOT NULL,
 before_quantity numeric NOT NULL, counted_quantity numeric NOT NULL, unit_cost numeric NOT NULL,
 ledger_id bigint NOT NULL UNIQUE REFERENCES public.inventory_ledger(id), journal_id uuid NOT NULL UNIQUE REFERENCES public.journal_entries(id),
 CHECK(before_quantity>counted_quantity AND counted_quantity>=0 AND unit_cost>0)
);
ALTER TABLE private.fiscal_product_count_negative_source ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_product_count_negative_source FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_product_count_negative_source_immutable BEFORE UPDATE OR DELETE ON private.fiscal_product_count_negative_source
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE FUNCTION private.fiscal_product_count_negative_validate(p_count uuid,p_context jsonb)
 RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE h public.stock_counts%ROWTYPE; i public.stock_count_items%ROWTYPE; b public.inventory_batches%ROWTYPE;
 v_branch uuid; v_unit uuid; v_stock numeric;
BEGIN
 v_branch:=(p_context->>'branch')::uuid;
 IF private.fiscal_product_count_negative_ready((p_context->>'organization')::uuid) IS NOT TRUE
 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_COUNT_SCOPE_UNSUPPORTED'; END IF;
 SELECT * INTO STRICT h FROM public.stock_counts WHERE id=p_count AND branch_id=v_branch AND status='approved';
 SELECT * INTO STRICT i FROM public.stock_count_items WHERE stock_count_id=p_count FOR UPDATE;
 IF i.product_id IS NULL OR i.raw_material_id IS NOT NULL OR i.counted_quantity IS NULL OR i.system_quantity IS NULL
 OR i.counted_quantity<0 OR i.counted_quantity>=i.system_quantity
 OR NOT EXISTS(SELECT 1 FROM public.products WHERE id=i.product_id AND branch_id=v_branch AND is_active)
 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_COUNT_SCOPE_UNSUPPORTED'; END IF;
 IF (SELECT count(*) FROM public.product_units WHERE product_id=i.product_id AND is_base)<>1 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_COUNT_UNIT_UNKNOWN'; END IF;
 SELECT id INTO v_unit FROM public.product_units WHERE product_id=i.product_id AND is_base AND conversion_factor=1 FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_PRODUCT_COUNT_UNIT_UNKNOWN'; END IF;
 -- Native removal locks FIFO batches before updating aggregate inventory.
 PERFORM 1 FROM public.inventory_batches WHERE product_id=i.product_id AND warehouse_id=h.warehouse_id
 ORDER BY expiry_date NULLS LAST,created_at,id FOR UPDATE;
 IF (SELECT count(*) FROM public.inventory_batches WHERE product_id=i.product_id AND warehouse_id=h.warehouse_id AND quantity>0)<>1
 OR EXISTS(SELECT 1 FROM public.inventory_batches WHERE product_id=i.product_id AND warehouse_id=h.warehouse_id AND (quantity<0 OR branch_id IS DISTINCT FROM v_branch))
 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_COUNT_FIFO_SOURCE_UNKNOWN'; END IF;
 SELECT * INTO STRICT b FROM public.inventory_batches WHERE product_id=i.product_id AND warehouse_id=h.warehouse_id AND branch_id=v_branch AND quantity>0;
 SELECT quantity INTO v_stock FROM public.inventory WHERE product_id=i.product_id AND warehouse_id=h.warehouse_id AND branch_id=v_branch FOR UPDATE;
 IF NOT FOUND OR v_stock IS DISTINCT FROM i.system_quantity OR b.quantity IS DISTINCT FROM v_stock
 OR b.unit_cost IS NULL OR b.unit_cost<=0 OR b.batch_number IS NULL
 OR round((v_stock-i.counted_quantity)*b.unit_cost,2)<=0
 OR (v_stock-i.counted_quantity)*b.unit_cost IS DISTINCT FROM round((v_stock-i.counted_quantity)*b.unit_cost,2)
 OR EXISTS(SELECT 1 FROM public.inventory_ledger WHERE reference_type='stock_count' AND reference_id=p_count)
 OR EXISTS(SELECT 1 FROM public.journal_entries WHERE reference_type='stock_count' AND reference_id=p_count)
 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_COUNT_FIFO_SOURCE_UNKNOWN'; END IF;
 RETURN p_context||jsonb_build_object('negative',true,'warehouse',h.warehouse_id,'product',i.product_id,'base_unit',v_unit,
 'source_batch',b.id,'batch_number',b.batch_number,'before',v_stock,'counted',i.counted_quantity,'cost',b.unit_cost,'counted_at',h.created_at);
END; $$;
CREATE FUNCTION private.fiscal_product_count_negative_touch(p_count uuid,p_journal uuid,p_context jsonb)
 RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE h public.stock_counts%ROWTYPE; l public.inventory_ledger%ROWTYPE; v_org uuid;v_branch uuid;v_wh uuid;v_product uuid;
 v_day date;v_start timestamptz;v_end timestamptz;v_before numeric;v_counted numeric;v_cost numeric;v_delta numeric;
 v_expected numeric;v_fg numeric;v_variance numeric;v_debit numeric;v_credit numeric;
BEGIN
 v_org:=(p_context->>'organization')::uuid; v_branch:=(p_context->>'branch')::uuid;v_wh:=(p_context->>'warehouse')::uuid;v_product:=(p_context->>'product')::uuid;
 v_day:=(p_context->>'day')::date;v_start:=(p_context->>'start')::timestamptz;v_end:=(p_context->>'end')::timestamptz;
 v_before:=(p_context->>'before')::numeric;v_counted:=(p_context->>'counted')::numeric;v_cost:=(p_context->>'cost')::numeric;
 v_delta:=v_counted-v_before;v_expected:=round(-v_delta*v_cost,2);
 SELECT * INTO STRICT h FROM public.stock_counts WHERE id=p_count AND branch_id=v_branch AND warehouse_id=v_wh AND status='applied';
 IF h.applied_at IS NULL OR h.applied_at<v_start OR h.applied_at>=v_end OR h.created_at IS DISTINCT FROM (p_context->>'counted_at')::timestamptz
 OR NOT EXISTS(SELECT 1 FROM public.inventory WHERE product_id=v_product AND warehouse_id=v_wh AND branch_id=v_branch AND quantity=v_counted)
 OR NOT EXISTS(SELECT 1 FROM public.inventory_batches WHERE id=(p_context->>'source_batch')::uuid AND product_id=v_product AND warehouse_id=v_wh AND branch_id=v_branch AND quantity=v_counted AND unit_cost=v_cost AND batch_number=p_context->>'batch_number')
 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_COUNT_FIFO_SOURCE_UNKNOWN'; END IF;
 SELECT * INTO STRICT l FROM public.inventory_ledger WHERE reference_type='stock_count' AND reference_id=p_count;
 IF l.branch_id IS DISTINCT FROM v_branch OR l.warehouse_id IS DISTINCT FROM v_wh OR l.product_id IS DISTINCT FROM v_product OR l.raw_material_id IS NOT NULL
 OR l.batch_number IS DISTINCT FROM p_context->>'batch_number' OR l.entry_type IS DISTINCT FROM 'adjustment'
 OR l.quantity IS DISTINCT FROM v_delta OR l.unit_cost IS DISTINCT FROM v_cost OR l.total_cost IS DISTINCT FROM v_delta*v_cost
 OR l.before_qty IS DISTINCT FROM v_before OR l.after_qty IS DISTINCT FROM v_counted OR l.created_at<v_start OR l.created_at>=v_end
 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_COUNT_FIFO_SOURCE_UNKNOWN'; END IF;
 IF p_journal IS NULL OR NOT EXISTS(SELECT 1 FROM public.journal_entries WHERE id=p_journal AND branch_id=v_branch AND entry_date=v_day AND reference_type='stock_count' AND reference_id=p_count)
 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_COUNT_JOURNAL_DATE_UNKNOWN'; END IF;
 SELECT sum(jl.debit),sum(jl.credit),sum(jl.credit-jl.debit) FILTER(WHERE a.semantic_key='inventory_fg'),sum(jl.debit-jl.credit) FILTER(WHERE a.semantic_key='stock_variance')
 INTO v_debit,v_credit,v_fg,v_variance FROM public.journal_entry_lines jl LEFT JOIN public.account_mappings a ON a.branch_id=v_branch AND a.account_id=jl.account_id
 AND a.semantic_key IN('inventory_fg','stock_variance') WHERE jl.journal_entry_id=p_journal;
 IF v_debit IS DISTINCT FROM v_expected OR v_credit IS DISTINCT FROM v_expected OR v_fg IS DISTINCT FROM v_expected OR v_variance IS DISTINCT FROM v_expected
 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_COUNT_JOURNAL_SOURCE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,v_branch,v_day);
 INSERT INTO private.fiscal_product_count_negative_source(stock_count_id,branch_id,warehouse_id,product_id,base_unit_id,source_batch_id,effective_date,counted_at,applied_at,before_quantity,counted_quantity,unit_cost,ledger_id,journal_id)
 VALUES(p_count,v_branch,v_wh,v_product,(p_context->>'base_unit')::uuid,(p_context->>'source_batch')::uuid,v_day,h.created_at,h.applied_at,v_before,v_counted,v_cost,l.id,p_journal);
 UPDATE private.fiscal_period_registry SET evidence_revision=evidence_revision+1 WHERE branch_id=v_branch AND organization_id=v_org;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_product_count_negative_ready(uuid),private.fiscal_product_count_negative_validate(uuid,jsonb),private.fiscal_product_count_negative_touch(uuid,uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
-- Extend just the two existing private hooks. Public native writer and earlier positive proof remain byte-identical.
DO $bind$
DECLARE d text;t text;
 v constant text:='IF v_item.product_id IS NULL OR v_item.raw_material_id IS NOT NULL OR v_item.counted_quantity IS NULL';
 m constant text:='IF p_context IS NULL THEN RETURN; END IF;';
BEGIN
 d:=pg_get_functiondef('private.fiscal_product_count_apply_validate(uuid,uuid,jsonb)'::regprocedure);
 t:=pg_get_functiondef('private.fiscal_product_count_apply_touch(uuid,uuid,jsonb)'::regprocedure);
 IF cardinality(string_to_array(d,v))<>2 OR cardinality(string_to_array(t,m))<>2
 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_COUNT_NEGATIVE_BINDING_SOURCE_DRIFT'; END IF;
 d:=replace(d,v,'IF v_item.product_id IS NOT NULL AND v_item.raw_material_id IS NULL AND v_item.counted_quantity<v_item.system_quantity THEN RETURN private.fiscal_product_count_negative_validate(p_count,p_context); END IF;'||chr(10)||' '||v);
 t:=replace(t,m,m||chr(10)||' IF p_context->>''negative''=''true'' THEN PERFORM private.fiscal_product_count_negative_touch(p_count,p_journal,p_context); RETURN; END IF;');
 EXECUTE d; EXECUTE t;
END $bind$;
COMMIT;
