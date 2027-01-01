-- Whole original recorded stock and signed new movement carry. Explicit quantity-only, no old lot fabrication. Private draft only.
BEGIN;

CREATE TABLE private.fiscal_late_stock_carry_projection(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),observation_id uuid NOT NULL REFERENCES private.fiscal_late_existing_event_observation(id),
 core_projection_id uuid NOT NULL REFERENCES private.fiscal_late_existing_core_projection(id),owner_id uuid NOT NULL,organization_id uuid NOT NULL,request_id uuid NOT NULL,
 observation_digest text NOT NULL,core_digest text NOT NULL,projection_digest text NOT NULL CHECK(projection_digest~'^[0-9a-f]{32}$'),
 observed_at timestamptz NOT NULL DEFAULT statement_timestamp(),coordinate_count int NOT NULL,quantity_known_count int NOT NULL,value_known_count int NOT NULL,
 scope_issue_count int NOT NULL,scope_issues jsonb NOT NULL,UNIQUE(observation_id,request_id),
 CHECK(value_known_count<=quantity_known_count AND quantity_known_count<=coordinate_count)
);
CREATE TABLE private.fiscal_late_stock_carry_pin(
 projection_id uuid NOT NULL REFERENCES private.fiscal_late_stock_carry_projection(id),branch_id uuid NOT NULL,coordinate_key text NOT NULL,
 kind text NOT NULL CHECK(kind IN('raw','product')),item_id uuid,warehouse_id uuid,
 quantity_status text NOT NULL, value_status text NOT NULL, payload jsonb NOT NULL,pin_digest text NOT NULL CHECK(pin_digest~'^[0-9a-f]{32}$'),
 PRIMARY KEY(projection_id,coordinate_key)
);
ALTER TABLE private.fiscal_late_stock_carry_projection ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.fiscal_late_stock_carry_pin ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_late_stock_carry_projection,private.fiscal_late_stock_carry_pin FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_late_stock_carry_projection_immutable BEFORE UPDATE OR DELETE ON private.fiscal_late_stock_carry_projection FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE TRIGGER fiscal_late_stock_carry_pin_immutable BEFORE UPDATE OR DELETE ON private.fiscal_late_stock_carry_pin FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

-- Exact current stock closing carry candidate with separate quantity and value
-- status; no inferred historical zero, no lot reassignment.
CREATE FUNCTION private.fiscal_late_stock_coordinate_fact(o private.fiscal_late_existing_event_observation,c private.fiscal_late_existing_core_projection,p_branch uuid,p_kind text,p_item uuid,p_warehouse uuid,p_cutoff timestamptz)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE lot_rows jsonb;cache_rows jsonb;movement_rows jsonb:='[]';debt_rows jsonb:='[]';old_source public.inventory_ledger%ROWTYPE;l public.inventory_ledger%ROWTYPE;k private.fiscal_late_existing_core_pin%ROWTYPE;
 qlots numeric;qcache numeric;v_lots numeric;debt numeric;old_qty numeric;cursor_qty numeric;new_qty numeric:=0;new_value numeric:=0;value_known boolean:=true;lot_bad boolean;cache_bad boolean;reason text;value_reason text:='ORIGINAL_LOT_VALUE_CHAIN_NOT_PROVEN';price_source jsonb;
 mode_old boolean:=false;v_old numeric;pc record;po record;
BEGIN
 IF p_kind NOT IN('product','raw') OR p_warehouse IS NULL OR p_item IS NULL OR p_cutoff IS NULL
 OR NOT EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=p_warehouse AND w.branch_id=p_branch)
 OR (p_kind='product' AND NOT EXISTS(SELECT 1 FROM public.products x WHERE x.id=p_item AND x.branch_id=p_branch))
 OR (p_kind='raw' AND NOT EXISTS(SELECT 1 FROM public.raw_materials x WHERE x.id=p_item AND x.branch_id=p_branch))
 THEN RETURN jsonb_build_object('quantity_status','unresolved','reason','STOCK_COORDINATE_SCOPE_UNKNOWN','value_status','unresolved','value_reason','STOCK_COORDINATE_SCOPE_UNKNOWN','source_manifest','{}'::jsonb); END IF;
 IF p_kind='product' THEN
  SELECT sum(x.quantity),sum(x.quantity*x.unit_cost),bool_or(x.unit_cost IS NULL OR x.unit_cost<0 OR x.quantity IS NULL),coalesce(jsonb_agg(jsonb_build_array(x.id,md5(to_jsonb(x)::text),x.quantity,x.unit_cost) ORDER BY x.id),'[]'::jsonb)
  INTO qlots,v_lots,lot_bad,lot_rows FROM public.inventory_batches x WHERE x.branch_id=p_branch AND x.warehouse_id=p_warehouse AND x.product_id=p_item;
  SELECT sum(x.quantity),bool_or(x.quantity IS NULL),coalesce(jsonb_agg(jsonb_build_array(x.id,md5(to_jsonb(x)::text),x.quantity) ORDER BY x.id),'[]'::jsonb)
  INTO qcache,cache_bad,cache_rows FROM public.inventory x WHERE x.branch_id=p_branch AND x.warehouse_id=p_warehouse AND x.product_id=p_item;
 ELSE
  SELECT sum(x.quantity),sum(x.quantity*x.unit_cost),bool_or(x.unit_cost IS NULL OR x.unit_cost<0 OR x.quantity IS NULL),coalesce(jsonb_agg(jsonb_build_array(x.id,md5(to_jsonb(x)::text),x.quantity,x.unit_cost) ORDER BY x.id),'[]'::jsonb)
  INTO qlots,v_lots,lot_bad,lot_rows FROM public.raw_material_batches x WHERE x.branch_id=p_branch AND x.warehouse_id=p_warehouse AND x.raw_material_id=p_item;
  SELECT sum(x.quantity),bool_or(x.quantity IS NULL),coalesce(jsonb_agg(jsonb_build_array(md5(to_jsonb(x)::text),x.quantity) ORDER BY md5(to_jsonb(x)::text)),'[]'::jsonb)
  INTO qcache,cache_bad,cache_rows FROM public.raw_material_warehouse_inventory x WHERE x.branch_id=p_branch AND x.warehouse_id=p_warehouse AND x.raw_material_id=p_item;
  SELECT sum(debt_quantity-settled_quantity),coalesce(jsonb_agg(jsonb_build_array(x.id,md5(to_jsonb(x)::text),x.debt_quantity,x.settled_quantity) ORDER BY x.id),'[]'::jsonb)
  INTO debt,debt_rows FROM public.raw_fifo_debts x WHERE x.branch_id=p_branch AND x.warehouse_id=p_warehouse AND x.raw_material_id=p_item;
 END IF;
 -- A missing stock/daily source is not a known historical zero.
 IF qlots IS NULL AND qcache=0 AND jsonb_array_length(lot_rows)=0 THEN qlots:=0;v_lots:=0;lot_bad:=false; END IF;
 IF qlots IS NULL OR coalesce(cache_bad,false) OR (qcache IS NOT NULL AND qcache IS DISTINCT FROM qlots)
 THEN reason:='CURRENT_LOT_OR_CACHE_QUANTITY_UNKNOWN'; END IF;
 SELECT * INTO old_source FROM public.inventory_ledger x WHERE x.branch_id=p_branch AND x.warehouse_id=p_warehouse
  AND CASE WHEN p_kind='product' THEN x.product_id=p_item AND x.raw_material_id IS NULL ELSE x.raw_material_id=p_item AND x.product_id IS NULL END
  AND x.created_at<p_cutoff ORDER BY x.created_at DESC,x.id DESC LIMIT 1;
 IF NOT FOUND OR old_source.before_qty IS NULL OR old_source.after_qty IS NULL OR old_source.after_qty-old_source.before_qty IS DISTINCT FROM old_source.quantity
 THEN reason:=coalesce(reason,'ORIGINAL_TERMINAL_MOVEMENT_UNKNOWN'); ELSE old_qty:=old_source.after_qty;cursor_qty:=old_qty; END IF;
 FOR l IN SELECT * FROM public.inventory_ledger x WHERE x.branch_id=p_branch AND x.warehouse_id=p_warehouse
  AND CASE WHEN p_kind='product' THEN x.product_id=p_item AND x.raw_material_id IS NULL ELSE x.raw_material_id=p_item AND x.product_id IS NULL END
  AND x.created_at>=p_cutoff ORDER BY x.created_at,x.id LOOP
  SELECT * INTO k FROM private.fiscal_late_existing_core_pin WHERE projection_id=c.id AND branch_id=p_branch AND source_kind='inventory' AND source_id=l.id::text;
  IF NOT FOUND OR k.proof_status NOT IN('verified_inventory','quantity_only') OR k.source_digest IS DISTINCT FROM md5(to_jsonb(l)::text)
   OR l.created_at>o.observed_at OR l.before_qty IS NULL OR l.after_qty IS NULL OR l.after_qty-l.before_qty IS DISTINCT FROM l.quantity OR l.before_qty IS DISTINCT FROM cursor_qty
  THEN reason:=coalesce(reason,'NEW_QUANTITY_CHAIN_OR_SOURCE_UNVERIFIED');
  ELSE
   cursor_qty:=l.after_qty;new_qty:=new_qty+l.quantity;
   IF k.proof_status='verified_inventory' THEN new_value:=new_value+l.total_cost; ELSE value_known:=false; END IF;
  END IF;
  movement_rows:=movement_rows||jsonb_build_array(jsonb_build_array(l.id,md5(to_jsonb(l)::text),k.pin_digest,l.before_qty,l.after_qty,l.quantity));
 END LOOP;
 IF cursor_qty IS DISTINCT FROM qlots THEN reason:=coalesce(reason,'CURRENT_QUANTITY_DOES_NOT_RECONCILE'); END IF;
 IF reason IS NULL AND p_kind='raw' THEN
  SELECT EXISTS(SELECT 1 FROM private.raw_cost_v2_activated_coordinates x WHERE x.branch_id=p_branch AND x.warehouse_id IS NULL AND x.raw_material_id IS NULL AND x.activated_at<p_cutoff) INTO mode_old;
  IF mode_old AND coalesce(debt,0)=0 AND NOT coalesce(lot_bad,false) THEN
   SELECT * INTO po FROM private.resolve_approved_raw_prices(p_branch,ARRAY[p_item],p_cutoff-interval '1 microsecond',true);
   SELECT * INTO pc FROM (
    SELECT x.*,CASE WHEN x.source_kind='purchase_items' THEN (norm.value->>'stock_unit_cost')::numeric(18,6) ELSE x.unit_cost::numeric(18,6) END normalized_cost,
     CASE WHEN x.source_kind IN('inventory_ledger','purchase_items') THEN 'purchase' WHEN x.source_kind='stock_count_items' THEN 'stock_count' ELSE 'pricing' END canonical_price_source
    FROM private.raw_approved_price_read_model x
    LEFT JOIN LATERAL(SELECT public._normalize_raw_purchase_uom(x.raw_material_id,x.purchase_quantity,x.unit_cost,x.purchase_unit) value WHERE x.source_kind='purchase_items')norm ON true
    WHERE x.branch_id=p_branch AND x.raw_material_id=p_item AND x.priced_at<p_cutoff AND private.raw_approved_price_visible_mode(x.source_kind,x.source_id,x.parent_id,x.raw_material_id,x.branch_id,true)
    AND(x.source_kind<>'purchase_items' OR (coalesce((norm.value->>'success')::boolean,false) AND coalesce((norm.value->>'stock_unit_cost')::numeric,0)>0))
    ORDER BY x.priced_at DESC NULLS LAST,x.source_rank,x.reference_number DESC NULLS LAST,x.event_id DESC LIMIT 1
   )x;
   IF po.unit_cost IS NOT NULL AND po.unit_cost>0 AND pc.normalized_cost IS NOT NULL AND pc.normalized_cost=po.unit_cost AND pc.priced_at=po.priced_at AND pc.canonical_price_source=po.price_source
    AND pc.reference_number IS NOT DISTINCT FROM po.reference_number AND pc.source_created_at<p_cutoff THEN
    v_old:=round(old_qty*po.unit_cost,2);value_reason:=NULL;
    price_source:=jsonb_build_object('source_kind',pc.source_kind,'source_id',pc.source_id,'event_id',pc.event_id,'source_digest',md5(to_jsonb(pc)::text),'unit_cost',po.unit_cost,'priced_at',po.priced_at);
   ELSE value_reason:='ORIGINAL_APPROVED_PRICE_UNKNOWN_OR_LATE_RECORDED'; END IF;
  ELSIF coalesce(debt,0)<>0 THEN value_reason:='OUTSTANDING_FIFO_DEBT_PRESERVED'; END IF;
 END IF;
 RETURN jsonb_build_object('quantity_status',CASE WHEN reason IS NULL THEN 'recorded_quantity_reconciled' ELSE 'unresolved' END,'reason',reason,
  'recorded_current_lot_quantity',qlots,'recorded_current_cache_quantity',qcache,'recorded_current_lot_value',CASE WHEN NOT coalesce(lot_bad,true) THEN v_lots END,
  'recorded_old_quantity_candidate',CASE WHEN reason IS NULL THEN old_qty END,'verified_new_quantity_movement',CASE WHEN reason IS NULL THEN new_qty END,
  'verified_new_recorded_value_movement',CASE WHEN reason IS NULL AND value_known THEN new_value END,'outstanding_fifo_debt_quantity',debt,
  'value_status',CASE WHEN v_old IS NOT NULL THEN 'recorded_approved_price_candidate' ELSE 'unresolved' END,'value_reason',value_reason,'recorded_old_value_candidate',v_old,
  'source_manifest',jsonb_build_object('lot_sources',lot_rows,'cache_sources',cache_rows,'new_movement_sources',movement_rows,'fifo_debt_sources',debt_rows,'old_ledger_source',CASE WHEN old_source.id IS NOT NULL THEN jsonb_build_array(old_source.id,md5(to_jsonb(old_source)::text)) END,'approved_price_source',price_source,'terminal_cutoff',p_cutoff));
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_stock_coordinate_fact(private.fiscal_late_existing_event_observation,private.fiscal_late_existing_core_projection,uuid,text,uuid,uuid,timestamptz) FROM PUBLIC,anon,authenticated,service_role;


CREATE FUNCTION private.fiscal_late_stock_whole_scope_materialize(o private.fiscal_late_existing_event_observation,c private.fiscal_late_existing_core_projection,a private.fiscal_late_observed_archive)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE b uuid;w jsonb;cutoff timestamptz;rows jsonb:='[]';branchrows jsonb;scope_issues jsonb:='[]';scope_count int:=0;coord_count int:=0;source_count bigint:=0;n bigint;
BEGIN
 IF o.id IS DISTINCT FROM c.observation_id OR o.archive_id IS DISTINCT FROM a.id OR c.observation_digest IS DISTINCT FROM o.manifest_digest
 OR o.owner_id IS DISTINCT FROM auth.uid() OR a.owner_id IS DISTINCT FROM auth.uid() OR NOT private.fiscal_stage_owner(a.organization_id)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_STOCK_SOURCE_REQUIRED'); END IF;
 FOREACH b IN ARRAY a.branch_scope LOOP
  SELECT x INTO w FROM jsonb_array_elements(o.window_manifest)x WHERE x->>'branch'=b::text;
  cutoff:=(w->>'cutoff')::timestamptz;
  IF w IS NULL OR w->>'terminal_valid' IS DISTINCT FROM 'true' OR cutoff IS NULL THEN
   cutoff:=NULL;scope_count:=scope_count+1;scope_issues:=scope_issues||jsonb_build_array(jsonb_build_object('branch',b,'reason','TERMINAL_CUTOFF_UNKNOWN'));
  END IF;
  SELECT count(*) INTO n FROM (
   SELECT id::text FROM public.inventory WHERE branch_id=b
   UNION ALL SELECT id::text FROM public.inventory_batches WHERE branch_id=b
   UNION ALL SELECT id::text FROM public.raw_material_batches WHERE branch_id=b
   UNION ALL SELECT id::text FROM public.raw_material_inventory WHERE branch_id=b
   UNION ALL SELECT raw_material_id::text FROM public.raw_material_warehouse_inventory WHERE branch_id=b
   UNION ALL SELECT id::text FROM public.raw_fifo_debts WHERE branch_id=b
   UNION ALL SELECT id::text FROM public.inventory_ledger WHERE branch_id=b LIMIT 50001)q;
  source_count:=source_count+n;
  IF source_count>50000 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_WHOLE_STOCK_SOURCE_LIMIT'); END IF;
  -- Raw branch-level aggregates are evidence, never a warehouse assignment.
  WITH lots AS (SELECT raw_material_id,sum(quantity) quantity FROM public.raw_material_batches WHERE branch_id=b GROUP BY raw_material_id),
  aggregate AS (SELECT raw_material_id,sum(quantity) quantity FROM public.raw_material_inventory WHERE branch_id=b GROUP BY raw_material_id)
  SELECT count(*) INTO n FROM aggregate x LEFT JOIN lots y ON y.raw_material_id=x.raw_material_id WHERE x.quantity IS DISTINCT FROM y.quantity AND NOT(x.quantity=0 AND y.quantity IS NULL);
  IF n>0 THEN scope_count:=scope_count+n;scope_issues:=scope_issues||jsonb_build_array(jsonb_build_object('branch',b,'reason','RAW_BRANCH_QUANTITY_DOES_NOT_RECONCILE','count',n)); END IF;
  SELECT count(*) INTO n FROM public.inventory_ledger WHERE branch_id=b AND ((product_id IS NULL)=(raw_material_id IS NULL));
  IF n>0 THEN scope_count:=scope_count+n;scope_issues:=scope_issues||jsonb_build_array(jsonb_build_object('branch',b,'reason','LEDGER_ITEM_COORDINATE_AMBIGUOUS','count',n)); END IF;
  SELECT count(*) INTO n FROM (SELECT unit_id,warehouse_id FROM public.inventory_unit_batches WHERE branch_id=b GROUP BY unit_id,warehouse_id HAVING sum(quantity)<>0)q;
  IF n>0 THEN scope_count:=scope_count+n;scope_issues:=scope_issues||jsonb_build_array(jsonb_build_object('branch',b,'reason','NONZERO_LEGACY_UNIT_STOCK_PRESERVED_UNVERIFIED','count',n)); END IF;
  WITH coordinates AS MATERIALIZED (
   SELECT 'product' kind,product_id item,warehouse_id warehouse FROM public.inventory WHERE branch_id=b
   UNION SELECT 'product',product_id,warehouse_id FROM public.inventory_batches WHERE branch_id=b
   UNION SELECT 'raw',raw_material_id,warehouse_id FROM public.raw_material_batches WHERE branch_id=b
   UNION SELECT 'raw',raw_material_id,warehouse_id FROM public.raw_material_warehouse_inventory WHERE branch_id=b
   UNION SELECT 'raw',raw_material_id,warehouse_id FROM public.raw_fifo_debts WHERE branch_id=b
   UNION SELECT CASE WHEN product_id IS NOT NULL THEN 'product' ELSE 'raw' END,coalesce(product_id,raw_material_id),warehouse_id FROM public.inventory_ledger WHERE branch_id=b AND ((product_id IS NULL)<>(raw_material_id IS NULL))
  ), facts AS MATERIALIZED (
   SELECT q.*,private.fiscal_late_stock_coordinate_fact(o,c,b,q.kind,q.item,q.warehouse,cutoff) fact FROM coordinates q
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('branch_id',b,'kind',f.kind,'item_id',f.item,'warehouse_id',f.warehouse,'coordinate_key',md5(jsonb_build_array(b,f.kind,f.item,f.warehouse)::text))||f.fact ORDER BY f.kind,f.item,f.warehouse),'[]'::jsonb)
   INTO branchrows FROM facts f;
  coord_count:=coord_count+jsonb_array_length(branchrows);
  IF coord_count>20000 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_WHOLE_STOCK_COORDINATE_LIMIT'); END IF;
  rows:=rows||branchrows;
 END LOOP;
 RETURN jsonb_build_object('success',true,'rows',rows,'scope_issue_count',scope_count,'scope_issues',scope_issues,'projection_digest',md5(jsonb_build_object('observation',o.manifest_digest,'core',c.projection_digest,'rows',rows,'scope_issues',scope_issues)::text));
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_stock_whole_scope_materialize(private.fiscal_late_existing_event_observation,private.fiscal_late_existing_core_projection,private.fiscal_late_observed_archive) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.fiscal_prepare_late_stock_carry_projection(p_branch uuid,p_observation uuid,p_core uuid,p_request uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE o private.fiscal_late_existing_event_observation%ROWTYPE;c private.fiscal_late_existing_core_projection%ROWTYPE;a private.fiscal_late_observed_archive%ROWTYPE;r private.fiscal_late_stock_carry_projection%ROWTYPE;m jsonb;n int;q int;v int;
BEGIN
 SELECT * INTO o FROM private.fiscal_late_existing_event_observation WHERE id=p_observation AND owner_id=auth.uid();
 IF NOT FOUND OR p_request IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_STOCK_ACCESS_REQUIRED'); END IF;
 a:=private.fiscal_late_archive_for_owner(p_branch,o.archive_id,o.archive_digest);
 IF a.id IS NULL OR NOT private.fiscal_late_coordinate_permissions() THEN RETURN jsonb_build_object('success',false,'error','FISCAL_STOCK_ACCESS_REQUIRED'); END IF;
 SELECT * INTO c FROM private.fiscal_late_existing_core_projection WHERE id=p_core AND observation_id=o.id AND owner_id=auth.uid();
 IF NOT FOUND OR c.observation_digest IS DISTINCT FROM o.manifest_digest THEN RETURN jsonb_build_object('success',false,'error','FISCAL_STOCK_SOURCE_REQUIRED'); END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(o.id::text||':stock:'||p_request::text,0));
 m:=private.fiscal_late_stock_whole_scope_materialize(o,c,a);
 IF m->>'success' IS DISTINCT FROM 'true' THEN RETURN m; END IF;
 SELECT * INTO r FROM private.fiscal_late_stock_carry_projection WHERE observation_id=o.id AND request_id=p_request;
 IF FOUND THEN
  IF r.owner_id IS DISTINCT FROM auth.uid() OR r.core_projection_id IS DISTINCT FROM c.id OR r.projection_digest IS DISTINCT FROM m->>'projection_digest' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_STOCK_SOURCE_CHANGED'); END IF;
 ELSE
  SELECT count(*)::int,count(*) FILTER(WHERE x->>'quantity_status'='recorded_quantity_reconciled')::int,count(*) FILTER(WHERE x->>'value_status'='recorded_approved_price_candidate')::int
  INTO n,q,v FROM jsonb_array_elements(m->'rows')x;
  INSERT INTO private.fiscal_late_stock_carry_projection(observation_id,core_projection_id,owner_id,organization_id,request_id,observation_digest,core_digest,projection_digest,coordinate_count,quantity_known_count,value_known_count,scope_issue_count,scope_issues)
  VALUES(o.id,c.id,auth.uid(),o.organization_id,p_request,o.manifest_digest,c.projection_digest,m->>'projection_digest',n,q,v,(m->>'scope_issue_count')::int,m->'scope_issues') RETURNING * INTO r;
  INSERT INTO private.fiscal_late_stock_carry_pin(projection_id,branch_id,coordinate_key,kind,item_id,warehouse_id,quantity_status,value_status,payload,pin_digest)
  SELECT r.id,(x->>'branch_id')::uuid,x->>'coordinate_key',x->>'kind',(x->>'item_id')::uuid,(x->>'warehouse_id')::uuid,x->>'quantity_status',x->>'value_status',x,md5(x::text) FROM jsonb_array_elements(m->'rows')x;
 END IF;
 RETURN jsonb_build_object('success',true,'projection_reference',r.id,'projection_digest',r.projection_digest,'coordinate_count',r.coordinate_count,'quantity_known_count',r.quantity_known_count,'value_known_count',r.value_known_count,'scope_issue_count',r.scope_issue_count,
  'recorded_stock_candidate_only',true,'historical_physical_balance_certified',false,'source_financial_complete',false,'receipt_created',false,'ready',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_prepare_late_stock_carry_projection(uuid,uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.fiscal_late_stock_carry_coordinate_report(p_branch uuid,p_projection uuid,p_kind text,p_item uuid,p_warehouse uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_late_stock_carry_projection%ROWTYPE;o private.fiscal_late_existing_event_observation%ROWTYPE;a private.fiscal_late_observed_archive%ROWTYPE;k private.fiscal_late_stock_carry_pin%ROWTYPE;
BEGIN
 SELECT * INTO r FROM private.fiscal_late_stock_carry_projection WHERE id=p_projection AND owner_id=auth.uid();
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_STOCK_ACCESS_REQUIRED'); END IF;
 SELECT * INTO o FROM private.fiscal_late_existing_event_observation WHERE id=r.observation_id;
 a:=private.fiscal_late_archive_for_owner(p_branch,o.archive_id,o.archive_digest);
 IF a.id IS NULL OR NOT private.fiscal_late_coordinate_permissions() THEN RETURN jsonb_build_object('success',false,'error','FISCAL_STOCK_ACCESS_REQUIRED'); END IF;
 SELECT * INTO k FROM private.fiscal_late_stock_carry_pin WHERE projection_id=r.id AND branch_id=p_branch AND kind=p_kind AND item_id=p_item AND warehouse_id=p_warehouse;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_STOCK_COORDINATE_UNKNOWN'); END IF;
 RETURN (k.payload-'source_manifest')||jsonb_build_object('success',true,'recorded_stock_candidate_only',true,'historical_physical_balance_certified',false,'complete',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_stock_carry_coordinate_report(uuid,uuid,text,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

ALTER TABLE private.fiscal_prospective_receipt ADD COLUMN late_stock_carry_projection_id uuid REFERENCES private.fiscal_late_stock_carry_projection(id);
CREATE OR REPLACE FUNCTION private.fiscal_late_owner_plan_final_gate(p_branch uuid,p_plan uuid,p_digest text)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE p private.fiscal_owner_reporting_opening_plan%ROWTYPE;d private.fiscal_owner_atomic_dry_run%ROWTYPE;h private.fiscal_owner_holdings_evidence_scope%ROWTYPE;rechecked jsonb;revisions jsonb;adoption_observation uuid;core_projection uuid;cash_reconciliation uuid;party_projection uuid;stock_projection uuid;
BEGIN
 SELECT * INTO p FROM private.fiscal_owner_reporting_opening_plan WHERE id=p_plan AND owner_id=auth.uid() AND line_manifest_digest=p_digest;
 IF NOT FOUND OR NOT private.fiscal_stage_owner(p.organization_id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_OWNER_PLAN_UNKNOWN'); END IF;
 SELECT * INTO d FROM private.fiscal_owner_atomic_dry_run WHERE id=p.dry_run_id AND owner_id=auth.uid() AND organization_id=p.organization_id AND manifest_digest=p.dry_run_digest;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_OWNER_PLAN_UNKNOWN'); END IF;
 h:=private.fiscal_owner_holdings_scope_for_owner(p_branch,d.scope_id,d.scope_digest);
 IF h.id IS NULL OR h.source_class<>'late_coordinate_review' OR h.branch_scope IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_OWNER_PLAN_UNKNOWN'); END IF;
 rechecked:=public.prepare_fiscal_owner_reporting_openings(p_branch,d.id,d.manifest_digest,p.request_id);
 IF rechecked->>'success' IS DISTINCT FROM 'true' OR rechecked->>'replay' IS DISTINCT FROM 'true' OR rechecked->>'plan_reference' IS DISTINCT FROM p.id::text
  OR rechecked->>'line_manifest_digest' IS DISTINCT FROM p.line_manifest_digest
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_OWNER_PLAN_STALE'); END IF;
 revisions:=private.fiscal_scope_revisions(p.organization_id,h.branch_scope);
 SELECT o.id INTO adoption_observation FROM private.fiscal_late_coordinate_review r JOIN private.fiscal_late_existing_event_observation o ON o.archive_id=r.archive_id
 WHERE r.id=p.source_review_id AND r.owner_id=auth.uid() AND o.owner_id=auth.uid() AND o.organization_id=p.organization_id
 AND o.source_financial_complete AND o.unresolved_count=0 ORDER BY o.observed_at DESC,o.id DESC LIMIT 1;
 -- Distinct true prerequisites: a late observation is not historical
 -- certification, but preserved archive sources and proven future date fences
 -- are still required. No synthetic document count confers readiness.
 SELECT c.id INTO core_projection FROM private.fiscal_late_existing_core_projection c WHERE c.observation_id=adoption_observation AND c.owner_id=auth.uid() AND c.organization_id=p.organization_id
  AND c.unresolved_count=0 AND c.quantity_only_count=0 AND c.verified_journal_count+c.verified_inventory_count=c.source_count
 ORDER BY c.created_at DESC,c.id DESC LIMIT 1;
 SELECT c.id INTO cash_reconciliation FROM private.fiscal_late_cash_reconciliation c WHERE c.observation_id=adoption_observation AND c.owner_id=auth.uid() AND c.organization_id=p.organization_id
  AND c.unresolved_count=0 AND c.verified_count=c.source_count ORDER BY c.created_at DESC,c.id DESC LIMIT 1;
 SELECT q.id INTO party_projection FROM private.fiscal_late_party_obligation_projection q WHERE q.observation_id=adoption_observation AND q.core_projection_id=core_projection AND q.owner_id=auth.uid() AND q.organization_id=p.organization_id AND q.scope_blockers=0 AND q.unresolved_count=0 AND q.reconciled_count+q.no_recorded_obligation_count=q.party_count ORDER BY q.observed_at DESC,q.id DESC LIMIT 1;
 SELECT q.id INTO stock_projection FROM private.fiscal_late_stock_carry_projection q WHERE q.observation_id=adoption_observation AND q.core_projection_id=core_projection AND q.owner_id=auth.uid() AND q.organization_id=p.organization_id AND q.scope_issue_count=0 AND q.quantity_known_count=q.coordinate_count AND q.value_known_count=q.coordinate_count ORDER BY q.observed_at DESC,q.id DESC LIMIT 1;
 IF stock_projection IS NULL OR party_projection IS NULL OR cash_reconciliation IS NULL OR core_projection IS NULL OR adoption_observation IS NULL OR private.fiscal_late_existing_event_admission_ready(p.organization_id,p.source_review_id) IS NOT TRUE OR revisions IS NULL OR revisions IS DISTINCT FROM p.revisions
 OR d.summary->>'registry_revision_scope_complete' IS DISTINCT FROM 'true'
 OR d.summary->>'whole_holdings_assessed' IS DISTINCT FROM 'true'
 OR d.summary->>'archive_complete' IS DISTINCT FROM 'true'
 OR d.summary->>'writer_fence_complete' IS DISTINCT FROM 'true'
 OR p.unresolved_count<>0
 OR private.fiscal_stage_ready(p.organization_id) IS NOT TRUE
 OR private.fiscal_prospective_ready(p.organization_id) IS NOT TRUE
 OR private.fiscal_late_receipt_ready(p.organization_id) IS NOT TRUE
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_COMPREHENSIVE_EVIDENCE_REQUIRED','ready',false,'receipt_created',false,'opening_applied',false,'known_obligations_preserved',true); END IF;
 RETURN jsonb_build_object('success',true,'ready',true,'plan_reference',p.id,'scope_reference',h.id,'revisions',revisions,'event_observation_reference',adoption_observation,'core_projection_reference',core_projection,'cash_reconciliation_reference',cash_reconciliation,'party_projection_reference',party_projection,'stock_projection_reference',stock_projection);
END; $$;
CREATE OR REPLACE FUNCTION private.fiscal_confirm_late_owner_reporting_plan(p_branch uuid,p_plan uuid,p_digest text,p_request uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE gate jsonb;p private.fiscal_owner_reporting_opening_plan%ROWTYPE;h private.fiscal_owner_holdings_evidence_scope%ROWTYPE;
 d private.fiscal_owner_atomic_dry_run%ROWTYPE;late private.fiscal_late_coordinate_review%ROWTYPE;
 a private.fiscal_late_observed_archive%ROWTYPE;proposal private.fiscal_late_coordinate_proposal%ROWTYPE;
 prior private.fiscal_prospective_receipt%ROWTYPE;existing private.fiscal_prospective_receipt%ROWTYPE;c private.fiscal_late_observed_close%ROWTYPE;
 b uuid;boundaries jsonb:='{}';receipt_id uuid;changed integer;
BEGIN
 IF p_request IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_REQUEST_REQUIRED'); END IF;
 -- Exact committed replay is allowed after later source activity only with
 -- current real owner and historical receipt scope still authorized.
 SELECT * INTO p FROM private.fiscal_owner_reporting_opening_plan WHERE id=p_plan AND owner_id=auth.uid() AND line_manifest_digest=p_digest;
 IF NOT FOUND OR NOT private.fiscal_stage_owner(p.organization_id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_OWNER_PLAN_UNKNOWN'); END IF;
 SELECT * INTO existing FROM private.fiscal_prospective_receipt WHERE organization_id=p.organization_id AND request_id=p_request;
 IF FOUND THEN
  IF existing.owner_reporting_opening_plan_id IS DISTINCT FROM p.id OR existing.owner_id IS DISTINCT FROM auth.uid()
   OR NOT public.can_review_fiscal_period(p_branch) OR NOT private.fiscal_receipt_history_scope_valid(p_branch,existing.id)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_REQUEST_CONFLICT'); END IF;
  RETURN jsonb_build_object('success',true,'receipt_id',existing.id,'replay',true,'historically_certified',false);
 END IF;
 gate:=private.fiscal_late_owner_plan_final_gate(p_branch,p_plan,p_digest);
 IF gate->>'success' IS DISTINCT FROM 'true' OR gate->>'ready' IS DISTINCT FROM 'true' THEN RETURN gate; END IF;
 SELECT * INTO STRICT p FROM private.fiscal_owner_reporting_opening_plan WHERE id=p_plan AND owner_id=auth.uid() AND line_manifest_digest=p_digest;
 SELECT * INTO STRICT d FROM private.fiscal_owner_atomic_dry_run WHERE id=p.dry_run_id AND owner_id=auth.uid() AND organization_id=p.organization_id;
 h:=private.fiscal_owner_holdings_scope_for_owner(p_branch,d.scope_id,d.scope_digest);
 IF h.id IS NULL OR NOT private.fiscal_stage_owner(p.organization_id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_OWNER_PLAN_UNKNOWN'); END IF;
 SELECT * INTO STRICT late FROM private.fiscal_late_coordinate_review WHERE id=p.source_review_id AND owner_id=auth.uid() AND manifest_digest=h.source_digest;
 SELECT * INTO STRICT a FROM private.fiscal_late_observed_archive WHERE id=late.archive_id AND organization_id=p.organization_id AND owner_id=auth.uid() AND source_digest=late.archive_digest AND branch_scope=h.branch_scope;
 SELECT * INTO STRICT proposal FROM private.fiscal_late_coordinate_proposal WHERE id=p.proposal_id AND review_id=late.id AND owner_id=auth.uid() AND proposal_digest=p.proposal_digest;
 SELECT * INTO prior FROM private.fiscal_period_current_receipt(p.organization_id);
 IF prior.id IS NOT NULL AND (private.fiscal_multi_period_model_ready(p.organization_id) IS NOT TRUE OR prior.period_start IS NULL OR prior.through_date+1<>p.period_start)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_PREDECESSOR_REQUIRED'); END IF;
 -- Late receipt is deliberately not a reconstructed pre-cutoff capture.
 -- Preserve exact terminal archived statuses and original immutable identities.
 FOREACH b IN ARRAY h.branch_scope LOOP
  SELECT * INTO c FROM private.fiscal_late_observed_close WHERE archive_id=a.id AND branch_id=b AND business_date=a.through_date;
  IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_TERMINAL_SOURCE_UNKNOWN'); END IF;
  boundaries:=boundaries||jsonb_build_object(b::text,jsonb_build_object('confirmed_new_start',a.through_date+1,'late_archive_id',a.id,'late_archive_digest',a.source_digest,
   'terminal_status',c.source_status,'terminal_source_id',c.source_id,'terminal_source_digest',c.source_digest));
 END LOOP;
 -- Same locked transaction as final gate. No cash, debt, inventory or GL
 -- movements are written here; new reporting openings are the separate plan.
 INSERT INTO private.fiscal_prospective_receipt(organization_id,capture_id,request_id,owner_id,through_date,final_revisions,final_boundaries,choices,reporting_openings,
  receipt_class,period_start,receipt_scope,previous_receipt_id,late_archive_id,late_coordinate_review_id,late_coordinate_proposal_id,late_archive_digest,late_manifest_digest,owner_reporting_opening_plan_id,late_existing_event_observation_id,late_existing_core_projection_id,late_cash_reconciliation_id,late_party_obligation_projection_id,late_stock_carry_projection_id)
 VALUES(p.organization_id,NULL,p_request,auth.uid(),p.through_date,p.revisions,boundaries,proposal.choices,'{}'::jsonb,
  'late_observed_incomplete',p.period_start,h.branch_scope,prior.id,a.id,late.id,proposal.id,a.source_digest,late.manifest_digest,p.id,(gate->>'event_observation_reference')::uuid,(gate->>'core_projection_reference')::uuid,(gate->>'cash_reconciliation_reference')::uuid,(gate->>'party_projection_reference')::uuid,(gate->>'stock_projection_reference')::uuid) RETURNING id INTO receipt_id;
 UPDATE private.fiscal_period_registry r SET evidence_revision=evidence_revision+1 WHERE r.organization_id=p.organization_id AND r.branch_id=ANY(h.branch_scope)
 AND r.evidence_revision=(p.revisions->>r.branch_id::text)::bigint;
 GET DIAGNOSTICS changed=ROW_COUNT;
 IF changed<>cardinality(h.branch_scope) THEN RAISE EXCEPTION 'FISCAL_FINAL_REVISION_CHANGED'; END IF;
 RETURN jsonb_build_object('success',true,'receipt_id',receipt_id,'replay',false,'historically_certified',false,'operational_balance_changed',false);
EXCEPTION WHEN OTHERS THEN RAISE LOG 'late owner reporting confirmation SQLSTATE %',SQLSTATE;RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_OWNER_CONFIRM_FAILED');
END; $$;

CREATE FUNCTION private.fiscal_late_stock_receipt_binding_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF NEW.owner_reporting_opening_plan_id IS NULL AND NEW.late_stock_carry_projection_id IS NULL THEN RETURN NEW; END IF;
 IF NEW.owner_reporting_opening_plan_id IS NULL OR NEW.late_stock_carry_projection_id IS NULL OR NOT EXISTS(
 SELECT 1 FROM private.fiscal_late_stock_carry_projection p WHERE p.id=NEW.late_stock_carry_projection_id AND p.organization_id=NEW.organization_id AND p.owner_id=NEW.owner_id
 AND p.observation_id=NEW.late_existing_event_observation_id AND p.core_projection_id=NEW.late_existing_core_projection_id AND p.scope_issue_count=0 AND p.quantity_known_count=p.coordinate_count AND p.value_known_count=p.coordinate_count)
 THEN RAISE EXCEPTION 'FISCAL_LATE_STOCK_RECEIPT_BINDING_REQUIRED'; END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_stock_receipt_binding_guard() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_late_stock_receipt_binding_guard BEFORE INSERT ON private.fiscal_prospective_receipt FOR EACH ROW EXECUTE FUNCTION private.fiscal_late_stock_receipt_binding_guard();

CREATE FUNCTION private.fiscal_late_stock_carry_receipt_report(p_branch uuid,p_receipt uuid,p_kind text,p_item uuid,p_warehouse uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE;
BEGIN
 SELECT * INTO r FROM private.fiscal_prospective_receipt WHERE id=p_receipt AND late_stock_carry_projection_id IS NOT NULL;
 IF NOT FOUND OR NOT private.fiscal_receipt_history_scope_valid(p_branch,r.id) OR NOT private.fiscal_stage_owner(r.organization_id)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_STOCK_RECEIPT_REQUIRED'); END IF;
 RETURN private.fiscal_late_stock_carry_coordinate_report(p_branch,r.late_stock_carry_projection_id,p_kind,p_item,p_warehouse);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_stock_carry_receipt_report(uuid,uuid,text,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.fiscal_late_party_carry_receipt_report(p_branch uuid,p_receipt uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE;
BEGIN
 SELECT * INTO r FROM private.fiscal_prospective_receipt WHERE id=p_receipt AND late_party_obligation_projection_id IS NOT NULL;
 IF NOT FOUND OR NOT private.fiscal_receipt_history_scope_valid(p_branch,r.id) OR NOT private.fiscal_stage_owner(r.organization_id)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PARTY_RECEIPT_REQUIRED'); END IF;
 RETURN private.fiscal_late_party_obligation_report(p_branch,r.late_party_obligation_projection_id);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_party_carry_receipt_report(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
