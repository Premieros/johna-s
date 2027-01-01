-- Disabled extension to the existing prospective product-transfer scope.
-- Only proven legacy FIFO, one positive lot, current same-branch raw transfer.
BEGIN;
CREATE FUNCTION private.fiscal_raw_transfer_ready(p_org uuid) RETURNS boolean
 LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$;
CREATE FUNCTION private.fiscal_any_transfer_approval_ready(p_org uuid) RETURNS boolean
 LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT private.fiscal_product_transfer_ready(p_org) IS TRUE OR private.fiscal_raw_transfer_ready(p_org) IS TRUE $$;
CREATE TABLE private.fiscal_raw_transfer_source(
 transfer_id uuid PRIMARY KEY REFERENCES public.warehouse_transfers(id),
 transfer_item_id uuid NOT NULL UNIQUE REFERENCES public.warehouse_transfer_items(id),
 branch_id uuid NOT NULL REFERENCES public.branches(id),raw_material_id uuid NOT NULL REFERENCES public.raw_materials(id),
 unit_id uuid NOT NULL REFERENCES public.measurement_units(id),from_warehouse_id uuid NOT NULL REFERENCES public.warehouses(id),to_warehouse_id uuid NOT NULL REFERENCES public.warehouses(id),
 source_batch_id uuid NOT NULL REFERENCES public.raw_material_batches(id),destination_batch_id uuid NOT NULL UNIQUE REFERENCES public.raw_material_batches(id),
 source_ledger_id bigint NOT NULL UNIQUE REFERENCES public.inventory_ledger(id),destination_ledger_id bigint NOT NULL UNIQUE REFERENCES public.inventory_ledger(id),
 effective_date date NOT NULL,requested_at timestamptz NOT NULL,approved_at timestamptz NOT NULL,
 quantity numeric NOT NULL CHECK(quantity>0),unit_cost numeric NOT NULL CHECK(unit_cost>0),recorded_cost numeric NOT NULL CHECK(recorded_cost>0)
);
ALTER TABLE private.fiscal_raw_transfer_source ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_raw_transfer_source FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_raw_transfer_source_immutable BEFORE UPDATE OR DELETE ON private.fiscal_raw_transfer_source
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE FUNCTION private.fiscal_raw_transfer_validate(p_transfer uuid,p_context jsonb)
 RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE h public.warehouse_transfers%ROWTYPE;i public.warehouse_transfer_items%ROWTYPE;b public.raw_material_batches%ROWTYPE;
 v_org uuid;v_unit uuid;v_from numeric;v_to numeric;v_branch_qty numeric;v_branch_value numeric;v_aggregate numeric;
BEGIN
 SELECT * INTO STRICT h FROM public.warehouse_transfers WHERE id=p_transfer AND status='pending';
 v_org:=(p_context->>'organization')::uuid;
 IF private.fiscal_raw_transfer_ready(v_org) IS NOT TRUE THEN RAISE EXCEPTION 'FISCAL_RAW_TRANSFER_SCOPE_UNSUPPORTED'; END IF;
 SELECT * INTO STRICT i FROM public.warehouse_transfer_items WHERE transfer_id=p_transfer;
 IF i.raw_material_id IS NULL OR i.destination_raw_material_id IS DISTINCT FROM i.raw_material_id OR i.product_id IS NOT NULL OR i.destination_product_id IS NOT NULL
 OR i.quantity IS NULL OR i.quantity<=0 THEN RAISE EXCEPTION 'FISCAL_RAW_TRANSFER_SCOPE_UNSUPPORTED'; END IF;
 SELECT unit_id INTO v_unit FROM public.raw_materials WHERE id=i.raw_material_id AND branch_id=h.branch_id AND is_active FOR SHARE;
 IF NOT FOUND OR v_unit IS NULL THEN RAISE EXCEPTION 'FISCAL_RAW_TRANSFER_UNIT_UNKNOWN'; END IF;
 PERFORM 1 FROM public.measurement_units WHERE id=v_unit AND is_active FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_RAW_TRANSFER_UNIT_UNKNOWN'; END IF;
 -- Same canonical material+branch lock used by both legacy and approved raw writers.
 PERFORM pg_advisory_xact_lock(hashtextextended(i.raw_material_id::text||':'||h.branch_id::text,0));
 IF private.raw_last_price_enabled(h.branch_id,h.from_warehouse_id,i.raw_material_id) IS DISTINCT FROM false
 OR private.raw_last_price_enabled(h.branch_id,h.to_warehouse_id,i.raw_material_id) IS DISTINCT FROM false
 THEN RAISE EXCEPTION 'FISCAL_RAW_TRANSFER_APPROVED_PRICE_UNSUPPORTED'; END IF;
 IF EXISTS(SELECT 1 FROM public.raw_fifo_debts WHERE raw_material_id=i.raw_material_id AND branch_id=h.branch_id AND settled_quantity<debt_quantity)
 OR EXISTS(SELECT 1 FROM public.raw_material_batches WHERE raw_material_id=i.raw_material_id AND branch_id=h.branch_id AND (quantity<0 OR unit_cost IS NULL OR unit_cost<0 OR warehouse_id IS NULL))
 THEN RAISE EXCEPTION 'FISCAL_RAW_TRANSFER_LEGACY_DEBT_UNSUPPORTED'; END IF;
 IF (SELECT count(*) FROM public.raw_material_batches WHERE raw_material_id=i.raw_material_id AND branch_id=h.branch_id AND warehouse_id=h.from_warehouse_id AND quantity>0)<>1
 THEN RAISE EXCEPTION 'FISCAL_RAW_TRANSFER_LOT_UNKNOWN'; END IF;
 SELECT * INTO STRICT b FROM public.raw_material_batches WHERE raw_material_id=i.raw_material_id AND branch_id=h.branch_id AND warehouse_id=h.from_warehouse_id AND quantity>0 FOR UPDATE;
 -- Native receipt does not copy lot dates; never certify a dated lot or a blended/rounded value.
 IF b.quantity<i.quantity OR b.unit_cost IS NULL OR b.unit_cost<=0 OR round(b.unit_cost,4)<>b.unit_cost
 OR round(i.quantity*b.unit_cost,2)<>i.quantity*b.unit_cost OR b.production_date IS NOT NULL OR b.expiry_date IS NOT NULL OR NULLIF(b.batch_number,'') IS NULL
 THEN RAISE EXCEPTION 'FISCAL_RAW_TRANSFER_LOT_UNKNOWN'; END IF;
 SELECT COALESCE(sum(quantity),0),COALESCE(sum(quantity*unit_cost),0) INTO v_branch_qty,v_branch_value FROM public.raw_material_batches WHERE raw_material_id=i.raw_material_id AND branch_id=h.branch_id;
 SELECT quantity INTO v_aggregate FROM public.raw_material_inventory WHERE raw_material_id=i.raw_material_id AND branch_id=h.branch_id FOR UPDATE;
 SELECT COALESCE(quantity,0) INTO v_from FROM public.raw_material_warehouse_inventory WHERE raw_material_id=i.raw_material_id AND branch_id=h.branch_id AND warehouse_id=h.from_warehouse_id;
 SELECT COALESCE(quantity,0) INTO v_to FROM public.raw_material_warehouse_inventory WHERE raw_material_id=i.raw_material_id AND branch_id=h.branch_id AND warehouse_id=h.to_warehouse_id;
 IF v_aggregate IS DISTINCT FROM v_branch_qty OR v_from IS DISTINCT FROM b.quantity
 OR COALESCE(v_to,0) IS DISTINCT FROM (SELECT COALESCE(sum(quantity),0) FROM public.raw_material_batches WHERE raw_material_id=i.raw_material_id AND branch_id=h.branch_id AND warehouse_id=h.to_warehouse_id)
 OR EXISTS(SELECT 1 FROM public.inventory_ledger WHERE reference_type='warehouse_transfer' AND reference_id=p_transfer)
 OR EXISTS(SELECT 1 FROM public.journal_entries WHERE reference_type='warehouse_transfer' AND reference_id=p_transfer)
 THEN RAISE EXCEPTION 'FISCAL_RAW_TRANSFER_SOURCE_UNKNOWN'; END IF;
 RETURN p_context||jsonb_build_object('kind','raw','item',i.id,'raw',i.raw_material_id,'unit',v_unit,'quantity',i.quantity,'cost',b.unit_cost,'source_batch',b.id,
 'source_batch_number',b.batch_number,'from',h.from_warehouse_id,'to',h.to_warehouse_id,'from_before',v_from,'to_before',COALESCE(v_to,0),
 'branch_quantity',v_branch_qty,'branch_value',v_branch_value,'requested',h.created_at);
END; $$;
CREATE FUNCTION private.fiscal_raw_transfer_touch(p_transfer uuid,p_context jsonb)
 RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE h public.warehouse_transfers%ROWTYPE;b public.raw_material_batches%ROWTYPE;v_dest public.raw_material_batches%ROWTYPE;
 lout public.inventory_ledger%ROWTYPE;lin public.inventory_ledger%ROWTYPE;
 v_branch uuid;v_org uuid;v_day date;v_raw uuid;v_from uuid;v_to uuid;v_qty numeric;v_cost numeric;v_start timestamptz;v_end timestamptz;
BEGIN
 v_branch:=(p_context->>'branch')::uuid;v_org:=(p_context->>'organization')::uuid;v_day:=(p_context->>'day')::date;
 v_raw:=(p_context->>'raw')::uuid;v_from:=(p_context->>'from')::uuid;v_to:=(p_context->>'to')::uuid;
 v_qty:=(p_context->>'quantity')::numeric;v_cost:=(p_context->>'cost')::numeric;v_start:=(p_context->>'start')::timestamptz;v_end:=(p_context->>'end')::timestamptz;
 SELECT * INTO STRICT h FROM public.warehouse_transfers WHERE id=p_transfer AND branch_id=v_branch AND from_warehouse_id=v_from AND to_warehouse_id=v_to AND status='approved';
 SELECT * INTO STRICT b FROM public.raw_material_batches WHERE id=(p_context->>'source_batch')::uuid AND raw_material_id=v_raw AND branch_id=v_branch AND warehouse_id=v_from;
 SELECT * INTO STRICT v_dest FROM public.raw_material_batches WHERE source_type='warehouse_transfer' AND source_id=p_transfer AND raw_material_id=v_raw AND branch_id=v_branch AND warehouse_id=v_to;
 SELECT * INTO STRICT lout FROM public.inventory_ledger WHERE reference_type='warehouse_transfer' AND reference_id=p_transfer AND warehouse_id=v_from;
 SELECT * INTO STRICT lin FROM public.inventory_ledger WHERE reference_type='warehouse_transfer' AND reference_id=p_transfer AND warehouse_id=v_to;
 IF h.approved_by IS DISTINCT FROM auth.uid() OR h.approved_at IS NULL OR h.approved_at<v_start OR h.approved_at>=v_end
 OR h.created_at IS DISTINCT FROM (p_context->>'requested')::timestamptz OR b.quantity IS DISTINCT FROM (p_context->>'from_before')::numeric-v_qty
 OR b.unit_cost IS DISTINCT FROM v_cost OR b.batch_number IS DISTINCT FROM p_context->>'source_batch_number'
 OR v_dest.quantity IS DISTINCT FROM v_qty OR v_dest.unit_cost IS DISTINCT FROM v_cost
 OR v_dest.created_at<v_start OR v_dest.created_at>=v_end
 OR lout.branch_id IS DISTINCT FROM v_branch OR lin.branch_id IS DISTINCT FROM v_branch OR lout.raw_material_id IS DISTINCT FROM v_raw OR lin.raw_material_id IS DISTINCT FROM v_raw
 OR lout.product_id IS NOT NULL OR lin.product_id IS NOT NULL OR lout.entry_type IS DISTINCT FROM 'transfer' OR lin.entry_type IS DISTINCT FROM 'transfer'
 OR lout.quantity IS DISTINCT FROM -v_qty OR lin.quantity IS DISTINCT FROM v_qty OR lout.unit_cost IS DISTINCT FROM v_cost OR lin.unit_cost IS DISTINCT FROM v_cost
 OR lout.total_cost IS DISTINCT FROM -v_qty*v_cost OR lin.total_cost IS DISTINCT FROM v_qty*v_cost
 OR lout.batch_number IS DISTINCT FROM b.batch_number OR lin.batch_number IS DISTINCT FROM v_dest.batch_number
 OR lout.created_at<v_start OR lout.created_at>=v_end OR lin.created_at<v_start OR lin.created_at>=v_end
 OR (SELECT count(*) FROM public.inventory_ledger WHERE reference_type='warehouse_transfer' AND reference_id=p_transfer)<>2
 OR EXISTS(SELECT 1 FROM public.journal_entries WHERE reference_type='warehouse_transfer' AND reference_id=p_transfer)
 OR EXISTS(SELECT 1 FROM public.raw_fifo_debts WHERE raw_material_id=v_raw AND branch_id=v_branch AND settled_quantity<debt_quantity)
 OR (SELECT COALESCE(sum(quantity),0) FROM public.raw_material_batches WHERE raw_material_id=v_raw AND branch_id=v_branch) IS DISTINCT FROM (p_context->>'branch_quantity')::numeric
 OR (SELECT COALESCE(sum(quantity*unit_cost),0) FROM public.raw_material_batches WHERE raw_material_id=v_raw AND branch_id=v_branch) IS DISTINCT FROM (p_context->>'branch_value')::numeric
 OR (SELECT quantity FROM public.raw_material_inventory WHERE raw_material_id=v_raw AND branch_id=v_branch) IS DISTINCT FROM (p_context->>'branch_quantity')::numeric
 OR (SELECT COALESCE(sum(quantity),0) FROM public.raw_material_batches WHERE raw_material_id=v_raw AND branch_id=v_branch AND warehouse_id=v_to) IS DISTINCT FROM (p_context->>'to_before')::numeric+v_qty
 THEN RAISE EXCEPTION 'FISCAL_RAW_TRANSFER_SOURCE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,v_branch,v_day);
 INSERT INTO private.fiscal_raw_transfer_source(transfer_id,transfer_item_id,branch_id,raw_material_id,unit_id,from_warehouse_id,to_warehouse_id,source_batch_id,destination_batch_id,source_ledger_id,destination_ledger_id,effective_date,requested_at,approved_at,quantity,unit_cost,recorded_cost)
 VALUES(p_transfer,(p_context->>'item')::uuid,v_branch,v_raw,(p_context->>'unit')::uuid,v_from,v_to,b.id,v_dest.id,lout.id,lin.id,v_day,h.created_at,h.approved_at,v_qty,v_cost,v_qty*v_cost);
 UPDATE private.fiscal_period_registry SET evidence_revision=evidence_revision+1 WHERE branch_id=v_branch AND organization_id=v_org;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_raw_transfer_ready(uuid),private.fiscal_any_transfer_approval_ready(uuid),private.fiscal_raw_transfer_validate(uuid,jsonb),private.fiscal_raw_transfer_touch(uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
-- Keep public canonical binding bytes exactly the same; extend its private
-- dispatch behind independent hard-false readiness. The original product
-- stage still takes the registry and touches only on supported product effect.
DO $bind$
DECLARE e text;v text;t text;
 item_marker constant text:=$m$SELECT * INTO STRICT i FROM public.warehouse_transfer_items WHERE transfer_id=p_transfer FOR UPDATE;$m$;
 touch_marker constant text:=$m$IF p_context IS NULL THEN RETURN; END IF;$m$;
BEGIN
 e:=pg_get_functiondef('private.fiscal_product_transfer_enter(uuid)'::regprocedure);
 v:=pg_get_functiondef('private.fiscal_product_transfer_validate(uuid,jsonb)'::regprocedure);
 t:=pg_get_functiondef('private.fiscal_product_transfer_touch(uuid,jsonb)'::regprocedure);
 IF cardinality(string_to_array(e,'private.fiscal_product_transfer_ready('))<>3 OR cardinality(string_to_array(v,'private.fiscal_product_transfer_ready('))<>3
 OR cardinality(string_to_array(v,item_marker))<>2 OR cardinality(string_to_array(t,touch_marker))<>2
 THEN RAISE EXCEPTION 'FISCAL_RAW_TRANSFER_BINDING_SOURCE_DRIFT'; END IF;
 e:=replace(e,'private.fiscal_product_transfer_ready(','private.fiscal_any_transfer_approval_ready(');
 v:=replace(v,'private.fiscal_product_transfer_ready(','private.fiscal_any_transfer_approval_ready(');
 v:=replace(v,item_marker,item_marker||chr(10)||$m$ IF i.raw_material_id IS NOT NULL THEN RETURN private.fiscal_raw_transfer_validate(p_transfer,p_context); END IF;
 IF private.fiscal_product_transfer_ready(v_org) IS NOT TRUE THEN RAISE EXCEPTION 'FISCAL_PRODUCT_TRANSFER_SCOPE_UNSUPPORTED'; END IF;$m$);
 t:=replace(t,touch_marker,touch_marker||chr(10)||$m$ IF p_context->>'kind'='raw' THEN PERFORM private.fiscal_raw_transfer_touch(p_transfer,p_context); RETURN; END IF;$m$);
 EXECUTE e;EXECUTE v;EXECUTE t;
END $bind$;
COMMIT;
