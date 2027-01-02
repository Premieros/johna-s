-- Preserve actual product transaction supporting source, not additional quantity.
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
$$;
REVOKE ALL ON FUNCTION private.fiscal_late_existing_source_rows(uuid,uuid,uuid[],timestamptz,timestamptz,date) FROM PUBLIC,anon,authenticated,service_role;

COMMIT;
