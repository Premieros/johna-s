-- Preserve original journal calendar labels; use exact unique current native cash proof only. No seal.
BEGIN;
CREATE FUNCTION private.fiscal_late_existing_core_bound_payload(o private.fiscal_late_existing_event_observation,e private.fiscal_late_existing_event,linked jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE j public.journal_entries%ROWTYPE;l public.inventory_ledger%ROWTYPE;lines jsonb;row_count int;debits numeric;credits numeric;invalid bool;
 win jsonb;ws timestamptz;we timestamptz;digest text;payload jsonb;code text;kind text;
BEGIN
 IF linked IS NOT NULL AND e.source_kind='journal' AND e.recognition_status IN('date_conflict','late_old_effective_date')
  AND linked->>'journal_id'=e.source_id AND linked->>'source_digest'=e.source_digest
  AND linked->>'declared_entry_date'=e.declared_date::text AND linked->>'date_resolution'='linked_native_calendar_date_not_work_date'
 THEN
  e.effective_date:=(linked->>'work_date')::date;e.window_digest:=linked->>'window_digest';e.recognition_status:='recognized_new';
 END IF;
 IF e.observation_id IS DISTINCT FROM o.id OR e.source_kind NOT IN('journal','inventory') OR e.recognition_status<>'recognized_new' OR e.effective_date IS NULL
 THEN RETURN jsonb_build_object('status','unresolved','reason','DATE_UNRESOLVED','payload','{}'::jsonb); END IF;
 SELECT x INTO win FROM jsonb_array_elements(o.window_manifest)b CROSS JOIN LATERAL jsonb_array_elements(b->'windows')x
 WHERE b->>'branch'=e.branch_id::text AND x->>'digest'=e.window_digest AND x->>'date'=e.effective_date::text;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','unresolved','reason','WINDOW_UNKNOWN','payload','{}'::jsonb); END IF;
 ws:=(win->>'start')::timestamptz;we:=(win->>'end')::timestamptz;
 IF e.source_kind='journal' THEN
  SELECT * INTO j FROM public.journal_entries WHERE id=e.source_id::uuid AND branch_id=e.branch_id;
  IF NOT FOUND OR j.entry_date IS DISTINCT FROM e.declared_date OR (linked IS NULL AND j.entry_date IS DISTINCT FROM e.effective_date) OR j.created_at IS DISTINCT FROM e.event_at
  THEN RETURN jsonb_build_object('status','unresolved','reason','JOURNAL_SOURCE_CHANGED','payload','{}'::jsonb); END IF;
  SELECT md5(jsonb_build_array(to_jsonb(j),coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.id),'[]'::jsonb))::text),
   count(*)::int,sum(x.debit),sum(x.credit),
   bool_or(x.debit IS NULL OR x.credit IS NULL OR x.debit<0 OR x.credit<0 OR (x.debit>0 AND x.credit>0)
    OR (x.debit=0 AND x.credit=0) OR x.created_at IS NULL OR x.created_at<ws OR x.created_at>=we
    OR coa.id IS NULL OR coa.branch_id IS DISTINCT FROM e.branch_id
    OR (x.customer_id IS NOT NULL AND (cu.id IS NULL OR cu.branch_id IS DISTINCT FROM e.branch_id))
    OR (x.supplier_id IS NOT NULL AND (su.id IS NULL OR su.branch_id IS DISTINCT FROM e.branch_id))
    OR (x.customer_id IS NOT NULL AND x.supplier_id IS NOT NULL)),
   coalesce(jsonb_agg(jsonb_build_object('line_id',x.id,'account_id',x.account_id,'customer_id',x.customer_id,'supplier_id',x.supplier_id,'debit',x.debit,'credit',x.credit) ORDER BY x.id),'[]'::jsonb)
  INTO digest,row_count,debits,credits,invalid,lines FROM public.journal_entry_lines x
  LEFT JOIN public.chart_of_accounts coa ON coa.id=x.account_id LEFT JOIN public.customers cu ON cu.id=x.customer_id LEFT JOIN public.suppliers su ON su.id=x.supplier_id
  WHERE x.journal_entry_id=j.id;
  IF digest IS DISTINCT FROM e.source_digest THEN RETURN jsonb_build_object('status','unresolved','reason','JOURNAL_SOURCE_CHANGED','payload','{}'::jsonb); END IF;
  IF row_count<2 OR invalid IS DISTINCT FROM false OR debits IS NULL OR debits<=0 OR debits IS DISTINCT FROM credits
  THEN RETURN jsonb_build_object('status','unresolved','reason','JOURNAL_LINES_NOT_BALANCED_OR_SCOPED','payload','{}'::jsonb); END IF;
  RETURN jsonb_build_object('status','verified_journal','payload',jsonb_build_object('journal_id',j.id,'entry_date',j.entry_date,'effective_work_date',e.effective_date,'linked_date_proof',linked,'reference_type',j.reference_type,'reference_id',j.reference_id,'debits',debits,'credits',credits,'lines',lines));
 ELSE
  SELECT * INTO l FROM public.inventory_ledger WHERE id=e.source_id::bigint AND branch_id=e.branch_id;
  IF NOT FOUND OR l.created_at IS DISTINCT FROM e.event_at OR md5(to_jsonb(l)::text) IS DISTINCT FROM e.source_digest
  THEN RETURN jsonb_build_object('status','unresolved','reason','INVENTORY_SOURCE_CHANGED','payload','{}'::jsonb); END IF;
  IF l.warehouse_id IS NULL OR NOT EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=l.warehouse_id AND w.branch_id=e.branch_id)
   OR ((l.product_id IS NULL)=(l.raw_material_id IS NULL))
   OR (l.product_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.products p WHERE p.id=l.product_id AND p.branch_id=e.branch_id))
   OR (l.raw_material_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.raw_materials p WHERE p.id=l.raw_material_id AND p.branch_id=e.branch_id))
   OR l.quantity IS NULL OR l.before_qty IS NULL OR l.after_qty IS NULL OR l.after_qty-l.before_qty IS DISTINCT FROM l.quantity
  THEN RETURN jsonb_build_object('status','unresolved','reason','INVENTORY_SIGNED_QUANTITY_OR_SCOPE_UNVERIFIED','payload','{}'::jsonb); END IF;
  kind:=CASE WHEN l.product_id IS NOT NULL THEN 'product' ELSE 'raw' END;
  payload:=jsonb_build_object('ledger_id',l.id,'kind',kind,'item_id',coalesce(l.product_id,l.raw_material_id),'warehouse_id',l.warehouse_id,'quantity',l.quantity,
   'before_quantity',l.before_qty,'after_quantity',l.after_qty,'entry_type',l.entry_type,'reference_type',l.reference_type,'reference_id',l.reference_id);
  IF l.unit_cost IS NULL OR l.unit_cost<0 OR l.total_cost IS NULL OR l.total_cost IS DISTINCT FROM l.quantity*l.unit_cost THEN
   RETURN jsonb_build_object('status','quantity_only','payload',payload||jsonb_build_object('recorded_movement_value',NULL,'unit_cost',NULL));
  END IF;
  RETURN jsonb_build_object('status','verified_inventory','payload',payload||jsonb_build_object('recorded_movement_value',l.total_cost,'unit_cost',l.unit_cost,
   'approved_cost_basis',l.approved_cost_basis,'recorded_approved_price_source',l.approved_price_source,'recorded_approved_price_at',l.approved_price_at,'approved_price_independently_verified',false));
 END IF;
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_existing_core_bound_payload(private.fiscal_late_existing_event_observation,private.fiscal_late_existing_event,jsonb) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION private.fiscal_late_existing_core_materialize(o private.fiscal_late_existing_event_observation)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 WITH cash AS MATERIALIZED (
 SELECT private.fiscal_late_cash_reconciliation_materialize(o) proof
 WHERE EXISTS(SELECT 1 FROM private.fiscal_late_existing_event e WHERE e.observation_id=o.id AND e.source_kind='journal' AND e.recognition_status IN('date_conflict','late_old_effective_date'))
 ), linked AS MATERIALIZED (
 SELECT j->>'journal_id' id,(jsonb_agg(j)->0) proof FROM cash CROSS JOIN LATERAL jsonb_array_elements(cash.proof->'rows')p
 CROSS JOIN LATERAL jsonb_array_elements(p->'payload'->'journals')j
 WHERE p->>'status'='verified' AND j->>'date_resolution'='linked_native_calendar_date_not_work_date'
 GROUP BY j->>'journal_id' HAVING count(*)=1
 ), source AS MATERIALIZED (
 SELECT e,CASE WHEN l.proof IS NULL THEN private.fiscal_late_existing_core_payload(o,e) ELSE private.fiscal_late_existing_core_bound_payload(o,e,l.proof) END proof FROM private.fiscal_late_existing_event e LEFT JOIN linked l ON e.source_kind='journal' AND e.source_id=l.id
 WHERE e.observation_id=o.id AND e.source_kind IN('journal','inventory')
 ), pins AS MATERIALIZED (
 SELECT jsonb_build_object('branch_id',(e).branch_id,'source_kind',(e).source_kind,'source_id',(e).source_id,'effective_date',CASE WHEN proof->>'status'='verified_journal' AND proof->'payload'->>'effective_work_date' IS NOT NULL THEN (proof->'payload'->>'effective_work_date')::date ELSE (e).effective_date END,
  'source_digest',(e).source_digest,'proof_status',proof->>'status','reason',proof->>'reason','payload',proof->'payload') p
 FROM source
 ), aggregated AS (
 SELECT coalesce(jsonb_agg(p||jsonb_build_object('pin_digest',md5(p::text)) ORDER BY p->>'branch_id',p->>'source_kind',p->>'source_id'),'[]'::jsonb) rows,
  count(*)::int n,count(*) FILTER(WHERE p->>'proof_status'='verified_journal')::int j,count(*) FILTER(WHERE p->>'proof_status'='verified_inventory')::int i,
  count(*) FILTER(WHERE p->>'proof_status'='quantity_only')::int q,count(*) FILTER(WHERE p->>'proof_status'='unresolved')::int u FROM pins
 )
 SELECT jsonb_build_object('rows',rows,'source_count',n,'verified_journal_count',j,'verified_inventory_count',i,'quantity_only_count',q,'unresolved_count',u,
  'projection_digest',md5(jsonb_build_object('observation',o.id,'manifest_digest',o.manifest_digest,'rows',rows)::text)) FROM aggregated
$$;
REVOKE ALL ON FUNCTION private.fiscal_late_existing_core_materialize(private.fiscal_late_existing_event_observation) FROM PUBLIC,anon,authenticated,service_role;

COMMIT;
