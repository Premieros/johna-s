-- Read only: display recorded final day closings in the branch treasury.
-- Keep the ledger, existing reconciliation API, transfers and postings unchanged.
CREATE OR REPLACE FUNCTION public.get_branch_treasury_final_closes(p_branch_id uuid, p_limit integer DEFAULT 60)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_rows jsonb;
  v_totals jsonb;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'AUTH_REQUIRED');
  END IF;
  IF p_branch_id IS NULL OR NOT public.user_may_access_branch(p_branch_id) THEN
    RETURN jsonb_build_object('success', false, 'error', 'BRANCH_MISMATCH');
  END IF;
  IF NOT (public.can_permission('accounts.view') OR public.can_permission('reports.view') OR public.is_pos_admin()) THEN
    RETURN jsonb_build_object('success', false, 'error', 'NOT_ALLOWED');
  END IF;
  IF NOT public.can_permission('history.unlimited') THEN
    RETURN jsonb_build_object('success', false, 'error', 'HISTORY_PERMISSION_DENIED');
  END IF;

  WITH closed AS (
    SELECT DISTINCT ON (dc.business_date) dc.id AS daily_close_id, dc.business_date,
      COALESCE(dc.closed_at, dc.created_at) AS closed_at, dc.report_snapshot AS snapshot
    FROM public.daily_closes dc
    WHERE dc.branch_id = p_branch_id AND dc.status = 'closed'
    ORDER BY dc.business_date DESC, COALESCE(dc.closed_at, dc.created_at) DESC, dc.id DESC
  ), amounts AS (
    SELECT c.daily_close_id, c.business_date, c.closed_at,
      CASE WHEN jsonb_typeof(c.snapshot->'net_sales')='number' THEN round((c.snapshot->>'net_sales')::numeric,2) END AS net_sales,
      CASE WHEN jsonb_typeof(c.snapshot->'cash_purchases')='number' THEN round((c.snapshot->>'cash_purchases')::numeric,2) END AS cash_purchases,
      CASE WHEN jsonb_typeof(c.snapshot->'cash_expenses')='number' THEN round((c.snapshot->>'cash_expenses')::numeric,2) END AS cash_expenses,
      CASE WHEN jsonb_typeof(c.snapshot->'cash_after_outflows')='number' THEN round((c.snapshot->>'cash_after_outflows')::numeric,2) END AS cash_after_outflows,
      CASE WHEN jsonb_typeof(c.snapshot->'payment_methods')='array' THEN
        (SELECT CASE WHEN count(*) FILTER (WHERE jsonb_typeof(p->'sales_total') IS DISTINCT FROM 'number') > 0 THEN NULL
          ELSE round(COALESCE(sum(CASE WHEN jsonb_typeof(p->'sales_total')='number' THEN (p->>'sales_total')::numeric END),0),2) END
         FROM jsonb_array_elements(c.snapshot->'payment_methods') p WHERE p->>'method'='card')
      END AS card
    FROM closed c
  ), branch_accounts AS (
    SELECT id FROM public.treasury_accounts WHERE scope='branch' AND branch_id=p_branch_id
  ), transfers AS (
    SELECT tx.id, tx.created_at, tx.amount, tx.reference_number, tx.transaction_type,tx.reference_type,
      CASE WHEN tx.transaction_type='transfer' OR tx.reference_type IS NULL THEN true
        WHEN tx.reference_type='supplier_payment' THEN
          EXISTS (SELECT 1 FROM public.supplier_payments sp
                   WHERE sp.id=tx.reference_id AND sp.treasury_transaction_id=tx.id
                     AND EXISTS (SELECT 1 FROM public.supplier_payment_allocations a WHERE a.supplier_payment_id=sp.id))
          AND NOT EXISTS (
            SELECT 1 FROM public.supplier_payment_allocations a
            JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(matched.snapshot->'cash_purchase_details')='array'
              THEN matched.snapshot->'cash_purchase_details' ELSE '[]'::jsonb END) item ON item->>'purchase_id'=a.purchase_id::text
            WHERE a.supplier_payment_id=tx.reference_id)
          AND (matched.business_date IS NULL OR jsonb_typeof(matched.snapshot->'cash_purchase_details')='array')
        ELSE false END AS effect_verified,
      CASE WHEN fa.id IS NULL THEN NULL WHEN fa.scope='organization' THEN 'main' WHEN fa.branch_id=p_branch_id THEN 'branch' ELSE 'other_branch' END AS from_scope,
      CASE WHEN ta.id IS NULL THEN NULL WHEN ta.scope='organization' THEN 'main' WHEN ta.branch_id=p_branch_id THEN 'branch' ELSE 'other_branch' END AS to_scope,
      fa.account_type AS from_type, ta.account_type AS to_type,
      (CASE WHEN fa.scope='branch' AND fa.branch_id=p_branch_id AND fa.account_type='cash' THEN -tx.amount ELSE 0 END
       + CASE WHEN ta.scope='branch' AND ta.branch_id=p_branch_id AND ta.account_type='cash' THEN tx.amount ELSE 0 END)::numeric AS cash_effect,
      (CASE WHEN fa.scope='branch' AND fa.branch_id=p_branch_id AND fa.account_type='bank' THEN -tx.amount ELSE 0 END
       + CASE WHEN ta.scope='branch' AND ta.branch_id=p_branch_id AND ta.account_type='bank' THEN tx.amount ELSE 0 END)::numeric AS bank_effect,
      COALESCE(matched.business_date, active.business_date,
        private.max_reachable_business_state_date(p_branch_id,tx.created_at)) AS business_date,
      CASE WHEN matched.business_date IS NOT NULL THEN 'closed_window'
        WHEN active.business_date IS NOT NULL THEN 'active_window' ELSE 'configured' END AS date_source
    FROM public.treasury_transactions tx
    LEFT JOIN public.treasury_accounts fa ON fa.id=tx.from_account_id
    LEFT JOIN public.treasury_accounts ta ON ta.id=tx.to_account_id
    LEFT JOIN LATERAL (
      SELECT c.business_date,c.snapshot FROM closed c WHERE
        tx.created_at>=NULLIF(c.snapshot->>'window_start','')::timestamptz
        AND tx.created_at<=NULLIF(c.snapshot->>'window_end','')::timestamptz
      ORDER BY c.business_date LIMIT 1
    ) matched ON true
    LEFT JOIN LATERAL (
      SELECT st.business_date FROM public.business_day_state st
      WHERE st.branch_id=p_branch_id AND st.started_at<=tx.created_at
    ) active ON matched.business_date IS NULL
    WHERE tx.transaction_type IN ('transfer','deposit','withdrawal') AND
      (tx.from_account_id IN (SELECT id FROM branch_accounts) OR tx.to_account_id IN (SELECT id FROM branch_accounts))
  ), events AS (
    SELECT a.daily_close_id AS id,a.business_date,a.closed_at AS event_at,0 AS kind_order,
      'close'::text AS kind,a.net_sales,a.cash_purchases,a.cash_expenses,a.cash_after_outflows,a.card,
      a.cash_after_outflows AS cash_effect,a.card AS bank_effect,
      NULL::numeric AS transfer_amount,NULL::text AS reference_number,NULL::text AS from_scope,NULL::text AS to_scope,
      NULL::text AS from_type,NULL::text AS to_type,'closed_window'::text AS date_source, true AS effect_verified
    FROM amounts a
    UNION ALL
    SELECT t.id,t.business_date,t.created_at,1,CASE WHEN t.reference_type='supplier_payment' THEN 'supplier_payment' ELSE t.transaction_type END,NULL,NULL,NULL,NULL,NULL,
      CASE WHEN t.effect_verified THEN t.cash_effect END,CASE WHEN t.effect_verified THEN t.bank_effect END,t.amount,t.reference_number,t.from_scope,t.to_scope,t.from_type,t.to_type,t.date_source,t.effect_verified
    FROM transfers t
  ), running AS (
    SELECT e.*,
      CASE WHEN count(*) FILTER (WHERE e.cash_effect IS NULL) OVER prior_events = 0 THEN COALESCE(sum(e.cash_effect) OVER prior_events,0) END AS cash_opening,
      CASE WHEN count(*) FILTER (WHERE e.cash_effect IS NULL) OVER through_event = 0 THEN sum(e.cash_effect) OVER through_event END AS cash_closing,
      CASE WHEN count(*) FILTER (WHERE e.bank_effect IS NULL) OVER prior_events = 0 THEN COALESCE(sum(e.bank_effect) OVER prior_events,0) END AS bank_opening,
      CASE WHEN count(*) FILTER (WHERE e.bank_effect IS NULL) OVER through_event = 0 THEN sum(e.bank_effect) OVER through_event END AS bank_closing
    FROM events e
    WINDOW prior_events AS (ORDER BY e.business_date,e.kind_order,e.event_at,e.id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),
      through_event AS (ORDER BY e.business_date,e.kind_order,e.event_at,e.id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
  ), limited AS (
    SELECT * FROM running ORDER BY business_date DESC,kind_order DESC,event_at DESC,id DESC
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit,60),365))
  ), totals AS (
    SELECT jsonb_build_object('count',count(*) FILTER(WHERE kind='close'),'movement_count',count(*) FILTER(WHERE kind<>'close'),
      'first_day',min(business_date),'last_day',max(business_date),
      'cash',CASE WHEN count(*)=count(cash_effect) AND count(*)>0 THEN sum(cash_effect) END,
      'bank',CASE WHEN count(*)=count(bank_effect) AND count(*)>0 THEN sum(bank_effect) END,
      'card',CASE WHEN count(*) FILTER(WHERE kind='close')=count(card) AND count(card)>0 THEN sum(card) END) AS total
    FROM events
  )
  SELECT COALESCE((SELECT jsonb_agg(jsonb_build_object(
    'id',c.id,'kind',c.kind,'daily_close_id',CASE WHEN c.kind='close' THEN c.id END,
    'business_date',c.business_date,'closed_at',c.event_at,'net_sales',c.net_sales,
    'cash_purchases',c.cash_purchases,'cash_expenses',c.cash_expenses,'cash_after_outflows',c.cash_after_outflows,'card',c.card,
    'cash_opening',c.cash_opening,'cash_closing',c.cash_closing,'bank_opening',c.bank_opening,'bank_closing',c.bank_closing,
    'cash_effect',c.cash_effect,'bank_effect',c.bank_effect,'transfer_amount',c.transfer_amount,'reference_number',c.reference_number,
    'from_scope',c.from_scope,'to_scope',c.to_scope,'from_type',c.from_type,'to_type',c.to_type,'date_source',c.date_source,'effect_verified',c.effect_verified
  ) ORDER BY c.business_date DESC,c.kind_order DESC,c.event_at DESC,c.id DESC) FROM limited c),'[]'::jsonb), totals.total
  INTO v_rows,v_totals FROM totals;
  RETURN jsonb_build_object('success', true, 'branch_id', p_branch_id, 'rows', v_rows, 'totals',v_totals);
END;
$function$;
REVOKE ALL ON FUNCTION public.get_branch_treasury_final_closes(uuid, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_branch_treasury_final_closes(uuid, integer) TO authenticated;

-- The treasury report opens the exact recorded close, not the normalizer that
-- may reconcile historical expenses based on later edits. Preserve both the
-- treasury and full shift-report permissions, without changing other reports.
CREATE OR REPLACE FUNCTION public.get_branch_treasury_final_close_report(p_branch_id uuid,p_close_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public','pg_temp'
AS $function$
DECLARE v_close public.daily_closes%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL THEN RETURN jsonb_build_object('success',false,'error','AUTH_REQUIRED'); END IF;
  IF p_branch_id IS NULL OR NOT public.user_may_access_branch(p_branch_id) THEN
    RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH');
  END IF;
  IF NOT (public.can_permission('accounts.view') OR public.can_permission('reports.view') OR public.is_pos_admin())
     OR NOT (public.is_pos_admin() OR public.can_permission('shifts.day_close') OR public.can_permission('shifts.report.shift')) THEN
    RETURN jsonb_build_object('success',false,'error','NOT_ALLOWED');
  END IF;
  IF NOT public.can_permission('history.unlimited') THEN
    RETURN jsonb_build_object('success',false,'error','HISTORY_PERMISSION_DENIED');
  END IF;
  SELECT * INTO v_close FROM public.daily_closes
  WHERE id=p_close_id AND branch_id=p_branch_id AND status='closed';
  IF NOT FOUND OR v_close.report_snapshot IS NULL OR v_close.report_snapshot='{}'::jsonb
     OR v_close.report_snapshot->>'success' IS DISTINCT FROM 'true' THEN
    RETURN jsonb_build_object('success',false,'error','FINAL_CLOSE_NOT_AVAILABLE');
  END IF;
  RETURN v_close.report_snapshot || jsonb_build_object(
    'branch_id',v_close.branch_id,'business_date',v_close.business_date,
    'daily_close_status','closed','snapshot',true,'active_business_day',false);
END;
$function$;
REVOKE ALL ON FUNCTION public.get_branch_treasury_final_close_report(uuid,uuid) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.get_branch_treasury_final_close_report(uuid,uuid) TO authenticated;
