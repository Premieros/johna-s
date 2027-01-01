-- Restrictive receipt-aware direct authenticated source-write fence.
-- Existing canonical definer writers retain their prior ACL and dated
-- admission checks; ordinary no-receipt behavior remains under existing RLS.
-- Not a service-role or arbitrary external writer completeness claim.
BEGIN;
CREATE FUNCTION private.fiscal_direct_org_source_guard(p_org uuid,p_branch uuid DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF p_org IS NULL THEN RETURN; END IF;
 -- Organization lock matches the confirmation order; NOWAIT avoids
 -- waiting behind an in-flight owner boundary or inverted child lock.
 PERFORM 1 FROM public.organizations WHERE id=p_org FOR KEY SHARE NOWAIT;
 IF p_branch IS NOT NULL THEN
  PERFORM 1 FROM private.fiscal_period_registry WHERE organization_id=p_org AND branch_id=p_branch FOR SHARE NOWAIT;
 END IF;
 IF EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=p_org)
 THEN RAISE EXCEPTION 'FISCAL_DIRECT_WRITE_REQUIRES_DATED_RPC'; END IF;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_direct_org_source_guard(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.fiscal_direct_source_write_allowed(p_branch uuid)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE v_org uuid;
BEGIN
 IF auth.uid() IS NULL THEN RETURN false; END IF;
 IF p_branch IS NULL THEN
  -- Preserve no-receipt legacy null coordinates; never use an unscoped
  -- write to evade an accessible receipt boundary.
  IF EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt r JOIN public.branches b ON b.organization_id=r.organization_id WHERE public.user_may_access_branch(b.id))
  THEN RAISE EXCEPTION 'FISCAL_DIRECT_WRITE_REQUIRES_DATED_RPC'; END IF;
  RETURN true;
 END IF;
 IF NOT public.user_may_access_branch(p_branch) THEN RETURN false; END IF;
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch;
 IF NOT FOUND THEN RETURN false; END IF;
 PERFORM private.fiscal_direct_org_source_guard(v_org,p_branch);
 RETURN true;
EXCEPTION WHEN lock_not_available THEN RAISE EXCEPTION 'FISCAL_DIRECT_WRITE_SCOPE_BUSY';
END; $$;
CREATE FUNCTION public.fiscal_direct_transfer_write_allowed(p_from uuid,p_to uuid)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
BEGIN
 IF auth.uid() IS NULL OR p_from IS NULL OR p_to IS NULL THEN RETURN false; END IF;
 IF NOT public.user_may_access_branch(p_from) OR NOT public.user_may_access_branch(p_to) THEN RETURN false; END IF;
 IF p_from=p_to THEN RETURN public.fiscal_direct_source_write_allowed(p_from); END IF;
 IF p_from<p_to THEN RETURN public.fiscal_direct_source_write_allowed(p_from) AND public.fiscal_direct_source_write_allowed(p_to); END IF;
 RETURN public.fiscal_direct_source_write_allowed(p_to) AND public.fiscal_direct_source_write_allowed(p_from);
END; $$;
CREATE FUNCTION public.fiscal_direct_child_write_allowed(p_kind text,p_parent uuid)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE a uuid;b uuid;
BEGIN
 IF auth.uid() IS NULL OR p_parent IS NULL THEN RETURN false; END IF;
 CASE p_kind
 WHEN 'sale' THEN SELECT branch_id INTO a FROM public.sales WHERE id=p_parent;
 WHEN 'purchase' THEN SELECT branch_id INTO a FROM public.purchases WHERE id=p_parent;
 WHEN 'shift' THEN SELECT branch_id INTO a FROM public.shifts WHERE id=p_parent;
 WHEN 'order' THEN SELECT branch_id INTO a FROM public.orders WHERE id=p_parent;
 WHEN 'transfer' THEN SELECT branch_id,COALESCE(to_branch_id,branch_id) INTO a,b FROM public.warehouse_transfers WHERE id=p_parent;
 WHEN 'stock_count' THEN SELECT branch_id INTO a FROM public.stock_counts WHERE id=p_parent;
 WHEN 'journal' THEN SELECT branch_id INTO a FROM public.journal_entries WHERE id=p_parent;
 WHEN 'bank_reconciliation' THEN SELECT branch_id INTO a FROM public.bank_reconciliations WHERE id=p_parent;
 WHEN 'purchase_request' THEN SELECT branch_id INTO a FROM public.purchase_requests WHERE id=p_parent;
 WHEN 'quotation' THEN SELECT branch_id INTO a FROM public.supplier_quotations WHERE id=p_parent;
 WHEN 'purchase_receipt' THEN SELECT branch_id INTO a FROM public.purchase_receipts WHERE id=p_parent;
 WHEN 'rfq' THEN SELECT branch_id INTO a FROM public.rfqs WHERE id=p_parent;
 ELSE RETURN false;
 END CASE;
 IF NOT FOUND OR a IS NULL THEN RETURN false; END IF;
 IF NOT public.user_may_access_branch(a) OR (b IS NOT NULL AND NOT public.user_may_access_branch(b)) THEN RETURN false; END IF;
 IF b IS NOT NULL AND b<a THEN RETURN public.fiscal_direct_source_write_allowed(b) AND public.fiscal_direct_source_write_allowed(a); END IF;
 RETURN public.fiscal_direct_source_write_allowed(a) AND (b IS NULL OR b=a OR public.fiscal_direct_source_write_allowed(b));
END; $$;
CREATE FUNCTION public.fiscal_direct_treasury_write_allowed(p_branch uuid,p_org uuid,p_from uuid,p_to uuid)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE v_org uuid;v_branch uuid;v_orgs uuid[];v_branches uuid[];
BEGIN
 IF auth.uid() IS NULL THEN RETURN false; END IF;
 IF p_branch IS NOT NULL AND NOT public.user_may_access_branch(p_branch) THEN RETURN false; END IF;
 SELECT ARRAY(SELECT DISTINCT x FROM (
  SELECT p_org x UNION SELECT organization_id FROM public.treasury_accounts WHERE id=ANY(ARRAY[p_from,p_to])
  UNION SELECT organization_id FROM public.branches WHERE id=p_branch) q WHERE x IS NOT NULL ORDER BY x) INTO v_orgs;
 SELECT ARRAY(SELECT DISTINCT x FROM (
  SELECT p_branch x UNION SELECT branch_id FROM public.treasury_accounts WHERE id=ANY(ARRAY[p_from,p_to])) q WHERE x IS NOT NULL ORDER BY x) INTO v_branches;
 FOREACH v_org IN ARRAY v_orgs LOOP
  IF NOT (public.is_pos_admin() OR public.user_can_access_organization(v_org)) THEN RETURN false; END IF;
 END LOOP;
 FOREACH v_branch IN ARRAY v_branches LOOP
  IF NOT public.user_may_access_branch(v_branch) THEN RETURN false; END IF;
 END LOOP;
 FOREACH v_org IN ARRAY v_orgs LOOP
  PERFORM private.fiscal_direct_org_source_guard(v_org,NULL);
 END LOOP;
 FOREACH v_branch IN ARRAY v_branches LOOP
  IF NOT public.fiscal_direct_source_write_allowed(v_branch) THEN RETURN false; END IF;
 END LOOP;
 IF p_branch IS NULL AND p_org IS NULL AND p_from IS NULL AND p_to IS NULL THEN RETURN public.fiscal_direct_source_write_allowed(NULL); END IF;
 RETURN true;
EXCEPTION WHEN lock_not_available THEN RAISE EXCEPTION 'FISCAL_DIRECT_WRITE_SCOPE_BUSY';
END; $$;
REVOKE ALL ON FUNCTION public.fiscal_direct_source_write_allowed(uuid),public.fiscal_direct_transfer_write_allowed(uuid,uuid),public.fiscal_direct_child_write_allowed(text,uuid),public.fiscal_direct_treasury_write_allowed(uuid,uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.fiscal_direct_source_write_allowed(uuid),public.fiscal_direct_transfer_write_allowed(uuid,uuid),public.fiscal_direct_child_write_allowed(text,uuid),public.fiscal_direct_treasury_write_allowed(uuid,uuid,uuid,uuid) TO authenticated;

CREATE TABLE private.fiscal_direct_rls_coverage(
 table_name text PRIMARY KEY,scope_kind text NOT NULL,
 checked_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE private.fiscal_direct_rls_coverage ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_direct_rls_coverage FROM PUBLIC,anon,authenticated,service_role;
DO $rls$
DECLARE x record;rel oid;expr text;col text;
BEGIN
 FOR x IN SELECT * FROM (VALUES
  ('sales','branch','branch_id',NULL),('sale_payments','branch','branch_id',NULL),
  ('purchases','branch','branch_id',NULL),('expenses','branch','branch_id',NULL),
  ('shifts','branch','branch_id',NULL),('orders','branch','branch_id',NULL),
  ('inventory','branch','branch_id',NULL),('inventory_batches','branch','branch_id',NULL),
  ('inventory_ledger','branch','branch_id',NULL),('stock_transactions','branch','branch_id',NULL),
  ('inventory_movements','branch','branch_id',NULL),('raw_material_movements','branch','branch_id',NULL),('raw_material_inventory','branch','branch_id',NULL),
  ('raw_material_batches','branch','branch_id',NULL),('inventory_unit_batches','branch','branch_id',NULL),
  ('inventory_unit_productions','branch','branch_id',NULL),('production_orders','branch','branch_id',NULL),('production_waste','branch','branch_id',NULL),
  ('waste_entries','branch','branch_id',NULL),('journal_entries','branch','branch_id',NULL),
  ('customer_payments','branch','branch_id',NULL),('supplier_payments','branch','branch_id',NULL),
  ('supplier_opening_balances','branch','branch_id',NULL),('employee_receivable_entries','branch','branch_id',NULL),
  ('bank_reconciliations','branch','branch_id',NULL),('purchase_receipts','branch','branch_id',NULL),
  ('purchase_requests','branch','branch_id',NULL),('supplier_quotations','branch','branch_id',NULL),('stock_counts','branch','branch_id',NULL),('rfqs','branch','branch_id',NULL),
  ('treasury_accounts','treasury_account','branch_id','organization_id'),('daily_closes','branch','branch_id',NULL),('chart_of_accounts','branch','branch_id',NULL),('account_mappings','branch','branch_id',NULL),
  ('warehouse_transfers','transfer_header','branch_id','to_branch_id'),
  ('treasury_transactions','treasury','branch_id','organization_id'),
  ('sale_items','sale','sale_id',NULL),('purchase_items','purchase','purchase_id',NULL),
  ('shift_operations','shift','shift_id',NULL),('order_items','order','order_id',NULL),
  ('warehouse_transfer_items','transfer','transfer_id',NULL),('stock_count_items','stock_count','stock_count_id',NULL),
  ('journal_entry_lines','journal','journal_entry_id',NULL),('bank_statement_lines','bank_reconciliation','reconciliation_id',NULL),
  ('purchase_request_items','purchase_request','request_id',NULL),('purchase_receipt_items','purchase_receipt','receipt_id',NULL),
  ('rfq_items','rfq','rfq_id',NULL),('supplier_quotation_items','quotation','quotation_id',NULL)
 ) t(table_name,scope_kind,column_name,second_column) LOOP
  rel:=to_regclass(format('public.%I',x.table_name));
  IF rel IS NULL OR NOT EXISTS(SELECT 1 FROM pg_class c WHERE c.oid=rel AND c.relrowsecurity AND c.relkind IN('r','p'))
  OR NOT EXISTS(SELECT 1 FROM pg_attribute a WHERE a.attrelid=rel AND a.attname=x.column_name AND a.attnum>0 AND NOT a.attisdropped)
  OR (x.second_column IS NOT NULL AND NOT EXISTS(SELECT 1 FROM pg_attribute a WHERE a.attrelid=rel AND a.attname=x.second_column AND a.attnum>0 AND NOT a.attisdropped))
  THEN RAISE EXCEPTION 'FISCAL_DIRECT_RLS_SOURCE_DRIFT: %',x.table_name; END IF;
  IF x.scope_kind='branch' THEN expr:=format('public.fiscal_direct_source_write_allowed(%I)',x.column_name);
  ELSIF x.scope_kind='transfer_header' THEN expr:='public.fiscal_direct_transfer_write_allowed(branch_id,COALESCE(to_branch_id,branch_id))';
  ELSIF x.scope_kind='treasury_account' THEN expr:='public.fiscal_direct_treasury_write_allowed(branch_id,organization_id,NULL,NULL)';
  ELSIF x.scope_kind='treasury' THEN expr:='public.fiscal_direct_treasury_write_allowed(branch_id,organization_id,from_account_id,to_account_id)';
  ELSE expr:=format('public.fiscal_direct_child_write_allowed(%L,%I)',x.scope_kind,x.column_name); END IF;
  EXECUTE format('CREATE POLICY fiscal_direct_source_insert ON public.%I AS RESTRICTIVE FOR INSERT TO authenticated WITH CHECK (%s)',x.table_name,expr);
  EXECUTE format('CREATE POLICY fiscal_direct_source_update ON public.%I AS RESTRICTIVE FOR UPDATE TO authenticated USING (%s) WITH CHECK (%s)',x.table_name,expr,expr);
  EXECUTE format('CREATE POLICY fiscal_direct_source_delete ON public.%I AS RESTRICTIVE FOR DELETE TO authenticated USING (%s)',x.table_name,expr);
  INSERT INTO private.fiscal_direct_rls_coverage(table_name,scope_kind) VALUES(x.table_name,x.scope_kind);
 END LOOP;
END $rls$;
COMMIT;
