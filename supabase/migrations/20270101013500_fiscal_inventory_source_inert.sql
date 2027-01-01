BEGIN;
-- Inert observed inventory source slice. No valuation conversion, writes,
-- certified quantity/balance, packet, grants or readiness change.
CREATE FUNCTION private.fiscal_inspect_inventory_evidence(p_org uuid,p_end date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE base jsonb; scope jsonb; cutoff timestamptz; n bigint; result jsonb;
BEGIN
 base:=private.fiscal_inspect_saved_close_evidence(p_org,p_end);
 IF base->>'success' IS DISTINCT FROM 'true' THEN RETURN base; END IF;
 IF NOT COALESCE(public.can_permission('inventory.view') AND public.can_permission('raw_materials.view')
  AND public.can_permission('inventory.ledger.view') AND public.can_permission('warehouses.view')
  AND public.can_permission('reports.costing'),false) THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_INVENTORY_AUTH_REQUIRED');
 END IF;
 scope:=base->'branches';
 IF EXISTS(SELECT 1 FROM jsonb_each(scope) x WHERE x.value->>'candidate_start' IS NULL
     OR NOT pg_input_is_valid(x.value->>'candidate_start','date')
     OR (x.value->>'candidate_start')::date>p_end OR p_end-(x.value->>'candidate_start')::date>365) THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_BOUNDARY_UNVERIFIED');
 END IF;
 cutoff:=(p_end+2)::timestamp AT TIME ZONE 'Africa/Cairo';
 IF (SELECT count(*) FROM (SELECT 1 FROM private.raw_cost_v2_activated_coordinates a WHERE scope ? a.branch_id::text LIMIT 20001) q)>20000
 OR (SELECT count(*) FROM (SELECT 1 FROM public.raw_fifo_debts d WHERE scope ? d.branch_id::text LIMIT 20001) q)>20000
 OR (SELECT count(*) FROM (SELECT 1 FROM public.raw_fifo_settlements x JOIN public.raw_fifo_debts d ON d.id=x.debt_id WHERE scope ? d.branch_id::text AND x.created_at<cutoff LIMIT 20001) q)>20000 THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_INVENTORY_SOURCE_LIMIT_REQUIRES_REVIEW');
 END IF;
 WITH observed AS (
   -- The three lot families are CURRENT observations, not historical quantity.
   SELECT 'raw_lot' kind,b.id::text source_id,b.branch_id,b.created_at,md5(to_jsonb(b)::text) digest,
    r.id item_id,w.id warehouse_id,b.batch_number,b.quantity,b.unit_cost,NULL::numeric total_cost,
    b.source_type reference_type,b.source_id reference_id,NULL::text entry_type,
    NULL::numeric before_qty,NULL::numeric after_qty,NULL::text approved_basis,NULL::text approved_source,
    NULL::timestamptz approved_at,NULL::text approved_ref,NULL::timestamptz approved_recorded_at,
    CASE WHEN r.id IS NULL OR w.id IS NULL THEN 'INVENTORY_COORDINATE_UNVERIFIED'
      ELSE 'CURRENT_LOT_NOT_HISTORICAL' END blocker
   FROM public.raw_material_batches b LEFT JOIN public.raw_materials r ON r.id=b.raw_material_id AND r.branch_id=b.branch_id
   LEFT JOIN public.warehouses w ON w.id=b.warehouse_id AND w.branch_id=b.branch_id
   WHERE scope ? b.branch_id::text
   UNION ALL
   SELECT 'product_lot',b.id::text,b.branch_id,b.created_at,md5(to_jsonb(b)::text),
    p.id,w.id,b.batch_number,b.quantity,b.unit_cost,NULL,b.source_type,b.source_id,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,
    CASE WHEN p.id IS NULL OR w.id IS NULL THEN 'INVENTORY_COORDINATE_UNVERIFIED' ELSE 'CURRENT_LOT_NOT_HISTORICAL' END
   FROM public.inventory_batches b LEFT JOIN public.products p ON p.id=b.product_id AND p.branch_id=b.branch_id
   LEFT JOIN public.warehouses w ON w.id=b.warehouse_id AND w.branch_id=b.branch_id
   WHERE scope ? b.branch_id::text
   UNION ALL
   SELECT 'unit_lot',b.id::text,b.branch_id,b.created_at,md5(to_jsonb(b)::text),
    u.id,w.id,b.batch_number,b.quantity,b.unit_cost,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,
    CASE WHEN u.id IS NULL OR w.id IS NULL THEN 'INVENTORY_COORDINATE_UNVERIFIED' ELSE 'CURRENT_LOT_NOT_HISTORICAL' END
   FROM public.inventory_unit_batches b LEFT JOIN public.inventory_units u ON u.id=b.unit_id AND u.branch_id=b.branch_id
   LEFT JOIN public.warehouses w ON w.id=b.warehouse_id AND w.branch_id=b.branch_id
   WHERE scope ? b.branch_id::text
   UNION ALL
   SELECT CASE WHEN l.raw_material_id IS NOT NULL THEN 'raw_movement' ELSE 'product_movement' END,l.id::text,l.branch_id,l.created_at,md5(to_jsonb(l)::text),
    COALESCE(r.id,p.id),w.id,l.batch_number,l.quantity,l.unit_cost,l.total_cost,l.reference_type,l.reference_id,l.entry_type,l.before_qty,l.after_qty,
    l.approved_cost_basis,l.approved_price_source,l.approved_price_at,l.approved_price_ref,l.approved_cost_recorded_at,
    CASE WHEN COALESCE(r.id,p.id) IS NULL OR w.id IS NULL THEN 'INVENTORY_COORDINATE_UNVERIFIED'
      WHEN l.reference_id IS NULL THEN 'INVENTORY_ORIGIN_UNVERIFIED' ELSE 'INVENTORY_MOVEMENT_CUTOFF_UNVERIFIED' END
   FROM public.inventory_ledger l LEFT JOIN public.raw_materials r ON r.id=l.raw_material_id AND r.branch_id=l.branch_id
   LEFT JOIN public.products p ON p.id=l.product_id AND p.branch_id=l.branch_id
   LEFT JOIN public.warehouses w ON w.id=l.warehouse_id AND w.branch_id=l.branch_id
   WHERE scope ? l.branch_id::text AND l.created_at<cutoff
   UNION ALL
   SELECT 'unit_movement',l.id::text,l.branch_id,l.created_at,md5(to_jsonb(l)::text),u.id,w.id,
    l.batch_number,l.quantity,l.unit_cost,NULL,l.reference_type,l.reference_id,l.entry_type,NULL,NULL,NULL,NULL,NULL,NULL,NULL,
    CASE WHEN u.id IS NULL OR w.id IS NULL THEN 'INVENTORY_COORDINATE_UNVERIFIED'
      WHEN l.reference_id IS NULL THEN 'INVENTORY_ORIGIN_UNVERIFIED' ELSE 'INVENTORY_MOVEMENT_CUTOFF_UNVERIFIED' END
   FROM public.inventory_unit_entries l LEFT JOIN public.inventory_units u ON u.id=l.unit_id AND u.branch_id=l.branch_id
   LEFT JOIN public.warehouses w ON w.id=l.warehouse_id AND w.branch_id=l.branch_id
   WHERE scope ? l.branch_id::text AND l.created_at<cutoff
 ), bounded AS (SELECT * FROM observed LIMIT 20001),
 payload AS (
   SELECT o.*,
    CASE WHEN o.kind IN('raw_lot','raw_movement') THEN (SELECT u.id FROM public.raw_materials r JOIN public.measurement_units u ON u.id=r.unit_id WHERE r.id=o.item_id AND r.branch_id=o.branch_id) END current_measurement_unit_id,
    CASE WHEN o.item_id IS NOT NULL AND o.warehouse_id IS NOT NULL AND o.reference_id IS NOT NULL THEN
     CASE WHEN o.reference_type IN('sale','refund','sale_refund') AND EXISTS(SELECT 1 FROM public.sales s WHERE s.id=o.reference_id AND s.branch_id=o.branch_id) THEN o.reference_id
       WHEN o.reference_type IN('purchase','purchase_return') AND EXISTS(SELECT 1 FROM public.purchases p WHERE p.id=o.reference_id AND p.branch_id=o.branch_id) THEN o.reference_id
       WHEN o.reference_type='stock_count' AND EXISTS(SELECT 1 FROM public.stock_counts s WHERE s.id=o.reference_id AND s.branch_id=o.branch_id AND s.warehouse_id=o.warehouse_id) THEN o.reference_id END END scoped_reference,
    CASE WHEN o.kind LIKE '%movement' THEN (SELECT CASE WHEN count(*)=1 THEN min(w->>'business_date') END FROM jsonb_array_elements(scope->o.branch_id::text->'sources') w
      WHERE w->>'blocker' IS NULL AND o.created_at >= (w->>'window_start')::timestamptz AND o.created_at < (w->>'window_end')::timestamptz) END observed_work_date,
    CASE WHEN o.kind='raw_movement' AND o.item_id IS NOT NULL AND o.warehouse_id IS NOT NULL
      AND o.unit_cost>=0 AND o.approved_basis='approved_last_known' AND o.approved_source IN('purchase','pricing','stock_count','catalog_zero')
      AND o.approved_at IS NOT NULL AND o.approved_recorded_at IS NOT NULL AND o.approved_at<=o.approved_recorded_at
      AND (o.approved_source='catalog_zero' OR o.approved_ref IS NOT NULL)
      AND (o.approved_source<>'catalog_zero' OR o.unit_cost=0)
      THEN CASE WHEN o.unit_cost=0 THEN 'RECORDED_APPROVED_ZERO' ELSE 'RECORDED_APPROVED_PRICE' END
      WHEN o.unit_cost=0 THEN 'ZERO_PROVENANCE_UNVERIFIED' ELSE 'RECORDED_COST_UNVERIFIED' END cost_evidence
   FROM bounded o
 ), source_json AS (
   SELECT count(*) n,CASE WHEN count(*)<=20000 THEN COALESCE(jsonb_agg(jsonb_build_object(
     'kind',kind,'id',source_id,'branch_id',branch_id,'item_id',item_id,'warehouse_id',warehouse_id,'digest',digest,
     'recorded_at',created_at,'batch_number',CASE WHEN item_id IS NOT NULL AND warehouse_id IS NOT NULL THEN batch_number END,
     'observed_quantity',quantity,'observed_unit_cost',unit_cost,'observed_total_cost',total_cost,
     'entry_type',entry_type,'reference_type',reference_type,'scoped_reference_id',scoped_reference,
     'reference_recorded',reference_id IS NOT NULL,'reference_verified_as_of',false,
     'observed_before_qty',before_qty,'observed_after_qty',after_qty,'observed_work_date',observed_work_date,
     'cost_evidence',cost_evidence,'approved_basis',approved_basis,'approved_source',approved_source,
     'approved_at',approved_at,'approved_ref',approved_ref,'approved_recorded_at',approved_recorded_at,
     'current_measurement_unit_id',current_measurement_unit_id,'historical_unit_verified',false,
     'blocker',blocker,'verified_opening_quantity',NULL,'verified_closing_quantity',NULL,'verified_value',NULL)
     ORDER BY branch_id,kind,source_id),'[]'::jsonb) END sources
   FROM payload
 )
 SELECT sj.n,jsonb_build_object('sources',sj.sources) INTO n,result FROM source_json sj;
 IF n>20000 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_INVENTORY_SOURCE_LIMIT_REQUIRES_REVIEW'); END IF;
 -- Current cutover metadata is observable, never inferred to have applied
 -- historically. Debt settlement quantities are current state only.
 RETURN result||jsonb_build_object('success',true,'ready',false,'observed_only',true,'period_end',p_end,
  'cutover_observations',(SELECT COALESCE(jsonb_agg(jsonb_build_object('branch_id',a.branch_id,
    'warehouse_id',w.id,'raw_material_id',r.id,'activated_at',a.activated_at,'digest',md5(to_jsonb(a)::text),
    'coordinate_verified',CASE WHEN a.warehouse_id IS NULL AND a.raw_material_id IS NULL THEN true ELSE w.id IS NOT NULL AND r.id IS NOT NULL END)
    ORDER BY a.branch_id,a.warehouse_id,a.raw_material_id),'[]'::jsonb)
   FROM private.raw_cost_v2_activated_coordinates a LEFT JOIN public.warehouses w ON w.id=a.warehouse_id AND w.branch_id=a.branch_id
   LEFT JOIN public.raw_materials r ON r.id=a.raw_material_id AND r.branch_id=a.branch_id WHERE scope ? a.branch_id::text),
  'debt_observations',(SELECT COALESCE(jsonb_agg(jsonb_build_object('id',d.id,'branch_id',d.branch_id,'digest',md5(to_jsonb(d)::text),
    'recorded_debt_quantity',d.debt_quantity,'current_settled_quantity',d.settled_quantity,'converted_at',d.approved_converted_at,
    'scoped_source_ledger_id',l.id,'verified_historical_debt',NULL,'blocker','RAW_DEBT_HISTORY_UNVERIFIED')
    ORDER BY d.branch_id,d.id),'[]'::jsonb)
   FROM public.raw_fifo_debts d LEFT JOIN public.inventory_ledger l ON l.id=d.source_ledger_id AND l.branch_id=d.branch_id
      AND l.warehouse_id=d.warehouse_id AND l.raw_material_id=d.raw_material_id
   WHERE scope ? d.branch_id::text),
  'debt_settlement_observations',(SELECT COALESCE(jsonb_agg(jsonb_build_object('id',x.id,'branch_id',d.branch_id,
    'digest',md5(to_jsonb(x)::text),'debt_id',d.id,'scoped_receipt_ledger_id',l.id,'recorded_quantity',x.quantity,
    'recorded_unit_cost',x.unit_cost,'recorded_total_cost',x.total_cost,'recorded_at',x.created_at,
    'current_reconciliation_status',x.reconciliation_status,'verified_historical_settlement',NULL,
    'blocker',CASE WHEN l.id IS NULL THEN 'RAW_DEBT_RECEIPT_LINK_UNVERIFIED' ELSE 'RAW_DEBT_SETTLEMENT_CUTOFF_UNVERIFIED' END)
    ORDER BY d.branch_id,x.id),'[]'::jsonb)
   FROM public.raw_fifo_settlements x JOIN public.raw_fifo_debts d ON d.id=x.debt_id
   LEFT JOIN public.inventory_ledger l ON l.id=x.receipt_ledger_id AND l.branch_id=d.branch_id
     AND l.warehouse_id=d.warehouse_id AND l.raw_material_id=d.raw_material_id
   WHERE scope ? d.branch_id::text AND x.created_at<cutoff),
  'blockers',jsonb_build_array('FISCAL_INVENTORY_OPENING_UNVERIFIED','FISCAL_PHYSICAL_COUNT_UNVERIFIED',
   'FISCAL_MOVEMENT_AND_DEBT_CUTOFF_UNVERIFIED','FISCAL_INVENTORY_COST_RECONCILIATION_UNVERIFIED',
   'FISCAL_COMMITTED_FENCE_NOT_READY'));
END;
$$;
REVOKE ALL ON FUNCTION private.fiscal_inspect_inventory_evidence(uuid,date) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
