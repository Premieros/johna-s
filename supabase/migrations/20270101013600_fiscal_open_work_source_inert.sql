BEGIN;
-- Inert current open work source observation. No execution, expiry/approval,
-- stock/financial effects, packet or public grant.
CREATE FUNCTION private.fiscal_inspect_open_work(p_org uuid,p_end date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE base jsonb; scope jsonb; n bigint; payload jsonb; production_visible boolean;
BEGIN
 base:=private.fiscal_inspect_saved_close_evidence(p_org,p_end);
 IF base->>'success' IS DISTINCT FROM 'true' THEN RETURN base; END IF;
 IF NOT COALESCE(public.can_permission('pos.view') AND public.can_permission('pos.kds_view')
   AND public.can_permission('shifts.view') AND public.can_permission('inventory.view')
   AND public.can_permission('warehouses.view') AND public.can_permission('waste.view')
   AND public.can_permission('approvals.review') AND public.can_permission('purchases.view')
   AND public.can_permission('purchases.requests') AND public.can_permission('purchases.rfq')
   AND public.can_permission('purchases.receiving'),false) THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_OPEN_WORK_AUTH_REQUIRED');
 END IF;
 scope:=base->'branches';
 production_visible:=COALESCE(public.can_permission('production.manage'),false);
 IF EXISTS(SELECT 1 FROM jsonb_each(scope) x WHERE x.value->>'candidate_start' IS NULL
     OR NOT pg_input_is_valid(x.value->>'candidate_start','date')
     OR (x.value->>'candidate_start')::date>p_end OR p_end-(x.value->>'candidate_start')::date>365) THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_BOUNDARY_UNVERIFIED');
 END IF;
 WITH observed AS (
   SELECT 'shift' kind,s.id,s.branch_id,s.opened_at recorded_at,s.status::text status,md5(to_jsonb(s)::text) digest,
    'OPEN_SHIFT_CURRENT' blocker,NULL::uuid dest_branch,NULL::uuid source_warehouse,NULL::uuid dest_warehouse,NULL::text kitchen_status
   FROM public.shifts s WHERE scope ? s.branch_id::text AND s.status IS DISTINCT FROM 'closed'
   UNION ALL
   SELECT 'order',o.id,o.branch_id,o.created_at,o.status::text,md5(to_jsonb(o)::text),
     'OPEN_ORDER_CURRENT',NULL,NULL,NULL,o.kitchen_status::text
   FROM public.orders o WHERE scope ? o.branch_id::text AND o.status IN('open','held')
   UNION ALL
   SELECT 'stock_count',c.id,c.branch_id,c.created_at,c.status,md5(to_jsonb(c)::text),
     CASE WHEN w.id IS NULL THEN 'COUNT_WAREHOUSE_UNVERIFIED' ELSE 'OPEN_COUNT_CURRENT' END,NULL,w.id,NULL,NULL
   FROM public.stock_counts c LEFT JOIN public.warehouses w ON w.id=c.warehouse_id AND w.branch_id=c.branch_id
   WHERE scope ? c.branch_id::text AND c.status NOT IN('applied','rejected')
   UNION ALL
   SELECT 'waste',w.id,w.branch_id,w.created_at,w.status,md5(to_jsonb(w)::text),'OPEN_WASTE_CURRENT',NULL,NULL,NULL,NULL
   FROM public.waste_entries w WHERE scope ? w.branch_id::text AND w.status='pending'
   UNION ALL
   SELECT 'approval',a.id,a.branch_id,a.created_at,a.status,md5(to_jsonb(a)::text),'UNCONSUMED_APPROVAL_CURRENT',NULL,NULL,NULL,NULL
   FROM public.approval_requests a WHERE scope ? a.branch_id::text AND a.status IN('pending','approved')
   UNION ALL
   SELECT 'purchase',p.id,p.branch_id,p.created_at,p.status::text,md5(to_jsonb(p)::text),
     CASE WHEN w.id IS NULL THEN 'PURCHASE_WAREHOUSE_UNVERIFIED' ELSE 'OPEN_PURCHASE_CURRENT' END,NULL,w.id,NULL,NULL
   FROM public.purchases p LEFT JOIN public.warehouses w ON w.id=p.warehouse_id AND w.branch_id=p.branch_id
   WHERE scope ? p.branch_id::text AND p.status NOT IN('completed','returned','cancelled')
   UNION ALL
   SELECT 'purchase_request',p.id,p.branch_id,p.created_at,p.status,md5(to_jsonb(p)::text),'OPEN_PURCHASE_REQUEST_CURRENT',NULL,NULL,NULL,NULL
   FROM public.purchase_requests p WHERE scope ? p.branch_id::text AND p.status NOT IN('ordered','rejected','cancelled')
   UNION ALL
   SELECT 'rfq',p.id,p.branch_id,p.created_at,p.status,md5(to_jsonb(p)::text),'OPEN_RFQ_CURRENT',NULL,NULL,NULL,NULL
   FROM public.rfqs p WHERE scope ? p.branch_id::text AND p.status NOT IN('awarded','cancelled')
   UNION ALL
   SELECT 'retired_production',p.id,p.branch_id,p.created_at,p.status,md5(to_jsonb(p)::text),
    'RETIRED_PRODUCTION_OBLIGATION_REVIEW',NULL,NULL,NULL,NULL
   FROM public.production_orders p WHERE production_visible AND scope ? p.branch_id::text AND p.status IN('planned','in_progress')
   UNION ALL
   SELECT 'warehouse_transfer',t.id,t.branch_id,t.created_at,t.status,md5(to_jsonb(t)::text),
    CASE WHEN scope ? t.branch_id::text AND scope ? t.to_branch_id::text AND fw.id IS NOT NULL AND tw.id IS NOT NULL THEN 'OPEN_TRANSFER_CURRENT'
      ELSE 'TRANSFER_SCOPE_UNVERIFIED' END,
    CASE WHEN scope ? t.branch_id::text AND scope ? t.to_branch_id::text THEN t.to_branch_id END,
    fw.id,tw.id,NULL
   FROM public.warehouse_transfers t
   LEFT JOIN public.warehouses fw ON fw.id=t.from_warehouse_id AND fw.branch_id=t.branch_id AND scope ? fw.branch_id::text
   LEFT JOIN public.warehouses tw ON tw.id=t.to_warehouse_id AND tw.branch_id=t.to_branch_id AND scope ? tw.branch_id::text
   WHERE (scope ? t.branch_id::text OR scope ? t.to_branch_id::text) AND t.status NOT IN('approved','rejected')
 ), bounded AS (SELECT * FROM observed LIMIT 10001),
 sources AS (
   SELECT o.*,
     CASE WHEN scope ? o.branch_id::text THEN (SELECT CASE WHEN count(*)=1 THEN min(w->>'business_date') END
     FROM jsonb_array_elements(scope->o.branch_id::text->'sources') w WHERE w->>'blocker' IS NULL
        AND o.recorded_at>=(w->>'window_start')::timestamptz AND o.recorded_at<(w->>'window_end')::timestamptz) END observed_created_work_date,
     CASE WHEN o.kind='order' THEN (SELECT count(*) FROM (SELECT 1 FROM public.order_items oi WHERE oi.order_id=o.id LIMIT 1001) q)
       WHEN o.kind='warehouse_transfer' AND o.blocker='OPEN_TRANSFER_CURRENT' THEN
        (SELECT count(*) FROM (SELECT 1 FROM public.warehouse_transfer_items i WHERE i.transfer_id=o.id LIMIT 1001) q) ELSE 0 END child_count
   FROM bounded o
 ), output AS (
   SELECT s.*,
     CASE WHEN child_count>1000 THEN NULL
     WHEN s.kind='order' THEN (SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'id',oi.id,'digest',md5(to_jsonb(oi)::text),'recorded_quantity',oi.quantity,
      'product_id',p.id,
      'sent_sources',(SELECT COALESCE(jsonb_agg(jsonb_build_object('id',ks.id,'order_item_id',ks.order_item_id,'digest',md5(to_jsonb(ks)::text),
       'recorded_sent_quantity',ks.sent_quantity,'recorded_sent_at',ks.sent_at) ORDER BY ks.sent_at),'[]'::jsonb)
       FROM public.order_kitchen_sends ks WHERE ks.order_item_id=oi.id AND ks.order_id=s.id AND ks.branch_id=s.branch_id),
      'blocker',CASE WHEN p.id IS NULL THEN 'ORDER_ITEM_IDENTITY_UNVERIFIED'
        WHEN EXISTS(SELECT 1 FROM public.order_kitchen_sends ks WHERE ks.order_item_id=oi.id AND (ks.order_id IS DISTINCT FROM s.id OR ks.branch_id IS DISTINCT FROM s.branch_id)) THEN 'ORDER_SEND_SCOPE_UNVERIFIED'
        WHEN NOT EXISTS(SELECT 1 FROM public.order_kitchen_sends ks WHERE ks.order_item_id=oi.id AND ks.order_id=s.id AND ks.branch_id=s.branch_id)
        THEN 'ORDER_SEND_EVIDENCE_UNRECORDED' ELSE 'ORDER_SEND_CURRENT_OBSERVATION' END)
      ORDER BY oi.id),'[]'::jsonb) FROM public.order_items oi LEFT JOIN public.products p ON p.id=oi.product_id AND p.branch_id=s.branch_id
      WHERE oi.order_id=s.id)
     WHEN s.kind='warehouse_transfer' AND s.blocker='OPEN_TRANSFER_CURRENT' THEN
      (SELECT COALESCE(jsonb_agg(jsonb_build_object('id',i.id,'digest',md5(to_jsonb(i)::text),'recorded_quantity',i.quantity,
       'source_product_id',p.id,'destination_product_id',dp.id,'source_raw_id',r.id,'destination_raw_id',dr.id,
       'blocker',CASE WHEN (p.id IS NOT NULL AND dp.id IS NOT NULL AND i.raw_material_id IS NULL AND i.destination_raw_material_id IS NULL)
         OR (r.id IS NOT NULL AND dr.id IS NOT NULL AND i.product_id IS NULL AND i.destination_product_id IS NULL)
         THEN 'TRANSFER_LINE_CURRENT_OBSERVATION' ELSE 'TRANSFER_LINE_SCOPE_UNVERIFIED' END) ORDER BY i.id),'[]'::jsonb)
      FROM public.warehouse_transfer_items i
      LEFT JOIN public.products p ON p.id=i.product_id AND p.branch_id=s.branch_id
      LEFT JOIN public.products dp ON dp.id=i.destination_product_id AND dp.branch_id=s.dest_branch
      LEFT JOIN public.raw_materials r ON r.id=i.raw_material_id AND r.branch_id=s.branch_id
      LEFT JOIN public.raw_materials dr ON dr.id=i.destination_raw_material_id AND dr.branch_id=s.dest_branch WHERE i.transfer_id=s.id)
     END child_sources
   FROM sources s
 )
 SELECT count(*),CASE WHEN count(*)<=10000 THEN COALESCE(jsonb_agg(CASE WHEN blocker='TRANSFER_SCOPE_UNVERIFIED'
   THEN jsonb_build_object('kind',kind,'id',id,'blocker',blocker)
   ELSE jsonb_build_object('kind',kind,'id',id,'branch_id',branch_id,'current_status',status,'digest',digest,
    'recorded_created_at',recorded_at,'observed_created_work_date',observed_created_work_date,
    'destination_branch_id',dest_branch,'source_warehouse_id',source_warehouse,'destination_warehouse_id',dest_warehouse,
    'current_kitchen_status',kitchen_status,'child_sources',child_sources,
    'blocker',CASE WHEN child_count>1000 THEN 'OPEN_WORK_CHILD_LIMIT_REQUIRES_REVIEW' ELSE blocker END,
    'historical_status_verified',false,'verified_remaining_obligation',NULL) END ORDER BY kind,id),'[]'::jsonb) END
 INTO n,payload FROM output;
 IF n>10000 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPEN_WORK_SOURCE_LIMIT_REQUIRES_REVIEW'); END IF;
 RETURN jsonb_build_object('success',true,'ready',false,'observed_only',true,'period_end',p_end,'current_sources',payload,
   'production_observation_authorized',production_visible,'verified_open_work_count',NULL,
   'blockers',jsonb_build_array('FISCAL_OPEN_WORK_HISTORICAL_CUTOFF_UNVERIFIED','FISCAL_PENDING_OBLIGATIONS_UNVERIFIED',
      'FISCAL_OFFLINE_DEVICE_QUEUE_UNVERIFIED','FISCAL_OTHER_PENDING_WRITERS_UNVERIFIED','FISCAL_COMMITTED_FENCE_NOT_READY'));
END;
$$;
REVOKE ALL ON FUNCTION private.fiscal_inspect_open_work(uuid,date) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
