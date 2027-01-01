-- Inert product-only, single-line, positive current approved stock count apply.
-- Raw-only and mixed historical count semantics require separate source proof.
BEGIN;
CREATE FUNCTION private.fiscal_product_count_apply_ready(p_org uuid) RETURNS boolean
 LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$;
CREATE TABLE private.fiscal_product_count_apply_source(
 stock_count_id uuid PRIMARY KEY REFERENCES public.stock_counts(id),
 branch_id uuid NOT NULL REFERENCES public.branches(id), warehouse_id uuid NOT NULL REFERENCES public.warehouses(id),
 product_id uuid NOT NULL REFERENCES public.products(id), base_unit_id uuid NOT NULL REFERENCES public.product_units(id),
 effective_date date NOT NULL, counted_at timestamptz NOT NULL, applied_at timestamptz NOT NULL,
 before_quantity numeric NOT NULL, counted_quantity numeric NOT NULL, unit_cost numeric NOT NULL,
 ledger_id bigint NOT NULL UNIQUE REFERENCES public.inventory_ledger(id), journal_id uuid NOT NULL UNIQUE REFERENCES public.journal_entries(id),
 CHECK(counted_quantity>before_quantity AND unit_cost>0)
);
ALTER TABLE private.fiscal_product_count_apply_source ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_product_count_apply_source FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_product_count_apply_source_immutable BEFORE UPDATE OR DELETE ON private.fiscal_product_count_apply_source
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE FUNCTION private.fiscal_product_count_apply_enter(p_count uuid)
 RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_branch uuid; v_org uuid; v_status text; v_day date; v_start timestamptz; v_end timestamptz;
BEGIN
 SELECT c.branch_id,b.organization_id,c.status INTO v_branch,v_org,v_status FROM public.stock_counts c JOIN public.branches b ON b.id=c.branch_id AND b.is_active WHERE c.id=p_count;
 IF NOT FOUND OR private.fiscal_stage_ready(v_org) IS NOT TRUE OR private.fiscal_product_count_apply_ready(v_org) IS NOT TRUE THEN RETURN NULL; END IF;
 -- Leave ordinary not-found, denied and terminal contracts to the existing writer.
 IF auth.uid() IS NULL OR NOT public.user_may_access_branch(v_branch) OR NOT public.can_permission('inventory.count.apply') OR v_status IS DISTINCT FROM 'approved' THEN RETURN NULL; END IF;
 PERFORM 1 FROM private.fiscal_period_registry WHERE branch_id=v_branch AND organization_id=v_org FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 PERFORM 1 FROM public.branch_settings WHERE branch_id=v_branch FOR SHARE;
 PERFORM 1 FROM public.business_day_state WHERE branch_id=v_branch FOR SHARE;
 v_day:=private.fiscal_stage_current_fixed_date(v_org,v_branch);
 IF v_day IS NULL THEN RAISE EXCEPTION 'FISCAL_EFFECTIVE_DATE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,v_branch,v_day);
 SELECT started_at INTO v_start FROM public.business_day_state WHERE branch_id=v_branch AND business_date=v_day;
 v_end:=private.business_day_fixed_cutoff(v_branch,v_day);
 IF v_start IS NULL OR v_end IS NULL OR v_start>=v_end THEN RAISE EXCEPTION 'FISCAL_EFFECTIVE_DATE_UNKNOWN'; END IF;
 RETURN jsonb_build_object('branch',v_branch,'organization',v_org,'day',v_day,'start',v_start,'end',v_end);
END; $$;
CREATE FUNCTION private.fiscal_product_count_apply_validate(p_count uuid,p_branch uuid,p_context jsonb)
 RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid; v_header public.stock_counts%ROWTYPE; v_item public.stock_count_items%ROWTYPE;
 v_base uuid; v_stock numeric; v_cost numeric; v_start timestamptz; v_end timestamptz;
BEGIN
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 IF p_context IS NULL THEN
   IF private.fiscal_stage_ready(v_org) IS TRUE AND private.fiscal_product_count_apply_ready(v_org) IS TRUE THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
   RETURN NULL;
 END IF;
 IF (p_context->>'branch')::uuid IS DISTINCT FROM p_branch OR (p_context->>'organization')::uuid IS DISTINCT FROM v_org THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 SELECT * INTO STRICT v_header FROM public.stock_counts WHERE id=p_count AND branch_id=p_branch AND status='approved';
 v_start:=(p_context->>'start')::timestamptz; v_end:=(p_context->>'end')::timestamptz;
 IF v_header.created_at IS NULL OR v_header.created_at<v_start OR v_header.created_at>=v_end
 OR v_header.approved_at IS NULL OR v_header.approved_at<v_header.created_at OR v_header.approved_at>=v_end
 THEN RAISE EXCEPTION 'FISCAL_COUNT_MEASUREMENT_DATE_UNKNOWN'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.warehouses WHERE id=v_header.warehouse_id AND branch_id=p_branch AND is_active)
 OR (SELECT count(*) FROM public.stock_count_items WHERE stock_count_id=p_count)<>1
 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_COUNT_SCOPE_UNSUPPORTED'; END IF;
 SELECT * INTO STRICT v_item FROM public.stock_count_items WHERE stock_count_id=p_count FOR UPDATE;
 IF v_item.product_id IS NULL OR v_item.raw_material_id IS NOT NULL OR v_item.counted_quantity IS NULL
 OR v_item.system_quantity IS NULL OR v_item.counted_quantity<=v_item.system_quantity OR v_item.system_quantity<0
 OR v_item.unit_cost IS NULL OR v_item.unit_cost<=0 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_COUNT_SCOPE_UNSUPPORTED'; END IF;
 SELECT cost_price INTO v_cost FROM public.products WHERE id=v_item.product_id AND branch_id=p_branch AND is_active FOR SHARE;
 IF NOT FOUND OR v_cost IS DISTINCT FROM v_item.unit_cost THEN RAISE EXCEPTION 'FISCAL_PRODUCT_COUNT_COST_UNKNOWN'; END IF;
 IF (SELECT count(*) FROM public.product_units WHERE product_id=v_item.product_id AND is_base)<>1 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_COUNT_UNIT_UNKNOWN'; END IF;
 SELECT id INTO v_base FROM public.product_units WHERE product_id=v_item.product_id AND is_base AND conversion_factor=1 FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_PRODUCT_COUNT_UNIT_UNKNOWN'; END IF;
 SELECT quantity INTO v_stock FROM public.inventory WHERE product_id=v_item.product_id AND warehouse_id=v_header.warehouse_id AND branch_id=p_branch FOR UPDATE;
 IF NOT FOUND OR v_stock IS DISTINCT FROM v_item.system_quantity THEN RAISE EXCEPTION 'FISCAL_PRODUCT_COUNT_QUANTITY_CHANGED'; END IF;
 IF EXISTS(SELECT 1 FROM public.inventory_ledger WHERE reference_type='stock_count' AND reference_id=p_count)
 OR EXISTS(SELECT 1 FROM public.journal_entries WHERE reference_type='stock_count' AND reference_id=p_count)
 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_COUNT_SOURCE_UNKNOWN'; END IF;
 RETURN p_context||jsonb_build_object('warehouse',v_header.warehouse_id,'product',v_item.product_id,'base_unit',v_base,
 'before',v_stock,'counted',v_item.counted_quantity,'cost',v_item.unit_cost,'counted_at',v_header.created_at,'number',v_header.count_number);
END; $$;
CREATE FUNCTION private.fiscal_product_count_apply_touch(p_count uuid,p_journal uuid,p_context jsonb)
 RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid; v_branch uuid; v_day date; v_wh uuid; v_product uuid; v_before numeric; v_counted numeric; v_cost numeric;
 v_ledger public.inventory_ledger%ROWTYPE; v_header public.stock_counts%ROWTYPE; v_start timestamptz; v_end timestamptz;
 v_expected numeric; v_fg numeric; v_variance numeric; v_debit numeric; v_credit numeric;
BEGIN
 IF p_context IS NULL THEN RETURN; END IF;
 v_org:=(p_context->>'organization')::uuid;v_branch:=(p_context->>'branch')::uuid;v_day:=(p_context->>'day')::date;
 v_wh:=(p_context->>'warehouse')::uuid;v_product:=(p_context->>'product')::uuid;v_before:=(p_context->>'before')::numeric;
 v_counted:=(p_context->>'counted')::numeric;v_cost:=(p_context->>'cost')::numeric;
 v_start:=(p_context->>'start')::timestamptz;v_end:=(p_context->>'end')::timestamptz;
 SELECT * INTO STRICT v_header FROM public.stock_counts WHERE id=p_count AND branch_id=v_branch AND warehouse_id=v_wh AND status='applied';
 IF v_header.applied_at IS NULL OR v_header.applied_at<v_start OR v_header.applied_at>=v_end
 OR v_header.created_at IS DISTINCT FROM (p_context->>'counted_at')::timestamptz
 OR NOT EXISTS(SELECT 1 FROM public.inventory WHERE product_id=v_product AND warehouse_id=v_wh AND branch_id=v_branch AND quantity=v_counted)
 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_COUNT_SOURCE_UNKNOWN'; END IF;
 SELECT * INTO STRICT v_ledger FROM public.inventory_ledger WHERE reference_type='stock_count' AND reference_id=p_count;
 IF v_ledger.branch_id IS DISTINCT FROM v_branch OR v_ledger.warehouse_id IS DISTINCT FROM v_wh OR v_ledger.product_id IS DISTINCT FROM v_product
 OR v_ledger.raw_material_id IS NOT NULL OR v_ledger.quantity IS DISTINCT FROM v_counted-v_before OR v_ledger.unit_cost IS DISTINCT FROM v_cost
 OR v_ledger.before_qty IS DISTINCT FROM v_before OR v_ledger.after_qty IS DISTINCT FROM v_counted
 OR v_ledger.total_cost IS DISTINCT FROM (v_counted-v_before)*v_cost OR v_ledger.created_at<v_start OR v_ledger.created_at>=v_end
 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_COUNT_SOURCE_UNKNOWN'; END IF;
 IF p_journal IS NULL OR NOT EXISTS(SELECT 1 FROM public.journal_entries WHERE id=p_journal AND branch_id=v_branch AND entry_date=v_day AND reference_type='stock_count' AND reference_id=p_count)
 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_COUNT_JOURNAL_DATE_UNKNOWN'; END IF;
 v_expected:=round((v_counted-v_before)*v_cost,2);
 SELECT sum(l.debit),sum(l.credit),sum(l.debit-l.credit) FILTER(WHERE a.semantic_key='inventory_fg'),sum(l.credit-l.debit) FILTER(WHERE a.semantic_key='stock_variance')
 INTO v_debit,v_credit,v_fg,v_variance FROM public.journal_entry_lines l LEFT JOIN public.account_mappings a ON a.branch_id=v_branch AND a.account_id=l.account_id
 AND a.semantic_key IN('inventory_fg','stock_variance') WHERE l.journal_entry_id=p_journal;
 IF v_debit IS DISTINCT FROM v_expected OR v_credit IS DISTINCT FROM v_expected OR v_fg IS DISTINCT FROM v_expected OR v_variance IS DISTINCT FROM v_expected
 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_COUNT_JOURNAL_SOURCE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,v_branch,v_day);
 INSERT INTO private.fiscal_product_count_apply_source(stock_count_id,branch_id,warehouse_id,product_id,base_unit_id,effective_date,counted_at,applied_at,before_quantity,counted_quantity,unit_cost,ledger_id,journal_id)
 VALUES(p_count,v_branch,v_wh,v_product,(p_context->>'base_unit')::uuid,v_day,v_header.created_at,v_header.applied_at,v_before,v_counted,v_cost,v_ledger.id,p_journal);
 UPDATE private.fiscal_period_registry SET evidence_revision=evidence_revision+1 WHERE branch_id=v_branch AND organization_id=v_org;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_product_count_apply_ready(uuid),private.fiscal_product_count_apply_enter(uuid),private.fiscal_product_count_apply_validate(uuid,uuid,jsonb),private.fiscal_product_count_apply_touch(uuid,uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
DO $bind$
DECLARE d text;
 decl constant text:='DECLARE'||chr(10)||'  v_count public.stock_counts%ROWTYPE;';
 lock_marker constant text:=$m$SELECT *
      INTO v_count
      FROM public.stock_counts
      WHERE id = p_stock_count_id
      FOR UPDATE;$m$;
 native_auth constant text:=$m$IF NOT public.user_may_access_branch(v_count.branch_id) THEN
      RETURN jsonb_build_object('success', false, 'error', 'BRANCH_MISMATCH');
    END IF;$m$;
 success constant text:=$m$RETURN jsonb_build_object(
      'success', true,
      'items_applied', v_applied,$m$;
BEGIN
 d:=pg_get_functiondef('public.apply_stock_count(uuid)'::regprocedure);
 IF cardinality(string_to_array(d,decl))<>2 OR cardinality(string_to_array(d,lock_marker))<>2
 OR cardinality(string_to_array(d,native_auth))<>2 OR cardinality(string_to_array(d,success))<>2
 OR position('RETURN private.apply_raw_stock_count_last_price(p_stock_count_id)' IN d)=0
 THEN RAISE EXCEPTION 'FISCAL_PRODUCT_COUNT_BINDING_SOURCE_DRIFT'; END IF;
 d:=replace(d,decl,decl||chr(10)||'  v_fiscal_count_context jsonb;');
 d:=replace(d,lock_marker,'v_fiscal_count_context:=private.fiscal_product_count_apply_enter(p_stock_count_id);'||chr(10)||'    '||lock_marker);
 d:=replace(d,native_auth,native_auth||chr(10)||'    v_fiscal_count_context:=private.fiscal_product_count_apply_validate(p_stock_count_id,v_count.branch_id,v_fiscal_count_context);');
 d:=replace(d,success,'PERFORM private.fiscal_product_count_apply_touch(p_stock_count_id,v_journal_id,v_fiscal_count_context);'||chr(10)||'    '||success);
 EXECUTE d;
END $bind$;
COMMIT;
