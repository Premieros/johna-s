-- Add only recorded original daily-close amount categories and all-source totals.
-- Existing history scope, transfer classification, calculation and original snapshots stay unchanged.
-- Separate supplier payments are not an independently recorded snapshot field; do not infer or deduct again.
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
      COALESCE(dc.closed_at, dc.created_at) AS closed_at, dc.created_at, dc.report_snapshot AS snapshot
    FROM public.daily_closes dc
    WHERE dc.branch_id = p_branch_id AND dc.status = 'closed'
    ORDER BY dc.business_date DESC, COALESCE(dc.closed_at, dc.created_at) DESC, dc.id DESC
  ), window_evidence AS (
    SELECT c.*,
      CASE WHEN jsonb_typeof(c.snapshot->'window_start')='string'
        AND (c.snapshot->>'window_start') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$'
        AND pg_input_is_valid(c.snapshot->>'window_start','timestamp with time zone')
        THEN (c.snapshot->>'window_start')::timestamptz END AS stored_window_start,
      CASE WHEN jsonb_typeof(c.snapshot->'window_end')='string'
        AND (c.snapshot->>'window_end') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$'
        AND pg_input_is_valid(c.snapshot->>'window_end','timestamp with time zone')
        THEN (c.snapshot->>'window_end')::timestamptz END AS stored_window_end
    FROM closed c
  ), amounts AS (
    SELECT c.daily_close_id, c.business_date, c.closed_at,
      CASE WHEN c.snapshot->>'business_day_mode'='fixed_time'
        AND c.stored_window_start IS NOT NULL AND c.stored_window_end IS NOT NULL
        AND c.stored_window_start<=c.stored_window_end THEN
        CASE WHEN (c.stored_window_end AT TIME ZONE 'Africa/Cairo')::date<c.business_date
          THEN 'WINDOW_BEFORE_BUSINESS_DATE'
          WHEN LEAST(c.closed_at,c.created_at)<c.stored_window_start
          THEN 'FINALIZED_BEFORE_WINDOW_START' END
      END AS close_window_review_reason,
      CASE WHEN jsonb_typeof(c.snapshot->'net_sales')='number' THEN round((c.snapshot->>'net_sales')::numeric,2) END AS net_sales,
      CASE WHEN jsonb_typeof(c.snapshot->'gross_sales')='number' THEN round((c.snapshot->>'gross_sales')::numeric,2) END AS gross_sales,
      CASE WHEN jsonb_typeof(c.snapshot->'cash_sales')='number' THEN round((c.snapshot->>'cash_sales')::numeric,2) END AS cash_sales,
      CASE WHEN jsonb_typeof(c.snapshot->'expenses')='number' THEN round((c.snapshot->>'expenses')::numeric,2) END AS expenses,
      CASE WHEN jsonb_typeof(c.snapshot->'cash_purchases')='number' THEN round((c.snapshot->>'cash_purchases')::numeric,2) END AS cash_purchases,
      CASE WHEN jsonb_typeof(c.snapshot->'cash_expenses')='number' THEN round((c.snapshot->>'cash_expenses')::numeric,2) END AS cash_expenses,
      CASE WHEN jsonb_typeof(c.snapshot->'cash_after_outflows')='number' THEN round((c.snapshot->>'cash_after_outflows')::numeric,2) END AS cash_after_outflows,
      CASE WHEN jsonb_typeof(c.snapshot->'payment_methods')='array' THEN
        (SELECT CASE WHEN count(*) FILTER (WHERE jsonb_typeof(p->'sales_total') IS DISTINCT FROM 'number') > 0 THEN NULL
          ELSE round(COALESCE(sum(CASE WHEN jsonb_typeof(p->'sales_total')='number' THEN (p->>'sales_total')::numeric END),0),2) END
         FROM jsonb_array_elements(c.snapshot->'payment_methods') p WHERE p->>'method'='card')
      END AS card
    FROM window_evidence c
  ), branch_accounts AS (
    SELECT id FROM public.treasury_accounts WHERE scope='branch' AND branch_id=p_branch_id
  ), transfers AS (
    SELECT tx.id, tx.created_at, tx.amount, tx.reference_number,
      historical.transfer_id IS NOT NULL AS prior_period,
      historical.period_start, historical.period_end,
      CASE WHEN fa.id IS NULL THEN NULL WHEN fa.scope='organization' THEN 'main' WHEN fa.branch_id=p_branch_id THEN 'branch' ELSE 'other_branch' END AS from_scope,
      CASE WHEN ta.id IS NULL THEN NULL WHEN ta.scope='organization' THEN 'main' WHEN ta.branch_id=p_branch_id THEN 'branch' ELSE 'other_branch' END AS to_scope,
      fa.account_type AS from_type, ta.account_type AS to_type,
      (CASE WHEN historical.transfer_id IS NOT NULL THEN 0 ELSE (CASE WHEN fa.scope='branch' AND fa.branch_id=p_branch_id AND fa.account_type='cash' THEN -tx.amount ELSE 0 END
       + CASE WHEN ta.scope='branch' AND ta.branch_id=p_branch_id AND ta.account_type='cash' THEN tx.amount ELSE 0 END) END)::numeric AS cash_effect,
      (CASE WHEN historical.transfer_id IS NOT NULL THEN 0 ELSE (CASE WHEN fa.scope='branch' AND fa.branch_id=p_branch_id AND fa.account_type='bank' THEN -tx.amount ELSE 0 END
       + CASE WHEN ta.scope='branch' AND ta.branch_id=p_branch_id AND ta.account_type='bank' THEN tx.amount ELSE 0 END) END)::numeric AS bank_effect,
      COALESCE(matched.business_date, active.business_date,
        private.max_reachable_business_state_date(p_branch_id,tx.created_at)) AS business_date,
      CASE WHEN matched.business_date IS NOT NULL THEN 'closed_window'
        WHEN active.business_date IS NOT NULL THEN 'active_window' ELSE 'configured' END AS date_source
    FROM public.treasury_transactions tx
    JOIN public.treasury_accounts fa ON fa.id=tx.from_account_id
    JOIN public.treasury_accounts ta ON ta.id=tx.to_account_id
    LEFT JOIN private.treasury_close_prior_period_transfers historical
      ON historical.transfer_id=tx.id AND historical.branch_id=p_branch_id
      AND fa.scope='branch' AND fa.branch_id=p_branch_id AND ta.scope='organization'
      AND historical.period_end < (SELECT min(business_date) FROM closed)
    LEFT JOIN LATERAL (
      SELECT c.business_date FROM closed c WHERE
        tx.created_at>=NULLIF(c.snapshot->>'window_start','')::timestamptz
        AND tx.created_at<=NULLIF(c.snapshot->>'window_end','')::timestamptz
      ORDER BY c.business_date LIMIT 1
    ) matched ON true
    LEFT JOIN LATERAL (
      SELECT st.business_date FROM public.business_day_state st
      WHERE st.branch_id=p_branch_id AND st.started_at<=tx.created_at
    ) active ON matched.business_date IS NULL
    WHERE tx.transaction_type='transfer'
      AND tx.created_at >= (SELECT NULLIF(snapshot->>'window_start','')::timestamptz FROM closed ORDER BY business_date LIMIT 1)
      AND
      (tx.from_account_id IN (SELECT id FROM branch_accounts) OR tx.to_account_id IN (SELECT id FROM branch_accounts))
  ), events AS (
    SELECT a.daily_close_id AS id,a.business_date,a.closed_at AS event_at,0 AS kind_order,
      'close'::text AS kind,a.net_sales,a.gross_sales,a.cash_sales,a.expenses,a.cash_purchases,a.cash_expenses,a.cash_after_outflows,a.card,
      a.cash_after_outflows AS cash_effect,a.card AS bank_effect,
      NULL::numeric AS transfer_amount,NULL::text AS reference_number,NULL::text AS from_scope,NULL::text AS to_scope,
      NULL::text AS from_type,NULL::text AS to_type,'closed_window'::text AS date_source, true AS effect_verified, false AS prior_period,NULL::date AS period_start,NULL::date AS period_end,a.close_window_review_reason
    FROM amounts a
    UNION ALL
    SELECT t.id,t.business_date,t.created_at,1,'transfer',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,
      t.cash_effect,t.bank_effect,t.amount,t.reference_number,t.from_scope,t.to_scope,t.from_type,t.to_type,t.date_source,true,t.prior_period,t.period_start,t.period_end,NULL::text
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
  ), flagged AS (
    SELECT r.*,
      COALESCE(r.kind='transfer' AND NOT r.prior_period AND r.cash_effect<0 AND r.cash_opening>=0 AND r.cash_closing<0,false) AS cash_review_required,
      COALESCE(r.kind='transfer' AND NOT r.prior_period AND r.bank_effect<0 AND r.bank_opening>=0 AND r.bank_closing<0,false) AS bank_review_required
    FROM running r
  ), reviewed AS (
    SELECT f.*,
      count(*) FILTER (WHERE f.cash_review_required) OVER before_event > 0 AS cash_before_review,
      count(*) FILTER (WHERE f.cash_review_required) OVER after_event > 0 AS cash_after_review,
      count(*) FILTER (WHERE f.bank_review_required) OVER before_event > 0 AS bank_before_review,
      count(*) FILTER (WHERE f.bank_review_required) OVER after_event > 0 AS bank_after_review,
      count(*) FILTER (WHERE f.close_window_review_reason IS NOT NULL) OVER before_event > 0 AS close_window_before_review,
      count(*) FILTER (WHERE f.close_window_review_reason IS NOT NULL) OVER after_event > 0 AS close_window_after_review
    FROM flagged f
    WINDOW before_event AS (ORDER BY f.business_date,f.kind_order,f.event_at,f.id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),
      after_event AS (ORDER BY f.business_date,f.kind_order,f.event_at,f.id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
  ), limited AS (
    SELECT * FROM reviewed ORDER BY business_date DESC,kind_order DESC,event_at DESC,id DESC
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit,60),365))
  ), totals AS (
    SELECT jsonb_build_object('count',count(*) FILTER(WHERE kind='close'),'movement_count',count(*) FILTER(WHERE kind='transfer'),
      'first_day',min(business_date),'last_day',max(business_date),
      'prior_period_count',count(*) FILTER (WHERE prior_period),
      'cash_review_count',count(*) FILTER (WHERE cash_review_required),
      'bank_review_count',count(*) FILTER (WHERE bank_review_required),
      'close_window_review_count',count(*) FILTER (WHERE close_window_review_reason IS NOT NULL),
      'cash',CASE WHEN count(*)=count(cash_effect) AND count(*)>0 THEN sum(cash_effect) END,
      'bank',CASE WHEN count(*)=count(bank_effect) AND count(*)>0 THEN sum(bank_effect) END,
      'card',CASE WHEN count(*) FILTER(WHERE kind='close')=count(card) AND count(card)>0 THEN sum(card) END,
      'gross_sales',CASE WHEN count(*) FILTER(WHERE kind='close')=count(gross_sales) AND count(gross_sales)>0 THEN sum(gross_sales) END,
      'net_sales',CASE WHEN count(*) FILTER(WHERE kind='close')=count(net_sales) AND count(net_sales)>0 THEN sum(net_sales) END,
      'cash_sales',CASE WHEN count(*) FILTER(WHERE kind='close')=count(cash_sales) AND count(cash_sales)>0 THEN sum(cash_sales) END,
      'expenses',CASE WHEN count(*) FILTER(WHERE kind='close')=count(expenses) AND count(expenses)>0 THEN sum(expenses) END,
      'cash_expenses',CASE WHEN count(*) FILTER(WHERE kind='close')=count(cash_expenses) AND count(cash_expenses)>0 THEN sum(cash_expenses) END,
      'cash_purchases',CASE WHEN count(*) FILTER(WHERE kind='close')=count(cash_purchases) AND count(cash_purchases)>0 THEN sum(cash_purchases) END,
      'cash_after_outflows',CASE WHEN count(*) FILTER(WHERE kind='close')=count(cash_after_outflows) AND count(cash_after_outflows)>0 THEN sum(cash_after_outflows) END,
      'cash_transfer_effect',CASE WHEN count(*) FILTER(WHERE kind='transfer')=count(cash_effect) FILTER(WHERE kind='transfer') AND count(*)>0 THEN COALESCE(sum(cash_effect) FILTER(WHERE kind='transfer'),0) END,
      'bank_transfer_effect',CASE WHEN count(*) FILTER(WHERE kind='transfer')=count(bank_effect) FILTER(WHERE kind='transfer') AND count(*)>0 THEN COALESCE(sum(bank_effect) FILTER(WHERE kind='transfer'),0) END) AS total
    FROM flagged
  )
  SELECT COALESCE((SELECT jsonb_agg(jsonb_build_object(
    'id',c.id,'kind',c.kind,'daily_close_id',CASE WHEN c.kind='close' THEN c.id END,
    'business_date',c.business_date,'closed_at',c.event_at,'net_sales',c.net_sales,
    'gross_sales',c.gross_sales,'cash_sales',c.cash_sales,'expenses',c.expenses,
    'cash_purchases',c.cash_purchases,'cash_expenses',c.cash_expenses,'cash_after_outflows',c.cash_after_outflows,'card',c.card,
    'cash_opening',c.cash_opening,'cash_closing',c.cash_closing,'bank_opening',c.bank_opening,'bank_closing',c.bank_closing,
    'cash_effect',c.cash_effect,'bank_effect',c.bank_effect,'transfer_amount',c.transfer_amount,'reference_number',c.reference_number,
    'from_scope',c.from_scope,'to_scope',c.to_scope,'from_type',c.from_type,'to_type',c.to_type,'date_source',c.date_source,'effect_verified',c.effect_verified,
    'prior_period',c.prior_period,'period_start',c.period_start,'period_end',c.period_end,
    'cash_review_required',c.cash_review_required,'cash_before_review',c.cash_before_review,'cash_after_review',c.cash_after_review,
    'bank_review_required',c.bank_review_required,'bank_before_review',c.bank_before_review,'bank_after_review',c.bank_after_review,
    'close_window_review_reason',c.close_window_review_reason,
    'close_window_before_review',c.close_window_before_review,'close_window_after_review',c.close_window_after_review
  ) ORDER BY c.business_date DESC,c.kind_order DESC,c.event_at DESC,c.id DESC) FROM limited c),'[]'::jsonb), totals.total
  INTO v_rows,v_totals FROM totals;
  RETURN jsonb_build_object('success', true, 'branch_id', p_branch_id, 'rows', v_rows, 'totals',v_totals);
END;
$function$;
REVOKE ALL ON FUNCTION public.get_branch_treasury_final_closes(uuid, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_branch_treasury_final_closes(uuid, integer) TO authenticated;
