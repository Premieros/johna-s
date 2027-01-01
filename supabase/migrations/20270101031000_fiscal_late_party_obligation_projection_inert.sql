
-- Carry recorded customer/supplier book obligations without asking an owner to
-- re-enter documents. Current document debt is NOT an old historical snapshot.
-- Old balances are candidates only when original balanced GL, actual date
-- boundary and current document obligations reconcile independently.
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
$$;
REVOKE ALL ON FUNCTION private.fiscal_late_existing_source_rows(uuid,uuid,uuid[],timestamptz,timestamptz,date) FROM PUBLIC,anon,authenticated,service_role;

CREATE TABLE private.fiscal_late_party_obligation_projection(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),observation_id uuid NOT NULL REFERENCES private.fiscal_late_existing_event_observation(id),
 core_projection_id uuid NOT NULL REFERENCES private.fiscal_late_existing_core_projection(id),owner_id uuid NOT NULL,organization_id uuid NOT NULL,request_id uuid NOT NULL,
 observation_digest text NOT NULL,core_digest text NOT NULL,projection_digest text NOT NULL CHECK(projection_digest~'^[0-9a-f]{32}$'),
 observed_at timestamptz NOT NULL DEFAULT statement_timestamp(),party_count integer NOT NULL,reconciled_count integer NOT NULL,unresolved_count integer NOT NULL,no_recorded_obligation_count integer NOT NULL,
 scope_blockers integer NOT NULL, CHECK(party_count=reconciled_count+unresolved_count+no_recorded_obligation_count),UNIQUE(observation_id,request_id)
);
CREATE TABLE private.fiscal_late_party_obligation_pin(
 projection_id uuid NOT NULL REFERENCES private.fiscal_late_party_obligation_projection(id),branch_id uuid NOT NULL,party_kind text NOT NULL CHECK(party_kind IN('customer','supplier')),party_id uuid NOT NULL,
 status text NOT NULL CHECK(status IN('recorded_book_reconciled','no_recorded_obligation','unresolved')),reason text,recorded_current_document_debt numeric,recorded_current_gl numeric,
 recorded_old_book_candidate numeric,verified_new_book_movement numeric,source_manifest jsonb NOT NULL,pin_digest text NOT NULL,
 CHECK((status='recorded_book_reconciled')=(recorded_old_book_candidate IS NOT NULL AND verified_new_book_movement IS NOT NULL AND reason IS NULL)),
 PRIMARY KEY(projection_id,branch_id,party_kind,party_id)
);
ALTER TABLE private.fiscal_late_party_obligation_projection ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.fiscal_late_party_obligation_pin ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_late_party_obligation_projection,private.fiscal_late_party_obligation_pin FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_late_party_projection_immutable BEFORE UPDATE OR DELETE ON private.fiscal_late_party_obligation_projection FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE TRIGGER fiscal_late_party_pin_immutable BEFORE UPDATE OR DELETE ON private.fiscal_late_party_obligation_pin FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

CREATE FUNCTION private.fiscal_late_party_journal_fact(o private.fiscal_late_existing_event_observation,c private.fiscal_late_existing_core_projection,p_branch uuid,p_journal uuid,p_cutoff timestamptz,p_through date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE j public.journal_entries%ROWTYPE;k private.fiscal_late_existing_core_pin%ROWTYPE;digest text;lines jsonb;n int;dr numeric;cr numeric;bad boolean;status text;
BEGIN
 SELECT * INTO j FROM public.journal_entries WHERE id=p_journal AND branch_id=p_branch;
 IF NOT FOUND OR j.created_at IS NULL OR j.entry_date IS NULL OR p_cutoff IS NULL THEN RETURN NULL; END IF;
 SELECT md5(jsonb_build_array(to_jsonb(j),coalesce(jsonb_agg(to_jsonb(l) ORDER BY l.id),'[]'::jsonb))::text),
  count(*)::int,sum(l.debit),sum(l.credit),
  bool_or(l.debit IS NULL OR l.credit IS NULL OR l.debit<0 OR l.credit<0 OR (l.debit>0 AND l.credit>0) OR (l.debit=0 AND l.credit=0)
   OR l.created_at IS DISTINCT FROM j.created_at OR a.id IS NULL OR a.branch_id IS DISTINCT FROM p_branch
   OR (l.customer_id IS NOT NULL AND (cu.id IS NULL OR cu.branch_id IS DISTINCT FROM p_branch))
   OR (l.supplier_id IS NOT NULL AND (su.id IS NULL OR su.branch_id IS DISTINCT FROM p_branch))
   OR (l.customer_id IS NOT NULL AND l.supplier_id IS NOT NULL)),
  coalesce(jsonb_agg(jsonb_build_object('line_id',l.id,'account_id',l.account_id,'customer_id',l.customer_id,'supplier_id',l.supplier_id,'debit',l.debit,'credit',l.credit) ORDER BY l.id),'[]'::jsonb)
 INTO digest,n,dr,cr,bad,lines FROM public.journal_entry_lines l
 LEFT JOIN public.chart_of_accounts a ON a.id=l.account_id LEFT JOIN public.customers cu ON cu.id=l.customer_id LEFT JOIN public.suppliers su ON su.id=l.supplier_id WHERE l.journal_entry_id=j.id;
 IF n<2 OR bad IS DISTINCT FROM false OR dr IS NULL OR dr<=0 OR dr IS DISTINCT FROM cr THEN RETURN NULL; END IF;
 IF j.created_at<p_cutoff AND j.entry_date<=p_through THEN status:='old_recorded_book';
 ELSIF j.created_at>=p_cutoff AND j.created_at<=o.observed_at AND j.entry_date>p_through THEN
  SELECT * INTO k FROM private.fiscal_late_existing_core_pin WHERE projection_id=c.id AND branch_id=p_branch AND source_kind='journal' AND source_id=j.id::text;
  IF NOT FOUND OR k.proof_status<>'verified_journal' OR k.source_digest IS DISTINCT FROM digest OR k.effective_date IS DISTINCT FROM j.entry_date THEN RETURN NULL; END IF;
  status:='new_verified_movement';
 ELSE RETURN NULL; END IF;
 RETURN jsonb_build_object('journal_id',j.id,'source_digest',digest,'class',status,'declared_date',j.entry_date,'lines',lines);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_party_journal_fact(private.fiscal_late_existing_event_observation,private.fiscal_late_existing_core_projection,uuid,uuid,timestamptz,date) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.fiscal_late_party_obligation_materialize(o private.fiscal_late_existing_event_observation,c private.fiscal_late_existing_core_projection,a private.fiscal_late_observed_archive)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE b uuid;ar uuid;ap uuid;cutoff timestamptz;w jsonb;rows jsonb:='[]';branchrows jsonb;scopebad int:=0;bad boolean;party_n bigint:=0;journal_n bigint:=0;jcount bigint;coordinate_n bigint;document_n bigint:=0;
BEGIN
 IF o.id IS DISTINCT FROM c.observation_id OR c.observation_digest IS DISTINCT FROM o.manifest_digest OR o.archive_id IS DISTINCT FROM a.id
 OR c.owner_id IS DISTINCT FROM auth.uid() OR a.owner_id IS DISTINCT FROM auth.uid() OR NOT private.fiscal_stage_owner(a.organization_id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PARTY_SOURCE_REQUIRED'); END IF;
 FOREACH b IN ARRAY a.branch_scope LOOP
  SELECT count(*) INTO coordinate_n FROM (SELECT id FROM public.customers WHERE branch_id=b UNION ALL SELECT id FROM public.suppliers WHERE branch_id=b LIMIT 20001)q;
  party_n:=party_n+coordinate_n;
  IF party_n>20000 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PARTY_LIMIT'); END IF;
  SELECT account_id INTO ar FROM public.account_mappings WHERE branch_id=b AND semantic_key='ar';
  SELECT account_id INTO ap FROM public.account_mappings WHERE branch_id=b AND semantic_key='ap';
  SELECT x INTO w FROM jsonb_array_elements(o.window_manifest)x WHERE x->>'branch'=b::text;
  cutoff:=(w->>'cutoff')::timestamptz;
  bad:=w IS NULL OR w->>'terminal_valid' IS DISTINCT FROM 'true' OR cutoff IS NULL OR ar IS NULL OR ap IS NULL OR ar=ap
   OR NOT EXISTS(SELECT 1 FROM public.chart_of_accounts WHERE id=ar AND branch_id=b)
   OR NOT EXISTS(SELECT 1 FROM public.chart_of_accounts WHERE id=ap AND branch_id=b);
  SELECT count(*) INTO jcount FROM (
   SELECT DISTINCT j.id FROM public.journal_entries j JOIN public.journal_entry_lines l ON l.journal_entry_id=j.id
   WHERE j.branch_id=b AND (l.account_id IN(ar,ap) OR l.customer_id IS NOT NULL OR l.supplier_id IS NOT NULL) LIMIT 50001)q;
  journal_n:=journal_n+jcount;
  IF journal_n>50000 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PARTY_LIMIT'); END IF;
  IF EXISTS(SELECT 1 FROM public.journal_entries j JOIN public.journal_entry_lines l ON l.journal_entry_id=j.id WHERE j.branch_id=b AND
    ((l.account_id=ar AND (l.customer_id IS NULL OR NOT EXISTS(SELECT 1 FROM public.customers cu WHERE cu.id=l.customer_id AND cu.branch_id=b)))
    OR (l.account_id=ap AND (l.supplier_id IS NULL OR NOT EXISTS(SELECT 1 FROM public.suppliers su WHERE su.id=l.supplier_id AND su.branch_id=b)))))
  THEN bad:=true; END IF;
  SELECT count(*) INTO coordinate_n FROM (
   SELECT id FROM public.sales WHERE branch_id=b AND customer_id IS NOT NULL AND status<>'returned'
   UNION ALL SELECT id FROM public.employee_receivable_entries WHERE branch_id=b
   UNION ALL SELECT id FROM public.purchases WHERE branch_id=b AND status='completed'
   UNION ALL SELECT id FROM public.supplier_opening_balances WHERE branch_id=b
   UNION ALL SELECT id FROM public.supplier_payment_allocations WHERE branch_id=b
   UNION ALL SELECT id FROM public.customer_payments WHERE branch_id=b
   UNION ALL SELECT id FROM public.supplier_payments WHERE branch_id=b LIMIT 50001)q;
  document_n:=document_n+coordinate_n;
  IF document_n>50000 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PARTY_LIMIT'); END IF;
  IF EXISTS(SELECT 1 FROM public.sales d WHERE d.branch_id=b AND d.customer_id IS NOT NULL AND d.status<>'returned' AND NOT EXISTS(SELECT 1 FROM public.customers p WHERE p.id=d.customer_id AND p.branch_id=b))
   OR EXISTS(SELECT 1 FROM public.purchases d WHERE d.branch_id=b AND d.status='completed' AND NOT EXISTS(SELECT 1 FROM public.suppliers p WHERE p.id=d.supplier_id AND p.branch_id=b))
   OR EXISTS(SELECT 1 FROM public.employee_receivable_entries d WHERE d.branch_id=b AND NOT EXISTS(SELECT 1 FROM public.customers p WHERE p.id=d.customer_id AND p.branch_id=b AND p.customer_type='employee'))
   OR EXISTS(SELECT 1 FROM public.supplier_opening_balances d WHERE d.branch_id=b AND NOT EXISTS(SELECT 1 FROM public.suppliers p WHERE p.id=d.supplier_id AND p.branch_id=b))
  THEN bad:=true; END IF;
  IF bad THEN scopebad:=scopebad+1; END IF;
  WITH parties AS MATERIALIZED (
   SELECT 'customer' kind,id,customer_type='employee' employee,balance master_balance_hint FROM public.customers WHERE branch_id=b
   UNION ALL SELECT 'supplier',id,false,balance FROM public.suppliers WHERE branch_id=b
  ), document_rows AS MATERIALIZED (
   SELECT 'customer' kind,s.customer_id party,'sale' family,s.id::text origin,(s.total-coalesce(s.paid_amount,0)-coalesce(s.refunded_amount,0)) amount,
    md5(to_jsonb(s)::text) digest,(s.total IS NULL OR s.total<0 OR coalesce(s.paid_amount,0)<0 OR coalesce(s.refunded_amount,0)<0 OR coalesce(s.paid_amount,0)+coalesce(s.refunded_amount,0)>s.total) invalid
   FROM public.sales s WHERE s.branch_id=b AND s.customer_id IS NOT NULL AND s.status<>'returned'
   UNION ALL SELECT 'customer',e.customer_id,'employee_receivable',e.id::text,e.amount-e.settled_amount,md5(to_jsonb(e)::text),(e.settled_amount<0 OR e.settled_amount>e.amount OR NOT EXISTS(SELECT 1 FROM parties p WHERE p.kind='customer' AND p.id=e.customer_id AND p.employee))
   FROM public.employee_receivable_entries e WHERE e.branch_id=b
   UNION ALL SELECT 'supplier',p.supplier_id,'purchase',p.id::text,p.total-coalesce(p.paid_amount,0)-coalesce(p.returned_amount,0),md5(to_jsonb(p)::text),
    (p.total IS NULL OR p.total<0 OR coalesce(p.paid_amount,0)<0 OR coalesce(p.returned_amount,0)<0 OR coalesce(p.paid_amount,0)+coalesce(p.returned_amount,0)>p.total)
   FROM public.purchases p WHERE p.branch_id=b AND p.status='completed'
   UNION ALL SELECT 'supplier',p.supplier_id,'supplier_opening',p.id::text,p.amount-p.settled_amount,md5(to_jsonb(p)::text),(p.settled_amount<0 OR p.settled_amount>p.amount OR p.journal_entry_id IS NULL)
   FROM public.supplier_opening_balances p WHERE p.branch_id=b
  ), docs AS MATERIALIZED (
   SELECT d.kind,d.party,sum(d.amount) amount,bool_or(d.invalid IS DISTINCT FROM false OR d.amount IS NULL OR d.amount<0) invalid,
    jsonb_agg(jsonb_build_array(d.family,d.origin,d.digest) ORDER BY d.family,d.origin) sources
   FROM document_rows d GROUP BY d.kind,d.party
  ), headers AS MATERIALIZED (
   SELECT DISTINCT j.id FROM public.journal_entries j JOIN public.journal_entry_lines l ON l.journal_entry_id=j.id
   WHERE j.branch_id=b AND l.account_id IN(ar,ap)
  ), facts AS MATERIALIZED (
   SELECT h.id,private.fiscal_late_party_journal_fact(o,c,b,h.id,cutoff,a.through_date) fact FROM headers h
  ), gl AS MATERIALIZED (
   SELECT CASE WHEN l.account_id=ar THEN 'customer' ELSE 'supplier' END kind,CASE WHEN l.account_id=ar THEN l.customer_id ELSE l.supplier_id END party,
    sum(CASE WHEN l.account_id=ar THEN l.debit-l.credit ELSE l.credit-l.debit END) current_amount,
    sum(CASE WHEN f.fact->>'class'='old_recorded_book' THEN CASE WHEN l.account_id=ar THEN l.debit-l.credit ELSE l.credit-l.debit END ELSE 0 END) old_amount,
    sum(CASE WHEN f.fact->>'class'='new_verified_movement' THEN CASE WHEN l.account_id=ar THEN l.debit-l.credit ELSE l.credit-l.debit END ELSE 0 END) new_amount,
    bool_or(f.fact IS NULL) invalid,
    jsonb_agg(jsonb_build_array(f.id,l.id,f.fact->>'source_digest',f.fact->>'class') ORDER BY f.id,l.id) sources
   FROM facts f JOIN public.journal_entry_lines l ON l.journal_entry_id=f.id WHERE l.account_id IN(ar,ap) GROUP BY 1,2
  ), payment_rows AS MATERIALIZED (
   SELECT 'customer' kind,p.customer_id party,p.id,'payment' ref,(p.sale_id IS NULL AND EXISTS(SELECT 1 FROM public.customers cu WHERE cu.id=p.customer_id AND cu.branch_id=b AND cu.customer_type='employee')) employee_receivable_ref,p.reference_number,p.created_at,p.amount,false invalid_allocation,md5(to_jsonb(p)::text) digest FROM public.customer_payments p WHERE p.branch_id=b
   UNION ALL SELECT 'supplier',p.supplier_id,p.id,'supplier_payment',false,p.reference_number,p.created_at,p.amount,
    (p.allocation_mode NOT IN('managed','legacy') OR (SELECT coalesce(sum(CASE alloc.event_type WHEN 'apply' THEN alloc.amount ELSE -alloc.amount END),0) FROM public.supplier_payment_allocations alloc WHERE alloc.supplier_payment_id=p.id) NOT BETWEEN 0 AND p.amount),md5(to_jsonb(p)::text) FROM public.supplier_payments p WHERE p.branch_id=b
  ), payment_facts AS MATERIALIZED (
   SELECT p.kind,p.party,p.id,p.digest,p.amount,p.invalid_allocation,
    (SELECT count(*) FROM facts f JOIN public.journal_entries j ON j.id=f.id
     WHERE f.fact IS NOT NULL AND (j.reference_type=p.ref OR (p.employee_receivable_ref AND j.reference_type='employee_receivable_payment')) AND j.reference_id=p.id AND j.created_at=p.created_at AND j.reference_number IS NOT DISTINCT FROM p.reference_number
     AND (SELECT sum(CASE WHEN p.kind='customer' THEN l.credit-l.debit ELSE l.debit-l.credit END) FROM public.journal_entry_lines l
          WHERE l.journal_entry_id=j.id AND CASE WHEN p.kind='customer' THEN l.account_id=ar AND l.customer_id=p.party ELSE l.account_id=ap AND l.supplier_id=p.party END)=p.amount) matches
   FROM payment_rows p
  ), payment_summary AS MATERIALIZED (
   SELECT p.kind,p.party,bool_or(p.amount IS NULL OR p.amount<=0 OR p.matches<>1 OR p.invalid_allocation IS DISTINCT FROM false) invalid,jsonb_agg(jsonb_build_array(p.id,p.digest) ORDER BY p.id) sources FROM payment_facts p GROUP BY p.kind,p.party
  ), allocation_rows AS MATERIALIZED (
   SELECT x.supplier_id party,x.id,md5(to_jsonb(x)::text) digest,
    (x.amount<=0 OR NOT EXISTS(SELECT 1 FROM public.supplier_payments p WHERE p.id=x.supplier_payment_id AND p.branch_id=b AND p.supplier_id=x.supplier_id)
    OR NOT ((x.target_type='purchase' AND x.opening_balance_id IS NULL AND EXISTS(SELECT 1 FROM public.purchases pp WHERE pp.id=x.purchase_id AND pp.branch_id=b AND pp.supplier_id=x.supplier_id))
     OR (x.target_type='opening_balance' AND x.purchase_id IS NULL AND EXISTS(SELECT 1 FROM public.supplier_opening_balances pp WHERE pp.id=x.opening_balance_id AND pp.branch_id=b AND pp.supplier_id=x.supplier_id)))
    OR (x.event_type='unapply' AND NOT EXISTS(SELECT 1 FROM public.supplier_payment_allocations p WHERE p.id=x.reverses_allocation_id AND p.event_type='apply' AND p.branch_id=b AND p.supplier_id=x.supplier_id AND p.supplier_payment_id=x.supplier_payment_id AND p.target_type=x.target_type AND p.purchase_id IS NOT DISTINCT FROM x.purchase_id AND p.opening_balance_id IS NOT DISTINCT FROM x.opening_balance_id AND p.created_at<=x.created_at))
    OR (x.event_type='apply' AND coalesce((SELECT sum(u.amount) FROM public.supplier_payment_allocations u WHERE u.reverses_allocation_id=x.id AND u.event_type='unapply'),0)>x.amount)) invalid
   FROM public.supplier_payment_allocations x WHERE x.branch_id=b
  ), allocation_summary AS MATERIALIZED (
   SELECT p.party,bool_or(p.invalid IS DISTINCT FROM false) invalid,jsonb_agg(jsonb_build_array(p.id,p.digest) ORDER BY p.id) sources FROM allocation_rows p GROUP BY p.party
  ), combined AS (
   SELECT p.kind,p.id,CASE WHEN coalesce(d.invalid,false) THEN NULL ELSE coalesce(d.amount,0) END docamount,coalesce(g.current_amount,0) glamount,coalesce(g.old_amount,0) oldamount,coalesce(g.new_amount,0) newamount,
    jsonb_build_object('document_sources',coalesce(d.sources,'[]'::jsonb),'journal_sources',coalesce(g.sources,'[]'::jsonb),'payment_sources',coalesce(ps.sources,'[]'::jsonb),'allocation_sources',coalesce(als.sources,'[]'::jsonb),'legacy_master_balance_hint',p.master_balance_hint,'terminal_cutoff',cutoff,'mapping',CASE WHEN p.kind='customer' THEN ar ELSE ap END) manifest,
    CASE WHEN bad THEN 'BRANCH_SCOPE_OR_UNASSIGNED_OBLIGATION' WHEN coalesce(d.invalid,false) THEN 'DOCUMENT_DEBT_SOURCE_INVALID' WHEN coalesce(g.invalid,false) THEN 'JOURNAL_SOURCE_OR_DATE_UNVERIFIED' WHEN coalesce(ps.invalid,false) THEN 'PAYMENT_SOURCE_ORIGINAL_BOOK_LINK_MISSING' WHEN coalesce(als.invalid,false) THEN 'SUPPLIER_ALLOCATION_SOURCE_INVALID' WHEN coalesce(p.master_balance_hint,0)<>0 AND p.master_balance_hint IS DISTINCT FROM coalesce(d.amount,0) THEN 'LEGACY_MASTER_BALANCE_CONTRADICTS_DOCUMENTS'
     WHEN coalesce(d.amount,0) IS DISTINCT FROM coalesce(g.current_amount,0) THEN 'DOCUMENTS_DO_NOT_RECONCILE_WITH_BOOK'
     WHEN coalesce(g.old_amount,0)+coalesce(g.new_amount,0) IS DISTINCT FROM coalesce(g.current_amount,0) OR coalesce(g.old_amount,0)<0 THEN 'CARRY_DOES_NOT_RECONCILE'
     WHEN coalesce(d.amount,0)=0 AND g.party IS NULL AND ps.party IS NULL AND als.party IS NULL AND coalesce(p.master_balance_hint,0)=0 THEN 'NO_RECORDED_OBLIGATION_NOT_HISTORICAL_ZERO' END reason
   FROM parties p LEFT JOIN docs d ON d.kind=p.kind AND d.party=p.id LEFT JOIN gl g ON g.kind=p.kind AND g.party=p.id LEFT JOIN payment_summary ps ON ps.kind=p.kind AND ps.party=p.id LEFT JOIN allocation_summary als ON p.kind='supplier' AND als.party=p.id
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('branch_id',b,'party_kind',kind,'party_id',id,'status',CASE WHEN reason IS NULL THEN 'recorded_book_reconciled' WHEN reason='NO_RECORDED_OBLIGATION_NOT_HISTORICAL_ZERO' THEN 'no_recorded_obligation' ELSE 'unresolved' END,'reason',reason,'recorded_current_document_debt',CASE WHEN reason IS DISTINCT FROM 'NO_RECORDED_OBLIGATION_NOT_HISTORICAL_ZERO' THEN docamount END,'recorded_current_gl',CASE WHEN reason IS DISTINCT FROM 'NO_RECORDED_OBLIGATION_NOT_HISTORICAL_ZERO' THEN glamount END,
    'recorded_old_book_candidate',CASE WHEN reason IS NULL THEN oldamount END,'verified_new_book_movement',CASE WHEN reason IS NULL THEN newamount END,'source_manifest',manifest) ORDER BY kind,id),'[]'::jsonb) INTO branchrows FROM combined;
  rows:=rows||branchrows;
 END LOOP;
 RETURN jsonb_build_object('success',true,'rows',rows,'scope_blockers',scopebad,'projection_digest',md5(jsonb_build_object('observation',o.manifest_digest,'core',c.projection_digest,'rows',rows,'scope_blockers',scopebad)::text));
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_party_obligation_materialize(private.fiscal_late_existing_event_observation,private.fiscal_late_existing_core_projection,private.fiscal_late_observed_archive) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.fiscal_prepare_late_party_obligation_projection(p_branch uuid,p_observation uuid,p_core uuid,p_request uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE o private.fiscal_late_existing_event_observation%ROWTYPE;c private.fiscal_late_existing_core_projection%ROWTYPE;a private.fiscal_late_observed_archive%ROWTYPE;r private.fiscal_late_party_obligation_projection%ROWTYPE;m jsonb;n int;ok int;absent int;
BEGIN
 SELECT * INTO o FROM private.fiscal_late_existing_event_observation WHERE id=p_observation AND owner_id=auth.uid();
 IF NOT FOUND OR p_request IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PARTY_ACCESS_REQUIRED'); END IF;
 a:=private.fiscal_late_archive_for_owner(p_branch,o.archive_id,o.archive_digest);
 IF a.id IS NULL OR NOT private.fiscal_late_coordinate_permissions() THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PARTY_ACCESS_REQUIRED'); END IF;
 SELECT * INTO c FROM private.fiscal_late_existing_core_projection WHERE id=p_core AND observation_id=o.id AND owner_id=auth.uid();
 IF NOT FOUND OR c.observation_digest IS DISTINCT FROM o.manifest_digest THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PARTY_SOURCE_REQUIRED'); END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(o.id::text||':party:'||p_request::text,0));
 m:=private.fiscal_late_party_obligation_materialize(o,c,a);
 IF m->>'success' IS DISTINCT FROM 'true' THEN RETURN m; END IF;
 SELECT * INTO r FROM private.fiscal_late_party_obligation_projection WHERE observation_id=o.id AND request_id=p_request;
 IF FOUND THEN
  IF r.owner_id IS DISTINCT FROM auth.uid() OR r.core_projection_id IS DISTINCT FROM c.id OR r.projection_digest IS DISTINCT FROM m->>'projection_digest' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PARTY_SOURCE_CHANGED'); END IF;
 ELSE
  SELECT count(*)::int,count(*) FILTER(WHERE x->>'status'='recorded_book_reconciled')::int,count(*) FILTER(WHERE x->>'status'='no_recorded_obligation')::int INTO n,ok,absent FROM jsonb_array_elements(m->'rows')x;
  INSERT INTO private.fiscal_late_party_obligation_projection(observation_id,core_projection_id,owner_id,organization_id,request_id,observation_digest,core_digest,projection_digest,party_count,reconciled_count,unresolved_count,no_recorded_obligation_count,scope_blockers)
  VALUES(o.id,c.id,auth.uid(),o.organization_id,p_request,o.manifest_digest,c.projection_digest,m->>'projection_digest',n,ok,n-ok-absent,absent,(m->>'scope_blockers')::int) RETURNING * INTO r;
  INSERT INTO private.fiscal_late_party_obligation_pin(projection_id,branch_id,party_kind,party_id,status,reason,recorded_current_document_debt,recorded_current_gl,recorded_old_book_candidate,verified_new_book_movement,source_manifest,pin_digest)
  SELECT r.id,(x->>'branch_id')::uuid,x->>'party_kind',(x->>'party_id')::uuid,x->>'status',x->>'reason',(x->>'recorded_current_document_debt')::numeric,(x->>'recorded_current_gl')::numeric,(x->>'recorded_old_book_candidate')::numeric,(x->>'verified_new_book_movement')::numeric,x->'source_manifest',md5(x::text) FROM jsonb_array_elements(m->'rows')x;
 END IF;
 RETURN jsonb_build_object('success',true,'projection_reference',r.id,'projection_digest',r.projection_digest,'party_count',r.party_count,'reconciled_count',r.reconciled_count,'unresolved_count',r.unresolved_count,'no_recorded_obligation_count',r.no_recorded_obligation_count,
  'scope_blockers',r.scope_blockers,'recorded_book_candidate_only',true,'historical_physical_balance_certified',false,'owner_reentry_required_for_reconciled_book',false,'source_financial_complete',false,'ready',false,'receipt_created',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_prepare_late_party_obligation_projection(uuid,uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.fiscal_late_party_obligation_report(p_branch uuid,p_projection uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_late_party_obligation_projection%ROWTYPE;o private.fiscal_late_existing_event_observation%ROWTYPE;a private.fiscal_late_observed_archive%ROWTYPE;summary jsonb;
BEGIN
 SELECT * INTO r FROM private.fiscal_late_party_obligation_projection WHERE id=p_projection AND owner_id=auth.uid();
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PARTY_ACCESS_REQUIRED'); END IF;
 SELECT * INTO o FROM private.fiscal_late_existing_event_observation WHERE id=r.observation_id;
 a:=private.fiscal_late_archive_for_owner(p_branch,o.archive_id,o.archive_digest);
 IF a.id IS NULL OR NOT private.fiscal_late_coordinate_permissions() THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PARTY_ACCESS_REQUIRED'); END IF;
 SELECT coalesce(jsonb_object_agg(kind,v),'{}'::jsonb) INTO summary FROM (
  SELECT party_kind kind,jsonb_build_object('recorded_current_document_debt',sum(recorded_current_document_debt),'recorded_current_gl',sum(recorded_current_gl),
   'reconciled_recorded_old_book_subtotal',sum(recorded_old_book_candidate),'verified_new_book_movement_subtotal',sum(verified_new_book_movement),'known_count',count(*) FILTER(WHERE status='recorded_book_reconciled'),'unresolved_count',count(*) FILTER(WHERE status='unresolved'),'no_recorded_obligation_count',count(*) FILTER(WHERE status='no_recorded_obligation'))v
  FROM private.fiscal_late_party_obligation_pin WHERE projection_id=r.id AND branch_id=p_branch GROUP BY party_kind)q;
 RETURN jsonb_build_object('success',true,'branch_reference',p_branch,'source_summary',summary,'recorded_book_candidate_only',true,'complete',false,'historical_physical_balance_certified',false,'receipt_created',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_party_obligation_report(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
ALTER TABLE private.fiscal_prospective_receipt ADD COLUMN late_party_obligation_projection_id uuid REFERENCES private.fiscal_late_party_obligation_projection(id);
CREATE OR REPLACE FUNCTION private.fiscal_late_owner_plan_final_gate(p_branch uuid,p_plan uuid,p_digest text)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE p private.fiscal_owner_reporting_opening_plan%ROWTYPE;d private.fiscal_owner_atomic_dry_run%ROWTYPE;h private.fiscal_owner_holdings_evidence_scope%ROWTYPE;rechecked jsonb;revisions jsonb;adoption_observation uuid;core_projection uuid;cash_reconciliation uuid;party_projection uuid;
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
 IF party_projection IS NULL OR cash_reconciliation IS NULL OR core_projection IS NULL OR adoption_observation IS NULL OR private.fiscal_late_existing_event_admission_ready(p.organization_id,p.source_review_id) IS NOT TRUE OR revisions IS NULL OR revisions IS DISTINCT FROM p.revisions
 OR d.summary->>'registry_revision_scope_complete' IS DISTINCT FROM 'true'
 OR d.summary->>'whole_holdings_assessed' IS DISTINCT FROM 'true'
 OR d.summary->>'archive_complete' IS DISTINCT FROM 'true'
 OR d.summary->>'writer_fence_complete' IS DISTINCT FROM 'true'
 OR p.unresolved_count<>0
 OR private.fiscal_stage_ready(p.organization_id) IS NOT TRUE
 OR private.fiscal_prospective_ready(p.organization_id) IS NOT TRUE
 OR private.fiscal_late_receipt_ready(p.organization_id) IS NOT TRUE
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_COMPREHENSIVE_EVIDENCE_REQUIRED','ready',false,'receipt_created',false,'opening_applied',false,'known_obligations_preserved',true); END IF;
 RETURN jsonb_build_object('success',true,'ready',true,'plan_reference',p.id,'scope_reference',h.id,'revisions',revisions,'event_observation_reference',adoption_observation,'core_projection_reference',core_projection,'cash_reconciliation_reference',cash_reconciliation,'party_projection_reference',party_projection);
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
  receipt_class,period_start,receipt_scope,previous_receipt_id,late_archive_id,late_coordinate_review_id,late_coordinate_proposal_id,late_archive_digest,late_manifest_digest,owner_reporting_opening_plan_id,late_existing_event_observation_id,late_existing_core_projection_id,late_cash_reconciliation_id,late_party_obligation_projection_id)
 VALUES(p.organization_id,NULL,p_request,auth.uid(),p.through_date,p.revisions,boundaries,proposal.choices,'{}'::jsonb,
  'late_observed_incomplete',p.period_start,h.branch_scope,prior.id,a.id,late.id,proposal.id,a.source_digest,late.manifest_digest,p.id,(gate->>'event_observation_reference')::uuid,(gate->>'core_projection_reference')::uuid,(gate->>'cash_reconciliation_reference')::uuid,(gate->>'party_projection_reference')::uuid) RETURNING id INTO receipt_id;
 UPDATE private.fiscal_period_registry r SET evidence_revision=evidence_revision+1 WHERE r.organization_id=p.organization_id AND r.branch_id=ANY(h.branch_scope)
 AND r.evidence_revision=(p.revisions->>r.branch_id::text)::bigint;
 GET DIAGNOSTICS changed=ROW_COUNT;
 IF changed<>cardinality(h.branch_scope) THEN RAISE EXCEPTION 'FISCAL_FINAL_REVISION_CHANGED'; END IF;
 RETURN jsonb_build_object('success',true,'receipt_id',receipt_id,'replay',false,'historically_certified',false,'operational_balance_changed',false);
EXCEPTION WHEN OTHERS THEN RAISE LOG 'late owner reporting confirmation SQLSTATE %',SQLSTATE;RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_OWNER_CONFIRM_FAILED');
END; $$;

CREATE FUNCTION private.fiscal_late_party_receipt_binding_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF NEW.owner_reporting_opening_plan_id IS NULL AND NEW.late_party_obligation_projection_id IS NULL THEN RETURN NEW; END IF;
 IF NEW.owner_reporting_opening_plan_id IS NULL OR NEW.late_party_obligation_projection_id IS NULL OR NOT EXISTS(
 SELECT 1 FROM private.fiscal_late_party_obligation_projection p WHERE p.id=NEW.late_party_obligation_projection_id AND p.organization_id=NEW.organization_id AND p.owner_id=NEW.owner_id
 AND p.observation_id=NEW.late_existing_event_observation_id AND p.core_projection_id=NEW.late_existing_core_projection_id AND p.scope_blockers=0 AND p.unresolved_count=0 AND p.reconciled_count+p.no_recorded_obligation_count=p.party_count)
 THEN RAISE EXCEPTION 'FISCAL_LATE_PARTY_RECEIPT_BINDING_REQUIRED'; END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_party_receipt_binding_guard() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_late_party_receipt_binding_guard BEFORE INSERT ON private.fiscal_prospective_receipt FOR EACH ROW EXECUTE FUNCTION private.fiscal_late_party_receipt_binding_guard();
COMMIT;
