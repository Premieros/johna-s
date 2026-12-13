-- Row-bound display names only. No changes to users RLS or transaction data.
-- Explicitly mirror the canonical SELECT policies (including restrictive financial
-- history policies) and require the corresponding page permission and branch scope.
CREATE OR REPLACE FUNCTION public.get_movement_actor_labels(p_source text, p_ids text[])
RETURNS TABLE(row_id text, actors jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO public, pg_temp
AS $function$
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (SELECT 1 FROM public.users WHERE id=auth.uid() AND is_active) THEN RETURN; END IF;
  IF p_ids IS NULL OR cardinality(p_ids)=0 OR cardinality(p_ids)>100 THEN RETURN; END IF;
  IF p_source='inventory_ledger' THEN
    IF EXISTS (SELECT 1 FROM unnest(p_ids) AS v(id) WHERE id IS NULL OR id !~ '^[0-9]{1,18}$') THEN RETURN; END IF;
  ELSE
    IF EXISTS (SELECT 1 FROM unnest(p_ids) AS v(id) WHERE id IS NULL OR id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') THEN RETURN; END IF;
  END IF;
  CASE p_source
    WHEN 'expenses' THEN
      IF NOT public.can_permission('expenses.view') THEN RETURN; END IF;
      RETURN QUERY
      SELECT r.id::text, jsonb_build_object('created_by', COALESCE(NULLIF(btrim(u0.full_name),''),NULLIF(btrim(u0.username),'')),
               'voided_by', COALESCE(NULLIF(btrim(u1.full_name),''),NULLIF(btrim(u1.username),'')))
      FROM (SELECT id, created_by, voided_by FROM public.expenses
            WHERE id = ANY(p_ids::uuid[])
              AND public.user_may_access_branch(branch_id)
              AND (((is_pos_admin() OR (branch_id = get_branch_id()) OR (can_permission('expenses.view'::text) AND user_may_access_branch(branch_id)))))
              AND (private.financial_row_visible(id, branch_id, created_at))) r
      LEFT JOIN public.users u0 ON u0.id = r.created_by
      LEFT JOIN public.users u1 ON u1.id = r.voided_by;
    WHEN 'sales' THEN
      IF NOT public.can_permission('sales.view') THEN RETURN; END IF;
      RETURN QUERY
      SELECT r.id::text, jsonb_build_object('cashier_id', COALESCE(NULLIF(btrim(u0.full_name),''),NULLIF(btrim(u0.username),'')),
               'salesperson_id', COALESCE(NULLIF(btrim(u1.full_name),''),NULLIF(btrim(u1.username),'')),
               'archived_by', COALESCE(NULLIF(btrim(u2.full_name),''),NULLIF(btrim(u2.username),'')))
      FROM (SELECT id, cashier_id, salesperson_id, archived_by FROM public.sales
            WHERE id = ANY(p_ids::uuid[])
              AND public.user_may_access_branch(branch_id)
              AND (((( SELECT is_platform_admin() AS is_platform_admin) OR (( SELECT can_permission('sales.view'::text) AS can_permission) AND (( SELECT is_pos_admin() AS is_pos_admin) OR user_may_access_branch(branch_id))))))
              AND ((( SELECT can_permission('history.unlimited'::text) AS can_permission) OR (created_at >= history_date_start((history_business_date() - (GREATEST(COALESCE(( SELECT l.recent_days
   FROM private.get_financial_visibility_limits(sales.branch_id) l(recent_days, historical_percent)
 LIMIT 1), 7), 1) - 1)))) OR ((((('x'::text || substr(md5((((branch_id)::text || ':'::text) || (id)::text)), 1, 8)))::bit(32))::bigint % (100)::bigint) < ( SELECT LEAST(GREATEST(COALESCE(l.historical_percent, 30), 0), 100) AS "least"
   FROM private.get_financial_visibility_limits(sales.branch_id) l(recent_days, historical_percent)
 LIMIT 1))))
              AND (((id IS NOT NULL) AND (branch_id IS NOT NULL) AND (created_at IS NOT NULL) AND (( SELECT is_pos_admin() AS is_pos_admin) OR user_may_access_branch(branch_id)) AND (( SELECT can_permission('history.unlimited'::text) AS can_permission) OR (created_at >= ( SELECT history_date_start((history_business_date() - (GREATEST(COALESCE(( SELECT l.recent_days
           FROM private.get_financial_visibility_limits() l(recent_days, historical_percent)
         LIMIT 1), 7), 1) - 1))) AS history_date_start)) OR ((((('x'::text || substr(md5((((branch_id)::text || ':'::text) || (id)::text)), 1, 8)))::bit(32))::bigint % (100)::bigint) < ( SELECT LEAST(GREATEST(COALESCE(( SELECT l.historical_percent
           FROM private.get_financial_visibility_limits() l(recent_days, historical_percent)
         LIMIT 1), 30), 0), 100) AS "least")))))) r
      LEFT JOIN public.users u0 ON u0.id = r.cashier_id
      LEFT JOIN public.users u1 ON u1.id = r.salesperson_id
      LEFT JOIN public.users u2 ON u2.id = r.archived_by;
    WHEN 'purchases' THEN
      IF NOT public.can_permission('purchases.view') THEN RETURN; END IF;
      RETURN QUERY
      SELECT r.id::text, jsonb_build_object('buyer_id', COALESCE(NULLIF(btrim(u0.full_name),''),NULLIF(btrim(u0.username),'')),
               'approved_by', COALESCE(NULLIF(btrim(u1.full_name),''),NULLIF(btrim(u1.username),'')))
      FROM (SELECT id, buyer_id, approved_by FROM public.purchases
            WHERE id = ANY(p_ids::uuid[])
              AND public.user_may_access_branch(branch_id)
              AND ((user_may_access_branch(branch_id)))
              AND (private.financial_row_visible(id, branch_id, created_at))) r
      LEFT JOIN public.users u0 ON u0.id = r.buyer_id
      LEFT JOIN public.users u1 ON u1.id = r.approved_by;
    WHEN 'treasury_transactions' THEN
      IF NOT public.can_permission('accounts.view') THEN RETURN; END IF;
      RETURN QUERY
      SELECT r.id::text, jsonb_build_object('created_by', COALESCE(NULLIF(btrim(u0.full_name),''),NULLIF(btrim(u0.username),'')))
      FROM (SELECT id, created_by FROM public.treasury_transactions
            WHERE id = ANY(p_ids::uuid[])
              AND public.user_may_access_branch(branch_id)
              AND (((user_may_access_branch(branch_id) OR (EXISTS ( SELECT 1
   FROM treasury_accounts ta
  WHERE ((ta.id = treasury_transactions.from_account_id) AND user_may_access_branch(ta.branch_id)))) OR (EXISTS ( SELECT 1
   FROM treasury_accounts ta
  WHERE ((ta.id = treasury_transactions.to_account_id) AND user_may_access_branch(ta.branch_id)))))))
              AND (private.financial_row_visible(id, branch_id, created_at))) r
      LEFT JOIN public.users u0 ON u0.id = r.created_by;
    WHEN 'customer_payments' THEN
      IF NOT public.can_permission('accounts.view') THEN RETURN; END IF;
      RETURN QUERY
      SELECT r.id::text, jsonb_build_object('created_by', COALESCE(NULLIF(btrim(u0.full_name),''),NULLIF(btrim(u0.username),'')))
      FROM (SELECT id, created_by FROM public.customer_payments
            WHERE id = ANY(p_ids::uuid[])
              AND public.user_may_access_branch(branch_id)
              AND ((user_may_access_branch(branch_id)))
              AND (
CASE
    WHEN (sale_id IS NOT NULL) THEN private.sale_read_visible_by_id(sale_id)
    ELSE private.financial_row_visible(id, branch_id, created_at)
END)) r
      LEFT JOIN public.users u0 ON u0.id = r.created_by;
    WHEN 'supplier_payments' THEN
      IF NOT public.can_permission('accounts.view') THEN RETURN; END IF;
      RETURN QUERY
      SELECT r.id::text, jsonb_build_object('created_by', COALESCE(NULLIF(btrim(u0.full_name),''),NULLIF(btrim(u0.username),'')))
      FROM (SELECT id, created_by FROM public.supplier_payments
            WHERE id = ANY(p_ids::uuid[])
              AND public.user_may_access_branch(branch_id)
              AND ((user_may_access_branch(branch_id)))
              AND (
CASE
    WHEN (purchase_id IS NOT NULL) THEN private.purchase_read_visible_by_id(purchase_id)
    ELSE private.financial_row_visible(id, branch_id, created_at)
END)) r
      LEFT JOIN public.users u0 ON u0.id = r.created_by;
    WHEN 'warehouse_transfers' THEN
      IF NOT public.can_permission('inventory.view') THEN RETURN; END IF;
      RETURN QUERY
      SELECT r.id::text, jsonb_build_object('requested_by', COALESCE(NULLIF(btrim(u0.full_name),''),NULLIF(btrim(u0.username),'')),
               'approved_by', COALESCE(NULLIF(btrim(u1.full_name),''),NULLIF(btrim(u1.username),'')))
      FROM (SELECT id, requested_by, approved_by FROM public.warehouse_transfers
            WHERE id = ANY(p_ids::uuid[])
              AND (public.user_may_access_branch(branch_id) OR (to_branch_id IS NOT NULL AND public.user_may_access_branch(to_branch_id)))
              AND (((user_may_access_branch(branch_id) OR ((to_branch_id IS NOT NULL) AND user_may_access_branch(to_branch_id)))))) r
      LEFT JOIN public.users u0 ON u0.id = r.requested_by
      LEFT JOIN public.users u1 ON u1.id = r.approved_by;
    WHEN 'stock_counts' THEN
      IF NOT public.can_permission('inventory.view') THEN RETURN; END IF;
      RETURN QUERY
      SELECT r.id::text, jsonb_build_object('created_by', COALESCE(NULLIF(btrim(u0.full_name),''),NULLIF(btrim(u0.username),'')),
               'submitted_by', COALESCE(NULLIF(btrim(u1.full_name),''),NULLIF(btrim(u1.username),'')),
               'approved_by', COALESCE(NULLIF(btrim(u2.full_name),''),NULLIF(btrim(u2.username),'')))
      FROM (SELECT id, created_by, submitted_by, approved_by FROM public.stock_counts
            WHERE id = ANY(p_ids::uuid[])
              AND public.user_may_access_branch(branch_id)
              AND ((true))) r
      LEFT JOIN public.users u0 ON u0.id = r.created_by
      LEFT JOIN public.users u1 ON u1.id = r.submitted_by
      LEFT JOIN public.users u2 ON u2.id = r.approved_by;
    WHEN 'purchase_requests' THEN
      IF NOT public.can_permission('purchases.requests') THEN RETURN; END IF;
      RETURN QUERY
      SELECT r.id::text, jsonb_build_object('created_by', COALESCE(NULLIF(btrim(u0.full_name),''),NULLIF(btrim(u0.username),'')),
               'requested_by', COALESCE(NULLIF(btrim(u1.full_name),''),NULLIF(btrim(u1.username),'')),
               'approved_by', COALESCE(NULLIF(btrim(u2.full_name),''),NULLIF(btrim(u2.username),'')))
      FROM (SELECT id, created_by, requested_by, approved_by FROM public.purchase_requests
            WHERE id = ANY(p_ids::uuid[])
              AND public.user_may_access_branch(branch_id)
              AND (((is_pos_admin() OR user_may_access_branch(branch_id))))) r
      LEFT JOIN public.users u0 ON u0.id = r.created_by
      LEFT JOIN public.users u1 ON u1.id = r.requested_by
      LEFT JOIN public.users u2 ON u2.id = r.approved_by;
    WHEN 'rfqs' THEN
      IF NOT public.can_permission('purchases.rfq') THEN RETURN; END IF;
      RETURN QUERY
      SELECT r.id::text, jsonb_build_object('created_by', COALESCE(NULLIF(btrim(u0.full_name),''),NULLIF(btrim(u0.username),'')))
      FROM (SELECT id, created_by FROM public.rfqs
            WHERE id = ANY(p_ids::uuid[])
              AND public.user_may_access_branch(branch_id)
              AND (((is_pos_admin() OR user_may_access_branch(branch_id))) OR ((is_pos_admin() OR (can_permission('purchases.manage'::text) AND user_may_access_branch(branch_id)))))) r
      LEFT JOIN public.users u0 ON u0.id = r.created_by;
    WHEN 'waste_entries' THEN
      IF NOT public.can_permission('waste.view') THEN RETURN; END IF;
      RETURN QUERY
      SELECT r.id::text, jsonb_build_object('created_by', COALESCE(NULLIF(btrim(u0.full_name),''),NULLIF(btrim(u0.username),'')),
               'approved_by', COALESCE(NULLIF(btrim(u1.full_name),''),NULLIF(btrim(u1.username),'')))
      FROM (SELECT id, created_by, approved_by FROM public.waste_entries
            WHERE id = ANY(p_ids::uuid[])
              AND public.user_may_access_branch(branch_id)
              AND (((user_may_access_branch(branch_id) AND can_permission('waste.view'::text))))
              AND (private.financial_row_visible(id, branch_id, created_at))) r
      LEFT JOIN public.users u0 ON u0.id = r.created_by
      LEFT JOIN public.users u1 ON u1.id = r.approved_by;
    WHEN 'journal_entries' THEN
      IF NOT public.can_permission('accounts.view') THEN RETURN; END IF;
      RETURN QUERY
      SELECT r.id::text, jsonb_build_object('created_by', COALESCE(NULLIF(btrim(u0.full_name),''),NULLIF(btrim(u0.username),'')))
      FROM (SELECT id, created_by FROM public.journal_entries
            WHERE id = ANY(p_ids::uuid[])
              AND public.user_may_access_branch(branch_id)
              AND (((( SELECT is_pos_admin() AS is_pos_admin) OR user_may_access_branch(branch_id))))
              AND ((( SELECT is_pos_admin() AS is_pos_admin) OR private.financial_reference_visible(reference_type, reference_id, id, branch_id, created_at)))) r
      LEFT JOIN public.users u0 ON u0.id = r.created_by;
    WHEN 'inventory_ledger' THEN
      IF NOT public.can_permission('inventory.ledger.view') THEN RETURN; END IF;
      RETURN QUERY
      SELECT r.id::text, jsonb_build_object('created_by', COALESCE(NULLIF(btrim(u0.full_name),''),NULLIF(btrim(u0.username),'')))
      FROM (SELECT id, created_by FROM public.inventory_ledger
            WHERE id = ANY(p_ids::bigint[])
              AND public.user_may_access_branch(branch_id)
              AND (((( SELECT is_pos_admin() AS is_pos_admin) OR user_may_access_branch(branch_id))))
              AND (
CASE
    WHEN ((lower(COALESCE(reference_type, ''::text)) = ANY (ARRAY['sale'::text, 'refund'::text, 'sale_refund'::text, 'purchase'::text, 'purchase_return'::text, 'expense'::text, 'customer_payment'::text, 'supplier_payment'::text])) AND (reference_id IS NOT NULL)) THEN true
    ELSE (( SELECT can_permission('history.unlimited'::text) AS can_permission) OR (created_at >= history_date_start((history_business_date() - (GREATEST(COALESCE(( SELECT l.recent_days
       FROM private.get_financial_visibility_limits(inventory_ledger.branch_id) l(recent_days, historical_percent)
     LIMIT 1), 7), 1) - 1)))) OR ((((('x'::text || substr(md5((((branch_id)::text || ':'::text) || ((md5((id)::text))::uuid)::text)), 1, 8)))::bit(32))::bigint % (100)::bigint) < ( SELECT LEAST(GREATEST(COALESCE(l.historical_percent, 30), 0), 100) AS "least"
       FROM private.get_financial_visibility_limits(inventory_ledger.branch_id) l(recent_days, historical_percent)
     LIMIT 1)))
END)
              AND (
CASE
    WHEN ((lower(COALESCE(reference_type, ''::text)) = ANY (ARRAY['sale'::text, 'refund'::text, 'sale_refund'::text, 'purchase'::text, 'purchase_return'::text, 'expense'::text, 'customer_payment'::text, 'supplier_payment'::text])) AND (reference_id IS NOT NULL)) THEN private.financial_reference_visible(reference_type, reference_id, (md5((id)::text))::uuid, branch_id, created_at)
    ELSE ((id IS NOT NULL) AND (branch_id IS NOT NULL) AND (created_at IS NOT NULL) AND (( SELECT is_pos_admin() AS is_pos_admin) OR user_may_access_branch(branch_id)) AND (( SELECT can_permission('history.unlimited'::text) AS can_permission) OR (created_at >= ( SELECT history_date_start((history_business_date() - (GREATEST(COALESCE(( SELECT l.recent_days
               FROM private.get_financial_visibility_limits() l(recent_days, historical_percent)
             LIMIT 1), 7), 1) - 1))) AS history_date_start)) OR ((((('x'::text || substr(md5((((branch_id)::text || ':'::text) || ((md5((id)::text))::uuid)::text)), 1, 8)))::bit(32))::bigint % (100)::bigint) < ( SELECT LEAST(GREATEST(COALESCE(( SELECT l.historical_percent
               FROM private.get_financial_visibility_limits() l(recent_days, historical_percent)
             LIMIT 1), 30), 0), 100) AS "least"))))
END)) r
      LEFT JOIN public.users u0 ON u0.id = r.created_by;
    WHEN 'purchase_receipts' THEN
      IF NOT public.can_permission('purchases.receiving') THEN RETURN; END IF;
      RETURN QUERY
      SELECT r.id::text, jsonb_build_object('received_by', COALESCE(NULLIF(btrim(u0.full_name),''),NULLIF(btrim(u0.username),'')))
      FROM (SELECT id, received_by FROM public.purchase_receipts
            WHERE id = ANY(p_ids::uuid[])
              AND public.user_may_access_branch(branch_id)
              AND (((is_pos_admin() OR user_may_access_branch(branch_id))) OR ((is_pos_admin() OR (can_permission('purchases.manage'::text) AND user_may_access_branch(branch_id)))))) r
      LEFT JOIN public.users u0 ON u0.id = r.received_by;
    WHEN 'audit_log' THEN
      IF NOT public.can_permission('audit.view') THEN RETURN; END IF;
      RETURN QUERY
      SELECT r.id::text, jsonb_build_object('user_id', COALESCE(NULLIF(btrim(u0.full_name),''),NULLIF(btrim(u0.username),'')))
      FROM (SELECT id, user_id FROM public.audit_log
            WHERE id = ANY(p_ids::uuid[])
              AND public.user_may_access_branch(branch_id)
              AND ((user_may_access_branch(branch_id)))
              AND (private.financial_row_visible(id, branch_id, created_at))) r
      LEFT JOIN public.users u0 ON u0.id = r.user_id;
    WHEN 'shifts' THEN
      IF NOT public.can_permission('shifts.view') THEN RETURN; END IF;
      RETURN QUERY
      SELECT r.id::text, jsonb_build_object('cashier_id', COALESCE(NULLIF(btrim(u0.full_name),''),NULLIF(btrim(u0.username),'')))
      FROM (SELECT id, cashier_id FROM public.shifts
            WHERE id = ANY(p_ids::uuid[])
              AND public.user_may_access_branch(branch_id)
              AND ((user_may_access_branch(branch_id)))
              AND (((status = 'open'::text) OR private.financial_row_visible(id, branch_id, COALESCE(opened_at, created_at))))) r
      LEFT JOIN public.users u0 ON u0.id = r.cashier_id;
    ELSE RETURN;
  END CASE;
END;
$function$;
REVOKE ALL ON FUNCTION public.get_movement_actor_labels(text,text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_movement_actor_labels(text,text[]) TO authenticated;
