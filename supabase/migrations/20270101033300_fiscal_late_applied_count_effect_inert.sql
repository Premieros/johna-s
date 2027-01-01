-- Recorded applied count, exact whole item scope, no historical physical-quantity certification.
BEGIN;
CREATE OR REPLACE FUNCTION private.fiscal_late_existing_source_rows(p_org uuid,p_branch uuid,p_scope uuid[],p_from timestamptz,p_to timestamptz,p_through date)
RETURNS TABLE(source_kind text,source_id text,source_role text,event_at timestamptz,recorded_at timestamptz,declared_date date,origin_at timestamptz,lifecycle boolean,spanning boolean,scope_ok boolean,source_digest text)
LANGUAGE sql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
 SELECT 'journal',j.id::text,'entry',j.created_at,j.created_at,j.entry_date,j.created_at,false,false,true,
  md5(jsonb_build_array(to_jsonb(j),(SELECT coalesce(jsonb_agg(to_jsonb(l) ORDER BY l.id),'[]'::jsonb) FROM public.journal_entry_lines l WHERE l.journal_entry_id=j.id))::text)
 FROM public.journal_entries j WHERE j.branch_id=p_branch AND (j.created_at BETWEEN p_from AND p_to OR (j.entry_date>p_through AND j.created_at<=p_to))
 UNION ALL SELECT 'drawer',o.id::text,'operation',o.created_at,o.created_at,NULL::date,o.created_at,false,false,(sh.opened_at IS NOT NULL AND o.created_at>=sh.opened_at AND (sh.closed_at IS NULL OR o.created_at<=sh.closed_at)),md5(to_jsonb(o)::text)
 FROM public.shift_operations o JOIN public.shifts sh ON sh.id=o.shift_id WHERE sh.branch_id=p_branch AND o.created_at BETWEEN p_from AND p_to
 UNION ALL SELECT 'inventory',l.id::text,'ledger',l.created_at,l.created_at,NULL::date,l.created_at,false,false,
  (l.warehouse_id IS NOT NULL AND EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=l.warehouse_id AND w.branch_id=p_branch)),md5(to_jsonb(l)::text)
 FROM public.inventory_ledger l WHERE l.branch_id=p_branch AND l.created_at BETWEEN p_from AND p_to
 UNION ALL SELECT 'treasury',t.id::text,v.role,t.created_at,t.created_at,NULL::date,t.created_at,v.role='record',false,
  (t.organization_id IS NOT DISTINCT FROM p_org AND t.branch_id=ANY(p_scope)
   AND (t.from_account_id IS NOT NULL OR t.to_account_id IS NOT NULL)
   AND (t.from_account_id IS NULL OR (fa.branch_id=t.from_branch_id AND fa.organization_id=p_org AND t.from_branch_id=ANY(p_scope)))
   AND (t.to_account_id IS NULL OR (ta.branch_id=t.to_branch_id AND ta.organization_id=p_org AND t.to_branch_id=ANY(p_scope)))),
  md5(jsonb_build_array(to_jsonb(t),to_jsonb(fa),to_jsonb(ta))::text)
 FROM public.treasury_transactions t LEFT JOIN public.treasury_accounts fa ON fa.id=t.from_account_id LEFT JOIN public.treasury_accounts ta ON ta.id=t.to_account_id
 CROSS JOIN LATERAL(VALUES('record',t.branch_id),('out',t.from_branch_id),('in',t.to_branch_id))v(role,bid)
 WHERE v.bid=p_branch AND t.created_at BETWEEN p_from AND p_to
 UNION ALL SELECT 'sale',s.id::text,'document',s.created_at,s.created_at,NULL::date,s.created_at,true,false,(s.warehouse_id IS NULL OR EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=s.warehouse_id AND w.branch_id=p_branch)),
  md5(jsonb_build_array(to_jsonb(s),(SELECT coalesce(jsonb_agg(to_jsonb(i) ORDER BY i.id),'[]'::jsonb) FROM public.sale_items i WHERE i.sale_id=s.id))::text)
 FROM public.sales s WHERE s.branch_id=p_branch AND s.created_at BETWEEN p_from AND p_to
 UNION ALL SELECT 'sale_payment',p.id::text,'tender',p.created_at,p.created_at,NULL::date,p.created_at,true,false,
  EXISTS(SELECT 1 FROM public.sales s WHERE s.id=p.sale_id AND s.branch_id=p_branch),md5(to_jsonb(p)::text)
 FROM public.sale_payments p WHERE p.branch_id=p_branch AND p.created_at BETWEEN p_from AND p_to
 UNION ALL SELECT 'expense',e.id::text,'document',e.created_at,e.created_at,e.expense_date,e.created_at,true,false,
  (e.shift_id IS NULL OR EXISTS(SELECT 1 FROM public.shifts s WHERE s.id=e.shift_id AND s.branch_id=p_branch)),md5(to_jsonb(e)::text)
 FROM public.expenses e WHERE e.branch_id=p_branch AND (e.created_at BETWEEN p_from AND p_to OR (e.expense_date>p_through AND e.created_at<=p_to))
 UNION ALL SELECT 'customer_payment',p.id::text,'document',p.created_at,p.created_at,NULL::date,p.created_at,true,false,EXISTS(SELECT 1 FROM public.customers c WHERE c.id=p.customer_id AND c.branch_id=p_branch),md5(to_jsonb(p)::text)
 FROM public.customer_payments p WHERE p.branch_id=p_branch AND p.created_at BETWEEN p_from AND p_to
 UNION ALL SELECT 'supplier_payment',p.id::text,'document',p.created_at,p.created_at,NULL::date,p.created_at,true,false,EXISTS(SELECT 1 FROM public.suppliers c WHERE c.id=p.supplier_id AND c.branch_id=p_branch),md5(to_jsonb(p)::text)
 FROM public.supplier_payments p WHERE p.branch_id=p_branch AND p.created_at BETWEEN p_from AND p_to
 UNION ALL SELECT 'purchase',p.id::text,'document',coalesce(p.approved_at,p.created_at),greatest(p.approved_at,p.created_at),NULL::date,p.created_at,true,false,((p.warehouse_id IS NULL OR EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=p.warehouse_id AND w.branch_id=p_branch)) AND EXISTS(SELECT 1 FROM public.suppliers c WHERE c.id=p.supplier_id AND c.branch_id=p_branch)),md5(to_jsonb(p)::text)
 FROM public.purchases p WHERE p.branch_id=p_branch AND (p.created_at BETWEEN p_from AND p_to OR p.approved_at BETWEEN p_from AND p_to)
 UNION ALL SELECT 'purchase_receipt',p.id::text,'receipt',p.received_at,p.created_at,NULL::date,p.created_at,true,false,
  (EXISTS(SELECT 1 FROM public.purchases d WHERE d.id=p.purchase_id AND d.branch_id=p_branch) AND (p.warehouse_id IS NULL OR EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=p.warehouse_id AND w.branch_id=p_branch))),md5(to_jsonb(p)::text)
 FROM public.purchase_receipts p WHERE p.branch_id=p_branch AND (p.received_at BETWEEN p_from AND p_to OR p.created_at BETWEEN p_from AND p_to)
 UNION ALL SELECT 'warehouse_transfer',t.id::text,v.role,coalesce(t.approved_at,t.requested_at,t.created_at),greatest(t.updated_at,t.approved_at,t.created_at),NULL::date,t.created_at,true,
  t.approved_at IS NULL,(t.branch_id=ANY(p_scope) AND t.to_branch_id=ANY(p_scope)
   AND EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=t.from_warehouse_id AND w.branch_id=t.branch_id)
   AND EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=t.to_warehouse_id AND w.branch_id=t.to_branch_id)),md5(to_jsonb(t)::text)
 FROM public.warehouse_transfers t CROSS JOIN LATERAL(VALUES('source',t.branch_id),('destination',t.to_branch_id))v(role,bid)
 WHERE v.bid=p_branch AND (t.created_at BETWEEN p_from AND p_to OR t.approved_at BETWEEN p_from AND p_to OR t.updated_at BETWEEN p_from AND p_to)
 UNION ALL SELECT 'stock_count',d.id::text,'document',coalesce(d.applied_at,d.approved_at,d.submitted_at,d.created_at),greatest(d.applied_at,d.approved_at,d.submitted_at,d.created_at),NULL::date,d.created_at,true,d.applied_at IS NULL,
  EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=d.warehouse_id AND w.branch_id=p_branch),md5(to_jsonb(d)::text)
 FROM public.stock_counts d WHERE d.branch_id=p_branch AND (d.created_at BETWEEN p_from AND p_to OR d.applied_at BETWEEN p_from AND p_to OR d.approved_at BETWEEN p_from AND p_to OR d.submitted_at BETWEEN p_from AND p_to)
 UNION ALL SELECT 'waste',d.id::text,'document',coalesce(d.approved_at,d.created_at),greatest(d.approved_at,d.updated_at,d.created_at),NULL::date,d.created_at,true,d.approved_at IS NULL,
  (d.warehouse_id IS NOT NULL AND EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=d.warehouse_id AND w.branch_id=p_branch)),md5(to_jsonb(d)::text)
 FROM public.waste_entries d WHERE d.branch_id=p_branch AND (d.created_at BETWEEN p_from AND p_to OR d.approved_at BETWEEN p_from AND p_to OR d.updated_at BETWEEN p_from AND p_to)
 UNION ALL SELECT 'order',o.id::text,CASE WHEN o.status='open' THEN 'open_document' ELSE 'observed_document' END,greatest(o.updated_at,o.created_at),greatest(o.updated_at,o.created_at),NULL::date,o.created_at,true,true,true,
  md5(jsonb_build_array(to_jsonb(o),(SELECT coalesce(jsonb_agg(to_jsonb(i) ORDER BY i.id),'[]'::jsonb) FROM public.order_items i WHERE i.order_id=o.id))::text)
 FROM public.orders o WHERE o.branch_id=p_branch AND (o.created_at BETWEEN p_from AND p_to OR o.updated_at BETWEEN p_from AND p_to OR o.status='open')
 UNION ALL SELECT 'shift',s.id::text,CASE WHEN s.status='open' THEN 'open_document' ELSE 'observed_document' END,coalesce(s.closed_at,s.opened_at,s.created_at),greatest(s.closed_at,s.opened_at,s.created_at),NULL::date,s.opened_at,true,true,true,md5(to_jsonb(s)::text)
 FROM public.shifts s WHERE s.branch_id=p_branch AND (s.opened_at BETWEEN p_from AND p_to OR s.closed_at BETWEEN p_from AND p_to OR s.status='open')
 UNION ALL SELECT 'bank_reconciliation',r.id::text,CASE WHEN r.status='open' THEN 'open_statement' ELSE 'statement' END,coalesce(r.closed_at,r.created_at),greatest(r.closed_at,r.created_at),r.statement_date,r.created_at,true,true,
  EXISTS(SELECT 1 FROM public.treasury_accounts t WHERE t.id=r.treasury_account_id AND t.branch_id=p_branch AND t.organization_id=p_org AND t.account_type='bank'),md5(to_jsonb(r)::text)
 FROM public.bank_reconciliations r WHERE r.branch_id=p_branch AND (r.created_at BETWEEN p_from AND p_to OR r.closed_at BETWEEN p_from AND p_to OR r.status='open')
 UNION ALL SELECT 'retired_production',d.id::text,'document',greatest(d.created_at,d.updated_at),greatest(d.created_at,d.updated_at),NULL::date,d.created_at,true,true,true,md5(to_jsonb(d)::text)
 FROM public.production_orders d WHERE d.branch_id=p_branch AND (d.created_at BETWEEN p_from AND p_to OR d.updated_at BETWEEN p_from AND p_to)
 UNION ALL SELECT 'retired_production_waste',d.id::text,'document',d.created_at,d.created_at,NULL::date,d.created_at,true,false,true,md5(to_jsonb(d)::text)
 FROM public.production_waste d WHERE d.branch_id=p_branch AND d.created_at BETWEEN p_from AND p_to
 UNION ALL SELECT 'employee_receivable',e.id::text,'entry',e.occurred_at,e.created_at,NULL::date,e.occurred_at,true,false,
  (EXISTS(SELECT 1 FROM public.customers c WHERE c.id=e.customer_id AND c.branch_id=p_branch AND c.customer_type='employee')
   AND e.amount IS NOT NULL AND e.settled_amount IS NOT NULL AND e.amount>=0 AND e.settled_amount BETWEEN 0 AND e.amount),md5(to_jsonb(e)::text)
 FROM public.employee_receivable_entries e WHERE e.branch_id=p_branch AND (e.occurred_at BETWEEN p_from AND p_to OR e.created_at BETWEEN p_from AND p_to)
 UNION ALL SELECT 'supplier_opening',e.id::text,'document',e.created_at,e.created_at,e.opening_date,e.created_at,true,false,
  (EXISTS(SELECT 1 FROM public.suppliers c WHERE c.id=e.supplier_id AND c.branch_id=p_branch)
   AND e.amount IS NOT NULL AND e.settled_amount IS NOT NULL AND e.amount>=0 AND e.settled_amount BETWEEN 0 AND e.amount
   AND EXISTS(SELECT 1 FROM public.journal_entries j WHERE j.id=e.journal_entry_id AND j.branch_id=p_branch)),md5(to_jsonb(e)::text)
 FROM public.supplier_opening_balances e WHERE e.branch_id=p_branch AND (e.created_at BETWEEN p_from AND p_to OR (e.opening_date>p_through AND e.created_at<=p_to))
 UNION ALL SELECT 'supplier_payment_allocation',e.id::text,e.event_type::text,e.created_at,e.created_at,NULL::date,e.created_at,true,false,
  (EXISTS(SELECT 1 FROM public.supplier_payments p WHERE p.id=e.supplier_payment_id AND p.branch_id=p_branch AND p.supplier_id=e.supplier_id)
   AND e.amount>0 AND e.event_type IN('apply','unapply') 
   AND ((e.target_type='purchase' AND e.opening_balance_id IS NULL AND EXISTS(SELECT 1 FROM public.purchases d WHERE d.id=e.purchase_id AND d.branch_id=p_branch AND d.supplier_id=e.supplier_id))
    OR (e.target_type='opening_balance' AND e.purchase_id IS NULL AND EXISTS(SELECT 1 FROM public.supplier_opening_balances d WHERE d.id=e.opening_balance_id AND d.branch_id=p_branch AND d.supplier_id=e.supplier_id)))
   AND ((e.event_type='apply' AND e.reverses_allocation_id IS NULL)
    OR (e.event_type='unapply' AND EXISTS(SELECT 1 FROM public.supplier_payment_allocations q WHERE q.id=e.reverses_allocation_id AND q.event_type='apply' AND q.branch_id=e.branch_id AND q.supplier_id=e.supplier_id AND q.supplier_payment_id=e.supplier_payment_id AND q.target_type=e.target_type AND q.purchase_id IS NOT DISTINCT FROM e.purchase_id AND q.opening_balance_id IS NOT DISTINCT FROM e.opening_balance_id AND q.amount>=e.amount AND q.created_at<=e.created_at)))),md5(to_jsonb(e)::text)
 FROM public.supplier_payment_allocations e WHERE e.branch_id=p_branch AND e.created_at BETWEEN p_from AND p_to
 -- Additional authoritative child/movement sources. Their existence is not a
 -- complete financial proof. Preserve scope failures, never infer a zero.
 UNION ALL SELECT 'inventory_unit_entry',e.id::text,'movement',e.created_at,e.created_at,NULL::date,e.created_at,false,false,
  (EXISTS(SELECT 1 FROM public.inventory_units u WHERE u.id=e.unit_id AND u.branch_id=p_branch) AND e.warehouse_id IS NOT NULL AND EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=e.warehouse_id AND w.branch_id=p_branch)),md5(to_jsonb(e)::text)
 FROM public.inventory_unit_entries e WHERE e.branch_id=p_branch AND e.created_at BETWEEN p_from AND p_to
 UNION ALL SELECT 'purchase_item',i.id::text,'line',coalesce(p.approved_at,p.created_at),greatest(p.approved_at,p.created_at,i.created_at),NULL::date,p.created_at,true,false,
  (i.quantity>0 AND i.unit_cost>=0 AND ((i.product_id IS NOT NULL AND i.raw_material_id IS NULL AND EXISTS(SELECT 1 FROM public.products x WHERE x.id=i.product_id AND x.branch_id=p_branch)) OR (i.raw_material_id IS NOT NULL AND i.product_id IS NULL AND EXISTS(SELECT 1 FROM public.raw_materials x WHERE x.id=i.raw_material_id AND x.branch_id=p_branch))) AND (p.warehouse_id IS NULL OR EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=p.warehouse_id AND w.branch_id=p_branch))),md5(jsonb_build_array(to_jsonb(i),p.id)::text)
 FROM public.purchase_items i JOIN public.purchases p ON p.id=i.purchase_id WHERE p.branch_id=p_branch AND (p.created_at BETWEEN p_from AND p_to OR p.approved_at BETWEEN p_from AND p_to OR i.created_at BETWEEN p_from AND p_to)
 UNION ALL SELECT 'purchase_receipt_item',i.id::text,'line',p.received_at,p.created_at,NULL::date,p.created_at,true,false,
  (i.quantity_received>0 AND i.unit_cost>=0 AND EXISTS(SELECT 1 FROM public.purchase_items x JOIN public.purchases h ON h.id=x.purchase_id WHERE x.id=i.purchase_item_id AND h.id=p.purchase_id AND h.branch_id=p_branch)),md5(jsonb_build_array(to_jsonb(i),p.id)::text)
 FROM public.purchase_receipt_items i JOIN public.purchase_receipts p ON p.id=i.receipt_id WHERE p.branch_id=p_branch AND (p.received_at BETWEEN p_from AND p_to OR p.created_at BETWEEN p_from AND p_to)
 UNION ALL SELECT 'warehouse_transfer_item',i.id::text,v.role,coalesce(p.approved_at,p.requested_at,p.created_at),greatest(p.updated_at,p.approved_at,p.created_at,i.created_at),NULL::date,p.created_at,true,p.approved_at IS NULL,
  (i.quantity>0 AND ((i.product_id IS NOT NULL AND i.raw_material_id IS NULL AND EXISTS(SELECT 1 FROM public.products x WHERE x.id=i.product_id AND x.branch_id=p.branch_id) AND EXISTS(SELECT 1 FROM public.products x WHERE x.id=i.destination_product_id AND x.branch_id=p.to_branch_id)) OR (i.raw_material_id IS NOT NULL AND i.product_id IS NULL AND EXISTS(SELECT 1 FROM public.raw_materials x WHERE x.id=i.raw_material_id AND x.branch_id=p.branch_id) AND EXISTS(SELECT 1 FROM public.raw_materials x WHERE x.id=i.destination_raw_material_id AND x.branch_id=p.to_branch_id))) AND p.branch_id=ANY(p_scope) AND p.to_branch_id=ANY(p_scope) AND EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=p.from_warehouse_id AND w.branch_id=p.branch_id) AND EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=p.to_warehouse_id AND w.branch_id=p.to_branch_id)),md5(jsonb_build_array(to_jsonb(i),p.id)::text)
 FROM public.warehouse_transfer_items i JOIN public.warehouse_transfers p ON p.id=i.transfer_id CROSS JOIN LATERAL(VALUES('source',p.branch_id),('destination',p.to_branch_id))v(role,bid)
 WHERE v.bid=p_branch AND (p.created_at BETWEEN p_from AND p_to OR p.approved_at BETWEEN p_from AND p_to OR p.updated_at BETWEEN p_from AND p_to OR i.created_at BETWEEN p_from AND p_to)
 UNION ALL SELECT 'stock_count_item',i.id::text,'line',coalesce(p.applied_at,p.approved_at,p.submitted_at,p.created_at),greatest(p.applied_at,p.approved_at,p.submitted_at,p.created_at),NULL::date,p.created_at,true,p.applied_at IS NULL,
  (EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=p.warehouse_id AND w.branch_id=p_branch) AND ((i.product_id IS NOT NULL AND i.raw_material_id IS NULL AND EXISTS(SELECT 1 FROM public.products x WHERE x.id=i.product_id AND x.branch_id=p_branch)) OR (i.raw_material_id IS NOT NULL AND i.product_id IS NULL AND EXISTS(SELECT 1 FROM public.raw_materials x WHERE x.id=i.raw_material_id AND x.branch_id=p_branch)))),md5(jsonb_build_array(to_jsonb(i),p.id)::text)
 FROM public.stock_count_items i JOIN public.stock_counts p ON p.id=i.stock_count_id WHERE p.branch_id=p_branch AND (p.created_at BETWEEN p_from AND p_to OR p.applied_at BETWEEN p_from AND p_to OR p.approved_at BETWEEN p_from AND p_to OR p.submitted_at BETWEEN p_from AND p_to)
 UNION ALL SELECT 'bank_statement_line',i.id::text,'line',coalesce(p.closed_at,p.created_at),greatest(p.closed_at,p.created_at,i.created_at),i.statement_date,p.created_at,true,p.status='open',
  (EXISTS(SELECT 1 FROM public.treasury_accounts a WHERE a.id=p.treasury_account_id AND a.branch_id=p_branch AND a.organization_id=p_org AND a.account_type='bank') AND (i.matched_journal_entry_id IS NULL OR EXISTS(SELECT 1 FROM public.journal_entries j WHERE j.id=i.matched_journal_entry_id AND j.branch_id=p_branch))),md5(jsonb_build_array(to_jsonb(i),p.id)::text)
 FROM public.bank_statement_lines i JOIN public.bank_reconciliations p ON p.id=i.reconciliation_id WHERE p.branch_id=p_branch AND (p.created_at BETWEEN p_from AND p_to OR p.closed_at BETWEEN p_from AND p_to OR i.created_at BETWEEN p_from AND p_to OR p.status='open')
 UNION ALL SELECT 'stock_transaction',t.id::text,'movement',t.created_at,t.created_at,NULL::date,t.created_at,false,false,
  (t.warehouse_id IS NOT NULL AND EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=t.warehouse_id AND w.branch_id=p_branch) AND EXISTS(SELECT 1 FROM public.products p WHERE p.id=t.product_id AND p.branch_id=p_branch)),md5(to_jsonb(t)::text)
 FROM public.stock_transactions t WHERE t.branch_id=p_branch AND t.created_at BETWEEN p_from AND p_to
 UNION ALL SELECT 'raw_price_event',t.id::text,'pricing',t.priced_at,t.priced_at,NULL::date,t.priced_at,true,false,
  (t.unit_cost>0 AND EXISTS(SELECT 1 FROM public.raw_materials x WHERE x.id=t.raw_material_id AND x.branch_id=p_branch)),md5(to_jsonb(t)::text)
 FROM public.raw_material_price_events t WHERE t.branch_id=p_branch AND t.priced_at BETWEEN p_from AND p_to
$$;
REVOKE ALL ON FUNCTION private.fiscal_late_existing_source_rows(uuid,uuid,uuid[],timestamptz,timestamptz,date) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.fiscal_late_applied_count_effect(b private.fiscal_owner_program_balance_bundle,e private.fiscal_late_existing_event)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE h public.stock_counts%ROWTYPE;i public.stock_count_items%ROWTYPE;l public.inventory_ledger%ROWTYPE;k private.fiscal_late_existing_core_pin%ROWTYPE;j private.fiscal_late_existing_core_pin%ROWTYPE;ev private.fiscal_late_existing_event%ROWTYPE;items jsonb:='[]';rm numeric:=0;fg numeric:=0;rm_account uuid;fg_account uuid;variance uuid;v numeric;n int;price record;line jsonb;obs private.fiscal_late_existing_event_observation%ROWTYPE;price_window jsonb;
BEGIN
 IF e.observation_id IS DISTINCT FROM b.observation_id OR e.source_kind<>'stock_count' OR e.recognition_status<>'recognized_lifecycle' OR e.effective_date IS NULL THEN RETURN NULL; END IF;
 SELECT * INTO obs FROM private.fiscal_late_existing_event_observation WHERE id=b.observation_id;
 IF NOT FOUND THEN RETURN NULL; END IF;
 SELECT * INTO h FROM public.stock_counts WHERE id::text=e.source_id AND branch_id=e.branch_id;
 IF NOT FOUND OR e.source_digest IS DISTINCT FROM md5(to_jsonb(h)::text) OR h.status<>'applied' OR h.applied_at IS NULL OR h.warehouse_id IS NULL OR NOT EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=h.warehouse_id AND w.branch_id=h.branch_id) THEN RETURN NULL; END IF;
 FOR i IN SELECT * FROM public.stock_count_items WHERE stock_count_id=h.id ORDER BY id LOOP
  IF i.system_quantity<0 OR i.counted_quantity<0 OR i.variance_quantity IS DISTINCT FROM i.counted_quantity-i.system_quantity OR i.unit_cost IS NULL OR i.unit_cost<=0 OR i.variance_quantity=0 OR ((i.product_id IS NULL)=(i.raw_material_id IS NULL)) OR (SELECT count(*) FROM public.stock_count_items x WHERE x.stock_count_id=h.id AND x.product_id IS NOT DISTINCT FROM i.product_id AND x.raw_material_id IS NOT DISTINCT FROM i.raw_material_id)<>1 THEN RETURN NULL; END IF;
  SELECT * INTO ev FROM private.fiscal_late_existing_event WHERE observation_id=b.observation_id AND branch_id=e.branch_id AND source_kind='stock_count_item' AND source_id=i.id::text AND source_role='line';
  IF NOT FOUND OR ev.recognition_status<>'recognized_lifecycle' OR ev.effective_date IS DISTINCT FROM e.effective_date OR ev.source_digest IS DISTINCT FROM md5(jsonb_build_array(to_jsonb(i),h.id)::text) THEN RETURN NULL; END IF;
  SELECT count(*) INTO n FROM public.inventory_ledger x WHERE x.reference_type='stock_count' AND x.reference_id=h.id AND x.product_id IS NOT DISTINCT FROM i.product_id AND x.raw_material_id IS NOT DISTINCT FROM i.raw_material_id;
  IF n<>1 THEN RETURN NULL; END IF;
  SELECT * INTO l FROM public.inventory_ledger x WHERE x.reference_type='stock_count' AND x.reference_id=h.id AND x.product_id IS NOT DISTINCT FROM i.product_id AND x.raw_material_id IS NOT DISTINCT FROM i.raw_material_id;
  IF l.branch_id IS DISTINCT FROM h.branch_id OR l.warehouse_id IS DISTINCT FROM h.warehouse_id OR l.entry_type<>'adjustment' OR l.quantity IS DISTINCT FROM i.variance_quantity OR l.before_qty IS DISTINCT FROM i.system_quantity OR l.after_qty IS DISTINCT FROM i.counted_quantity OR l.unit_cost IS DISTINCT FROM i.unit_cost OR l.total_cost IS DISTINCT FROM i.variance_quantity*i.unit_cost THEN RETURN NULL; END IF;
  SELECT * INTO k FROM private.fiscal_late_existing_core_pin WHERE projection_id=b.core_id AND branch_id=e.branch_id AND source_kind='inventory' AND source_id=l.id::text AND source_digest=md5(to_jsonb(l)::text) AND effective_date=e.effective_date AND proof_status='verified_inventory';
  IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM private.fiscal_late_stock_carry_pin c CROSS JOIN LATERAL jsonb_array_elements(c.payload->'source_manifest'->'new_movement_sources') x WHERE c.projection_id=b.stock_id AND c.branch_id=e.branch_id AND c.warehouse_id=l.warehouse_id AND c.quantity_status='recorded_quantity_reconciled' AND x->>0=l.id::text AND x->>1=k.source_digest AND x->>2=k.pin_digest) THEN RETURN NULL; END IF;
  v:=round(l.total_cost,2);
  IF i.raw_material_id IS NOT NULL THEN
   IF l.approved_cost_basis IS DISTINCT FROM 'approved_last_known' OR l.approved_price_source NOT IN('purchase','pricing','stock_count') OR l.approved_price_at IS NULL OR l.approved_cost_recorded_at IS NULL OR l.approved_price_at>l.approved_cost_recorded_at OR l.approved_cost_recorded_at<h.created_at OR l.approved_cost_recorded_at>obs.observed_at THEN RETURN NULL; END IF;
   price_window:=private.fiscal_late_cash_window(obs,h.branch_id,l.approved_cost_recorded_at);
   IF price_window IS NULL OR price_window->>'date' IS DISTINCT FROM e.effective_date::text THEN RETURN NULL; END IF;
   IF NOT EXISTS(SELECT 1 FROM private.raw_approved_price_read_model p LEFT JOIN LATERAL(SELECT public._normalize_raw_purchase_uom(p.raw_material_id,p.purchase_quantity,p.unit_cost,p.purchase_unit) value WHERE p.source_kind='purchase_items')norm ON true
    WHERE p.branch_id=h.branch_id AND p.raw_material_id=i.raw_material_id AND p.priced_at=l.approved_price_at AND p.reference_number IS NOT DISTINCT FROM l.approved_price_ref
    AND COALESCE(p.source_created_at,p.priced_at)<=l.approved_cost_recorded_at AND p.source_id IS DISTINCT FROM i.id::text AND p.source_id IS DISTINCT FROM l.id::text
    AND private.raw_approved_price_visible_mode(p.source_kind,p.source_id,p.parent_id,p.raw_material_id,p.branch_id,true)
    AND CASE WHEN p.source_kind IN('inventory_ledger','purchase_items') THEN 'purchase' WHEN p.source_kind='stock_count_items' THEN 'stock_count' ELSE 'pricing' END=l.approved_price_source
    AND CASE WHEN p.source_kind='purchase_items' THEN (norm.value->>'stock_unit_cost')::numeric ELSE p.unit_cost END=i.unit_cost
    AND (p.source_kind<>'raw_material_price_events' OR EXISTS(SELECT 1 FROM public.raw_material_price_events pe WHERE pe.id::text=p.source_id AND pe.raw_material_id=i.raw_material_id AND pe.branch_id=h.branch_id AND pe.unit_cost=i.unit_cost AND pe.priced_at=p.priced_at AND pe.reference_number=p.reference_number AND EXISTS(SELECT 1 FROM private.fiscal_late_existing_event x WHERE x.observation_id=b.observation_id AND x.branch_id=h.branch_id AND x.source_kind='raw_price_event' AND x.source_id=p.source_id AND x.source_digest=md5(to_jsonb(pe)::text) AND x.effective_date<=e.effective_date)))) THEN RETURN NULL; END IF;
   rm:=rm+v;
  ELSE fg:=fg+v; END IF;
  items:=items||jsonb_build_array(jsonb_build_object('item_id',i.id,'digest',ev.source_digest,'ledger_pin',k.pin_digest,'signed_value',v));
 END LOOP;
 IF jsonb_array_length(items)=0 OR (SELECT count(*) FROM public.inventory_ledger x WHERE x.reference_type='stock_count' AND x.reference_id=h.id)<>jsonb_array_length(items) THEN RETURN NULL; END IF;
 IF rm=0 AND fg=0 THEN
  IF EXISTS(SELECT 1 FROM public.journal_entries x WHERE x.reference_type='stock_count' AND x.reference_id=h.id) THEN RETURN NULL; END IF;
 ELSE
  IF (SELECT count(*) FROM public.journal_entries x WHERE x.reference_type='stock_count' AND x.reference_id=h.id)<>1 THEN RETURN NULL; END IF;
  SELECT pin.* INTO j FROM private.fiscal_late_existing_core_pin pin JOIN public.journal_entries x ON x.id::text=pin.source_id WHERE pin.projection_id=b.core_id AND pin.branch_id=h.branch_id AND pin.source_kind='journal' AND pin.effective_date=e.effective_date AND pin.proof_status='verified_journal' AND x.reference_type='stock_count' AND x.reference_id=h.id AND x.branch_id=h.branch_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT account_id INTO rm_account FROM public.account_mappings WHERE branch_id=h.branch_id AND semantic_key='inventory_rm';
  SELECT account_id INTO fg_account FROM public.account_mappings WHERE branch_id=h.branch_id AND semantic_key='inventory_fg';
  SELECT account_id INTO variance FROM public.account_mappings WHERE branch_id=h.branch_id AND semantic_key='stock_variance';
  IF variance IS NULL OR (rm<>0 AND (rm_account IS NULL OR rm_account=variance)) OR (fg<>0 AND (fg_account IS NULL OR fg_account=variance)) OR (rm<>0 AND fg<>0 AND rm_account=fg_account)
  OR private.fiscal_late_cash_gl_effect(j.payload,variance) IS DISTINCT FROM -(rm+fg) OR (rm<>0 AND private.fiscal_late_cash_gl_effect(j.payload,rm_account) IS DISTINCT FROM rm) OR (fg<>0 AND private.fiscal_late_cash_gl_effect(j.payload,fg_account) IS DISTINCT FROM fg) THEN RETURN NULL; END IF;
  FOR line IN SELECT x FROM jsonb_array_elements(j.payload->'lines')x LOOP
   IF (line->>'account_id')::uuid NOT IN(variance,CASE WHEN rm<>0 THEN rm_account ELSE variance END,CASE WHEN fg<>0 THEN fg_account ELSE variance END) THEN RETURN NULL; END IF;
  END LOOP;
 END IF;
 RETURN jsonb_build_object('document_digest',e.source_digest,'items',items,'journal_pin',j.pin_digest,'recorded_signed_value',rm+fg,'recorded_effects_only',true);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_applied_count_effect(private.fiscal_owner_program_balance_bundle,private.fiscal_late_existing_event) FROM PUBLIC,anon,authenticated,service_role;
CREATE OR REPLACE FUNCTION private.fiscal_owner_event_coverage(h private.fiscal_owner_holdings_evidence_scope,b private.fiscal_owner_program_balance_bundle,p_branch uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE o private.fiscal_late_existing_event_observation%ROWTYPE;rows jsonb;n int;verified int;unknown int;family_summary jsonb;
BEGIN
 IF h.owner_id IS DISTINCT FROM auth.uid() OR b.owner_id IS DISTINCT FROM auth.uid() OR h.id IS DISTINCT FROM b.scope_id OR h.organization_id IS DISTINCT FROM b.organization_id OR h.scope_digest IS DISTINCT FROM b.scope_digest OR NOT COALESCE(p_branch=ANY(h.branch_scope),false) OR NOT private.fiscal_stage_owner(h.organization_id) OR NOT private.fiscal_late_coordinate_permissions() THEN RETURN jsonb_build_object('success',false,'error','FISCAL_EVENT_COVERAGE_SCOPE_REQUIRED'); END IF;
 SELECT * INTO o FROM private.fiscal_late_existing_event_observation WHERE id=b.observation_id AND organization_id=b.organization_id AND owner_id=b.owner_id AND archive_id=b.archive_id AND archive_digest=b.archive_digest;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_EVENT_COVERAGE_OBSERVATION_UNKNOWN'); END IF;
 WITH treasury_source AS MATERIALIZED (
 SELECT source_id,md5(jsonb_agg(jsonb_build_array(branch_id,source_role,source_digest) ORDER BY branch_id,source_role)::text) digest
 FROM private.fiscal_late_existing_event WHERE observation_id=o.id AND source_kind='treasury' GROUP BY source_id
 ), drawer_group AS MATERIALIZED (
 SELECT pin.pin_digest,pin.payload,pin.status,pin.source_digest,src.digest,src.ids
 FROM private.fiscal_late_cash_reconciliation_pin pin
 CROSS JOIN LATERAL (SELECT md5(jsonb_agg(jsonb_build_array(e.source_id,e.source_digest) ORDER BY e.source_id)::text) digest,array_agg(e.source_id) ids FROM private.fiscal_late_existing_event e WHERE e.observation_id=o.id AND e.source_kind='drawer' AND e.source_id IN(SELECT jsonb_array_elements_text(pin.payload->'source_ids')))src
 WHERE pin.reconciliation_id=b.cash_id AND pin.family='drawer' AND pin.status='verified' AND src.digest=pin.source_digest AND cardinality(src.ids)=jsonb_array_length(pin.payload->'source_ids')
 ), drawer_members AS MATERIALIZED (
 SELECT source_id, min(g.pin_digest) pin_digest, (array_agg(g.payload))[1] payload
 FROM drawer_group g CROSS JOIN LATERAL unnest(g.ids)source_id GROUP BY source_id HAVING count(*)=1
 ), sale_drawer AS MATERIALIZED (
 SELECT (g.payload->>'branch_id')::uuid branch_id,g.payload->>'reference_id' sale_id,(g.payload->>'work_date')::date work_date,min(g.pin_digest) pin_digest
 FROM drawer_group g WHERE g.payload->>'operation_type'='sale' AND g.payload->>'classification'='linked_sale_or_refund'
 GROUP BY g.payload->>'branch_id',g.payload->>'reference_id',g.payload->>'work_date' HAVING count(*)=1
 ), sale_source AS MATERIALIZED (
 SELECT d.branch_id,d.sale_id,d.work_date,d.pin_digest,ev.source_digest
 FROM sale_drawer d JOIN private.fiscal_late_existing_event ev ON ev.observation_id=o.id AND ev.branch_id=d.branch_id AND ev.source_kind='sale' AND ev.source_id=d.sale_id AND ev.source_role='document' AND ev.recognition_status='recognized_lifecycle' AND ev.effective_date=d.work_date
 JOIN public.sales s ON s.id::text=d.sale_id AND s.branch_id=d.branch_id
 WHERE ev.source_digest=md5(jsonb_build_array(to_jsonb(s),(SELECT COALESCE(jsonb_agg(to_jsonb(i) ORDER BY i.id),'[]'::jsonb) FROM public.sale_items i WHERE i.sale_id=s.id))::text)
 ), sale_tender AS MATERIALIZED (
 SELECT s.branch_id,s.work_date,p.id::text source_id,md5(to_jsonb(p)::text) source_digest,s.pin_digest
 FROM sale_source s JOIN public.sale_payments p ON p.sale_id::text=s.sale_id AND p.branch_id=s.branch_id
 ), party_sources AS MATERIALIZED (
 SELECT pp.branch_id,pp.pin_digest,CASE pp.party_kind WHEN 'customer' THEN 'customer_payment' ELSE 'supplier_payment' END kind,item->>0 source_id,item->>1 source_digest
 FROM private.fiscal_late_party_obligation_pin pp CROSS JOIN LATERAL jsonb_array_elements(pp.source_manifest->'payment_sources')item WHERE pp.projection_id=b.party_id AND pp.status='recorded_book_reconciled'
 UNION ALL SELECT pp.branch_id,pp.pin_digest,'supplier_payment_allocation',item->>0,item->>1 FROM private.fiscal_late_party_obligation_pin pp CROSS JOIN LATERAL jsonb_array_elements(pp.source_manifest->'allocation_sources')item WHERE pp.projection_id=b.party_id AND pp.party_kind='supplier' AND pp.status='recorded_book_reconciled'
 UNION ALL SELECT pp.branch_id,pp.pin_digest,item->>0,item->>1,item->>2 FROM private.fiscal_late_party_obligation_pin pp CROSS JOIN LATERAL jsonb_array_elements(pp.source_manifest->'document_sources')item WHERE pp.projection_id=b.party_id AND pp.status='recorded_book_reconciled' AND item->>0 IN('employee_receivable','supplier_opening')
 ), party_unique AS MATERIALIZED (
 SELECT branch_id,kind,source_id,source_digest,min(pin_digest) pin_digest FROM party_sources GROUP BY branch_id,kind,source_id,source_digest HAVING count(*)=1
 ), purchase_facts AS MATERIALIZED (
 SELECT ev.branch_id,ev.source_id,ev.source_digest,ev.effective_date,private.fiscal_late_direct_purchase_effect(b,ev) proof FROM private.fiscal_late_existing_event ev WHERE ev.observation_id=o.id AND ev.branch_id=p_branch AND ev.source_kind='purchase' AND ev.recognition_status='recognized_lifecycle'
 ), purchase_sources AS MATERIALIZED (
 SELECT branch_id,source_id,source_digest,effective_date,'purchase' kind,md5(proof::text) digest FROM purchase_facts WHERE proof IS NOT NULL
 UNION ALL SELECT f.branch_id,x->>'item_id',x->>'digest',f.effective_date,'purchase_item',md5(f.proof::text) FROM purchase_facts f CROSS JOIN LATERAL jsonb_array_elements(f.proof->'items')x WHERE f.proof IS NOT NULL
 ), grn_facts AS MATERIALIZED (
 SELECT ev.branch_id,ev.source_id,ev.source_digest,ev.effective_date,private.fiscal_late_product_grn_effect(b,ev) proof FROM private.fiscal_late_existing_event ev WHERE ev.observation_id=o.id AND ev.branch_id=p_branch AND ev.source_kind='purchase_receipt' AND ev.recognition_status='recognized_lifecycle'
 ), grn_sources AS MATERIALIZED (
 SELECT branch_id,source_id,source_digest,effective_date,'purchase_receipt' kind,md5(proof::text) digest FROM grn_facts WHERE proof IS NOT NULL
 UNION ALL SELECT f.branch_id,x->>'item_id',x->>'item_digest',f.effective_date,'purchase_receipt_item',md5(f.proof::text) FROM grn_facts f CROSS JOIN LATERAL jsonb_array_elements(f.proof->'items')x WHERE f.proof IS NOT NULL
 UNION ALL SELECT f.branch_id,x->>'stock_transaction_id',x->>'stock_transaction_digest',f.effective_date,'stock_transaction',md5(f.proof::text) FROM grn_facts f CROSS JOIN LATERAL jsonb_array_elements(f.proof->'items')x WHERE f.proof IS NOT NULL
 ), grn_unique AS MATERIALIZED (
 SELECT branch_id,source_id,source_digest,effective_date,kind,min(digest) digest FROM grn_sources GROUP BY branch_id,source_id,source_digest,effective_date,kind HAVING count(*)=1
 ), po_facts AS MATERIALIZED (
 SELECT ev.branch_id,ev.source_id,ev.source_digest,ev.effective_date,private.fiscal_late_complete_product_po_effect(b,ev) proof FROM private.fiscal_late_existing_event ev WHERE ev.observation_id=o.id AND ev.branch_id=p_branch AND ev.source_kind='purchase' AND ev.recognition_status='recognized_lifecycle'
 ), po_sources AS MATERIALIZED (
 SELECT branch_id,source_id,source_digest,effective_date,'purchase' kind,md5(proof::text) digest FROM po_facts WHERE proof IS NOT NULL
 UNION ALL SELECT f.branch_id,x->>'item_id',x->>'digest',f.effective_date,'purchase_item',md5(f.proof::text) FROM po_facts f CROSS JOIN LATERAL jsonb_array_elements(f.proof->'items')x WHERE f.proof IS NOT NULL
 ), transfer_facts AS MATERIALIZED (
 SELECT ev.branch_id,ev.source_id,ev.source_digest,ev.effective_date,private.fiscal_late_internal_transfer_effect(b,ev) proof FROM private.fiscal_late_existing_event ev WHERE ev.observation_id=o.id AND ev.branch_id=p_branch AND ev.source_kind='warehouse_transfer' AND ev.source_role='source' AND ev.recognition_status='recognized_lifecycle'
 ), transfer_sources AS MATERIALIZED (
 SELECT f.branch_id,f.source_id,f.source_digest,f.effective_date,'warehouse_transfer' kind,v.role,md5(f.proof::text) digest FROM transfer_facts f CROSS JOIN (VALUES('source'),('destination'))v(role) WHERE f.proof IS NOT NULL
 UNION ALL SELECT f.branch_id,x->>'item_id',x->>'digest',f.effective_date,'warehouse_transfer_item',v.role,md5(f.proof::text) FROM transfer_facts f CROSS JOIN LATERAL jsonb_array_elements(f.proof->'items')x CROSS JOIN (VALUES('source'),('destination'))v(role) WHERE f.proof IS NOT NULL
 UNION ALL SELECT f.branch_id,x->>'id',x->>'digest',f.effective_date,'stock_transaction','movement',md5(f.proof::text) FROM transfer_facts f CROSS JOIN LATERAL jsonb_array_elements(f.proof->'stock_transactions')x WHERE f.proof IS NOT NULL
 ), transfer_unique AS MATERIALIZED (
 SELECT branch_id,source_id,source_digest,effective_date,kind,role,min(digest) digest FROM transfer_sources GROUP BY branch_id,source_id,source_digest,effective_date,kind,role HAVING count(*)=1
 ), count_facts AS MATERIALIZED (
 SELECT ev.branch_id,ev.source_id,ev.source_digest,ev.effective_date,private.fiscal_late_applied_count_effect(b,ev) proof FROM private.fiscal_late_existing_event ev WHERE ev.observation_id=o.id AND ev.branch_id=p_branch AND ev.source_kind='stock_count' AND ev.recognition_status='recognized_lifecycle'
 ), count_sources AS MATERIALIZED (
 SELECT branch_id,source_id,source_digest,effective_date,'stock_count' kind,md5(proof::text) digest FROM count_facts WHERE proof IS NOT NULL
 UNION ALL SELECT f.branch_id,x->>'item_id',x->>'digest',f.effective_date,'stock_count_item',md5(f.proof::text) FROM count_facts f CROSS JOIN LATERAL jsonb_array_elements(f.proof->'items')x WHERE f.proof IS NOT NULL
 ), classified AS (
 SELECT e.*,COALESCE(k.pin_digest,t.pin_digest,x.pin_digest,d.pin_digest,pp.pin_digest,sv.pin_digest,sp.pin_digest,pf.digest,gf.digest,po.digest,tr.digest,sc.digest) pin_digest,CASE
 WHEN e.recognition_status NOT IN('recognized_new','recognized_lifecycle') THEN 'DATE_OR_SCOPE_UNRESOLVED'
 WHEN e.source_kind='journal' AND k.proof_status='verified_journal' THEN 'RECORDED_JOURNAL_EFFECT_BOUND'
 WHEN e.source_kind='inventory' AND k.proof_status='verified_inventory' AND EXISTS (SELECT 1 FROM private.fiscal_late_stock_carry_pin s CROSS JOIN LATERAL jsonb_array_elements(COALESCE(s.payload->'source_manifest'->'new_movement_sources','[]'::jsonb)) m WHERE s.projection_id=b.stock_id AND s.branch_id=e.branch_id AND s.quantity_status='recorded_quantity_reconciled' AND m->>0=e.source_id AND m->>1=e.source_digest AND m->>2=k.pin_digest) THEN 'RECORDED_INVENTORY_EFFECT_BOUND'
 WHEN e.source_kind='treasury' AND t.status='verified' AND t.payload->>'transaction_id'=e.source_id AND EXISTS(SELECT 1 FROM jsonb_array_elements(t.payload->'effects') effect WHERE effect->>'branch_id'=e.branch_id::text AND effect->>'work_date'=e.effective_date::text AND (e.source_role='record' OR effect->>'direction'=e.source_role)) THEN 'RECORDED_TREASURY_EFFECT_BOUND'
 WHEN e.source_kind='expense' AND x.status='verified' AND x.payload->>'expense_id'=e.source_id AND EXISTS(SELECT 1 FROM jsonb_array_elements(x.payload->'effects') effect WHERE effect->>'branch_id'=e.branch_id::text AND effect->>'work_date'=e.effective_date::text) THEN 'RECORDED_EXPENSE_EFFECT_BOUND'
 WHEN e.source_kind='drawer' AND d.pin_digest IS NOT NULL AND d.payload->>'work_date'=e.effective_date::text AND d.payload->>'classification' NOT IN('drawer_boundary_only','recorded_drawer_only') THEN 'RECORDED_LINKED_DRAWER_EFFECT_BOUND'
 WHEN pp.pin_digest IS NOT NULL THEN 'RECORDED_PARTY_OBLIGATION_EFFECT_BOUND'
 WHEN sv.pin_digest IS NOT NULL OR sp.pin_digest IS NOT NULL THEN 'RECORDED_SALE_TENDER_EFFECT_BOUND'
 WHEN pf.digest IS NOT NULL THEN 'RECORDED_DIRECT_PURCHASE_EFFECT_BOUND'
 WHEN gf.digest IS NOT NULL THEN 'RECORDED_GRN_STOCK_EFFECT_BOUND'
 WHEN po.digest IS NOT NULL THEN 'RECORDED_COMPLETE_PO_EFFECT_BOUND'
 WHEN tr.digest IS NOT NULL THEN 'RECORDED_INTERNAL_TRANSFER_EFFECT_BOUND'
 WHEN sc.digest IS NOT NULL THEN 'RECORDED_APPLIED_COUNT_EFFECT_BOUND'
 ELSE 'LIFECYCLE_OR_VALUATION_UNRESOLVED' END proof_status
 FROM private.fiscal_late_existing_event e LEFT JOIN private.fiscal_late_existing_core_pin k ON k.projection_id=b.core_id AND k.branch_id=e.branch_id AND k.source_kind=e.source_kind AND k.source_id=e.source_id AND k.effective_date=e.effective_date AND k.source_digest=e.source_digest
 LEFT JOIN treasury_source g ON e.source_kind='treasury' AND g.source_id=e.source_id
 LEFT JOIN private.fiscal_late_cash_reconciliation_pin t ON t.reconciliation_id=b.cash_id AND t.family='treasury' AND t.source_key=g.source_id AND t.source_digest=g.digest
 LEFT JOIN private.fiscal_late_cash_reconciliation_pin x ON e.source_kind='expense' AND x.reconciliation_id=b.cash_id AND x.family='expense' AND x.source_key=e.source_id AND x.source_digest=e.source_digest
 LEFT JOIN drawer_members d ON e.source_kind='drawer' AND e.source_id=d.source_id AND d.payload->>'branch_id'=e.branch_id::text
 LEFT JOIN party_unique pp ON pp.branch_id=e.branch_id AND pp.kind=e.source_kind AND pp.source_id=e.source_id AND pp.source_digest=e.source_digest
 LEFT JOIN sale_source sv ON e.source_kind='sale' AND e.branch_id=sv.branch_id AND e.source_id=sv.sale_id AND e.source_digest=sv.source_digest AND e.effective_date=sv.work_date
 LEFT JOIN sale_tender sp ON e.source_kind='sale_payment' AND e.branch_id=sp.branch_id AND e.source_id=sp.source_id AND e.source_digest=sp.source_digest AND e.effective_date=sp.work_date
 LEFT JOIN purchase_sources pf ON pf.branch_id=e.branch_id AND pf.kind=e.source_kind AND pf.source_id=e.source_id AND pf.source_digest=e.source_digest AND pf.effective_date=e.effective_date
 LEFT JOIN grn_unique gf ON gf.branch_id=e.branch_id AND gf.kind=e.source_kind AND gf.source_id=e.source_id AND gf.source_digest=e.source_digest AND gf.effective_date=e.effective_date
 LEFT JOIN po_sources po ON po.branch_id=e.branch_id AND po.kind=e.source_kind AND po.source_id=e.source_id AND po.source_digest=e.source_digest AND po.effective_date=e.effective_date
 LEFT JOIN transfer_unique tr ON tr.branch_id=e.branch_id AND tr.kind=e.source_kind AND tr.role=e.source_role AND tr.source_id=e.source_id AND tr.source_digest=e.source_digest AND tr.effective_date=e.effective_date
 LEFT JOIN count_sources sc ON sc.branch_id=e.branch_id AND sc.kind=e.source_kind AND sc.source_id=e.source_id AND sc.source_digest=e.source_digest AND sc.effective_date=e.effective_date
 WHERE e.observation_id=o.id AND e.branch_id=p_branch)
 SELECT count(*)::int,count(*) FILTER(WHERE proof_status IN('RECORDED_JOURNAL_EFFECT_BOUND','RECORDED_INVENTORY_EFFECT_BOUND','RECORDED_TREASURY_EFFECT_BOUND','RECORDED_EXPENSE_EFFECT_BOUND','RECORDED_LINKED_DRAWER_EFFECT_BOUND','RECORDED_PARTY_OBLIGATION_EFFECT_BOUND','RECORDED_SALE_TENDER_EFFECT_BOUND','RECORDED_DIRECT_PURCHASE_EFFECT_BOUND','RECORDED_GRN_STOCK_EFFECT_BOUND','RECORDED_COMPLETE_PO_EFFECT_BOUND','RECORDED_INTERNAL_TRANSFER_EFFECT_BOUND','RECORDED_APPLIED_COUNT_EFFECT_BOUND'))::int,count(*) FILTER(WHERE proof_status NOT IN('RECORDED_JOURNAL_EFFECT_BOUND','RECORDED_INVENTORY_EFFECT_BOUND','RECORDED_TREASURY_EFFECT_BOUND','RECORDED_EXPENSE_EFFECT_BOUND','RECORDED_LINKED_DRAWER_EFFECT_BOUND','RECORDED_PARTY_OBLIGATION_EFFECT_BOUND','RECORDED_SALE_TENDER_EFFECT_BOUND','RECORDED_DIRECT_PURCHASE_EFFECT_BOUND','RECORDED_GRN_STOCK_EFFECT_BOUND','RECORDED_COMPLETE_PO_EFFECT_BOUND','RECORDED_INTERNAL_TRANSFER_EFFECT_BOUND','RECORDED_APPLIED_COUNT_EFFECT_BOUND'))::int,
 COALESCE(jsonb_agg(jsonb_build_array(source_kind,source_id,source_role,source_digest,window_digest,effective_date,recognition_status,proof_status,pin_digest) ORDER BY source_kind,source_id,source_role),'[]'::jsonb)
 INTO n,verified,unknown,rows FROM classified;
 SELECT COALESCE(jsonb_object_agg(kind,stats),'{}'::jsonb) INTO family_summary FROM (
  SELECT x->>0 kind,jsonb_build_object('total',count(*),'recorded_effect_count',count(*) FILTER(WHERE x->>7 IN('RECORDED_JOURNAL_EFFECT_BOUND','RECORDED_INVENTORY_EFFECT_BOUND','RECORDED_TREASURY_EFFECT_BOUND','RECORDED_EXPENSE_EFFECT_BOUND','RECORDED_LINKED_DRAWER_EFFECT_BOUND','RECORDED_PARTY_OBLIGATION_EFFECT_BOUND','RECORDED_SALE_TENDER_EFFECT_BOUND','RECORDED_DIRECT_PURCHASE_EFFECT_BOUND','RECORDED_GRN_STOCK_EFFECT_BOUND','RECORDED_COMPLETE_PO_EFFECT_BOUND','RECORDED_INTERNAL_TRANSFER_EFFECT_BOUND','RECORDED_APPLIED_COUNT_EFFECT_BOUND')),'unresolved_count',count(*) FILTER(WHERE x->>7 IN('DATE_OR_SCOPE_UNRESOLVED','LIFECYCLE_OR_VALUATION_UNRESOLVED'))) stats
  FROM jsonb_array_elements(rows)x GROUP BY x->>0) grouped;
 RETURN jsonb_build_object('success',true,'family_summary',family_summary,'event_count',n,'recorded_effect_count',verified,'event_unresolved_count',unknown,'event_coverage_digest',md5(jsonb_build_object('observation',o.manifest_digest,'program',b.source_digest,'branch',p_branch,'rows',rows)::text),'financial_complete',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_owner_event_coverage(private.fiscal_owner_holdings_evidence_scope,private.fiscal_owner_program_balance_bundle,uuid) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
