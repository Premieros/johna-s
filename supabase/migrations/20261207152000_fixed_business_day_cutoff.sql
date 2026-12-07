CREATE OR REPLACE FUNCTION private.business_day_fixed_cutoff(
  p_branch_id uuid,
  p_business_date date
)
RETURNS timestamptz
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public','private','pg_temp'
AS $function$
DECLARE
  v_start time := '00:00';
  v_end time := '00:00';
BEGIN
  SELECT
    COALESCE(bs.business_day_start,'00:00'::time),
    COALESCE(bs.business_day_end,'00:00'::time)
  INTO v_start,v_end
  FROM public.branch_settings bs
  WHERE bs.branch_id=p_branch_id;

  -- SELECT INTO clears initialized variables when the settings row is absent.
  v_start:=COALESCE(v_start,'00:00'::time);
  v_end:=COALESCE(v_end,'00:00'::time);

  RETURN (
    (
      p_business_date
      + CASE WHEN v_end<=v_start THEN 1 ELSE 0 END
    )::timestamp
    + v_end
  ) AT TIME ZONE 'Africa/Cairo';
END;
$function$;

REVOKE ALL ON FUNCTION private.business_day_fixed_cutoff(uuid,date) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION private.business_day_fixed_cutoff(uuid,date) TO service_role,postgres;

CREATE OR REPLACE FUNCTION private.current_fixed_business_date(p_branch_id uuid, p_at timestamp with time zone DEFAULT now())
 RETURNS date
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_start time := '00:00';
  v_local timestamp;
  v_business_date date;
BEGIN
  SELECT COALESCE(bs.business_day_start,'00:00'::time)
  INTO v_start
  FROM public.branch_settings bs
  WHERE bs.branch_id=p_branch_id;
  v_start:=COALESCE(v_start,'00:00'::time);

  v_local:=p_at AT TIME ZONE 'Africa/Cairo';
  v_business_date:=v_local::date;
  IF v_local::time < v_start THEN
    v_business_date:=v_business_date-1;
  END IF;
  RETURN v_business_date;
END;
$function$;

CREATE OR REPLACE FUNCTION private.max_reachable_business_state_date(p_branch_id uuid, p_at timestamp with time zone DEFAULT now())
 RETURNS date
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_business_date date;
  v_cutoff timestamptz;
BEGIN
  v_business_date:=private.current_fixed_business_date(p_branch_id,p_at);
  v_cutoff:=private.business_day_fixed_cutoff(p_branch_id,v_business_date);
  IF v_cutoff IS NOT NULL AND p_at>=v_cutoff THEN
    RETURN v_business_date+1;
  END IF;

  RETURN v_business_date;
END;
$function$;

REVOKE ALL ON FUNCTION private.current_fixed_business_date(uuid,timestamptz) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION private.max_reachable_business_state_date(uuid,timestamptz) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION private.current_fixed_business_date(uuid,timestamptz) TO service_role,postgres;
GRANT EXECUTE ON FUNCTION private.max_reachable_business_state_date(uuid,timestamptz) TO service_role,postgres;

-- Fixed-time day close: prevent premature snapshots, preserve configured cutoff,
-- and decouple fixed-time accounting windows from shift starts.
-- Existing function signatures, grants and authorization checks are unchanged.

CREATE OR REPLACE FUNCTION public._ensure_business_day_state(p_branch_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_existing public.business_day_state%ROWTYPE;
  v_shift public.shifts%ROWTYPE;
  v_last_close public.daily_closes%ROWTYPE;
  v_start_time time:='00:00';
  v_mode text:='fixed_time';
  v_candidate date;
  v_max_date date;
  v_started_at timestamptz;
  v_local_open timestamp;
  v_effective_open timestamptz;
  v_next date;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('business_day_state:'||p_branch_id::text,0));

  SELECT COALESCE(bs.business_day_start,'00:00'::time),COALESCE(bs.business_day_mode,'fixed_time')
  INTO v_start_time,v_mode
  FROM public.branch_settings bs
  WHERE bs.branch_id=p_branch_id;
  v_mode:=COALESCE(v_mode,'fixed_time');
  v_start_time:=COALESCE(v_start_time,'00:00'::time);

  v_max_date:=private.max_reachable_business_state_date(p_branch_id,now());

  SELECT * INTO v_shift
  FROM public.shifts s
  WHERE s.branch_id=p_branch_id
    AND s.status='open'
  ORDER BY s.opened_at DESC NULLS LAST,s.id DESC
  LIMIT 1;

  IF v_shift.id IS NOT NULL THEN
    -- Legacy/test rows may have an open shift without opened_at populated.
    -- Business-day state must remain non-null without mutating the shift itself.
    v_effective_open:=COALESCE(v_shift.opened_at,now());
  END IF;

  SELECT * INTO v_last_close
  FROM public.daily_closes dc
  WHERE dc.branch_id=p_branch_id
  ORDER BY dc.business_date DESC,dc.closed_at DESC NULLS LAST,dc.id DESC
  LIMIT 1;

  SELECT * INTO v_existing
  FROM public.business_day_state
  WHERE branch_id=p_branch_id
  FOR UPDATE;

  IF v_existing.branch_id IS NOT NULL THEN
    IF COALESCE(v_mode,'fixed_time')='shift_span' AND v_shift.id IS NOT NULL AND v_existing.started_at < v_effective_open THEN
      v_local_open:=v_effective_open AT TIME ZONE 'Africa/Cairo';
      v_candidate:=v_local_open::date;
      IF v_local_open::time < v_start_time THEN
        v_candidate:=v_candidate-1;
      END IF;

      IF v_last_close.id IS NOT NULL
         AND v_last_close.closed_at IS NOT NULL
         AND v_effective_open>v_last_close.closed_at
         AND v_last_close.business_date < v_max_date THEN
        v_candidate:=GREATEST(
          v_candidate,
          LEAST(v_last_close.business_date+1,v_max_date)
        );
      END IF;

      IF EXISTS (
        SELECT 1 FROM public.daily_closes dc
        WHERE dc.branch_id=p_branch_id AND dc.business_date=v_candidate
      ) AND v_candidate < v_max_date THEN
        v_next:=public._next_unclosed_business_date(p_branch_id,v_candidate+1);
        v_candidate:=LEAST(v_next,v_max_date);
      END IF;

      v_candidate:=LEAST(v_candidate,v_max_date);

      UPDATE public.business_day_state
      SET business_date=v_candidate,
          started_at=v_effective_open,
          updated_at=now()
      WHERE branch_id=p_branch_id
      RETURNING * INTO v_existing;
    END IF;

    RETURN jsonb_build_object(
      'branch_id',v_existing.branch_id,
      'business_date',v_existing.business_date,
      'started_at',v_existing.started_at,
      'updated_at',v_existing.updated_at
    );
  END IF;

  IF COALESCE(v_mode,'fixed_time')='fixed_time' THEN
    -- New state follows the configured calendar, not the currently open shift.
    -- The automatic worker can catch up earlier unclosed dates.
    v_candidate:=v_max_date;
    v_started_at:=LEAST(now(), ((v_candidate::timestamp + COALESCE(v_start_time,'00:00'::time)) AT TIME ZONE 'Africa/Cairo'));
  ELSIF v_shift.id IS NOT NULL THEN
    v_local_open:=v_effective_open AT TIME ZONE 'Africa/Cairo';
    v_candidate:=v_local_open::date;
    IF v_local_open::time < v_start_time THEN
      v_candidate:=v_candidate-1;
    END IF;
    v_started_at:=v_effective_open;
  ELSE
    v_candidate:=v_max_date;
    v_started_at:=COALESCE(v_last_close.closed_at,now());
  END IF;

  IF v_last_close.id IS NOT NULL
     AND v_last_close.business_date < v_max_date
     AND v_last_close.closed_at IS NOT NULL
     AND (v_shift.id IS NULL OR v_effective_open>v_last_close.closed_at) THEN
    v_candidate:=GREATEST(
      v_candidate,
      LEAST(v_last_close.business_date+1,v_max_date)
    );
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.daily_closes dc
    WHERE dc.branch_id=p_branch_id AND dc.business_date=v_candidate
  ) AND v_candidate < v_max_date THEN
    v_next:=public._next_unclosed_business_date(p_branch_id,v_candidate+1);
    v_candidate:=LEAST(v_next,v_max_date);
  END IF;

  v_candidate:=LEAST(v_candidate,v_max_date);

  INSERT INTO public.business_day_state(branch_id,business_date,started_at,updated_at)
  VALUES(
    p_branch_id,
    v_candidate,
    COALESCE(v_started_at,v_effective_open,v_last_close.closed_at,now()),
    now()
  )
  ON CONFLICT(branch_id) DO NOTHING;

  SELECT * INTO v_existing
  FROM public.business_day_state
  WHERE branch_id=p_branch_id;

  RETURN jsonb_build_object(
    'branch_id',v_existing.branch_id,
    'business_date',v_existing.business_date,
    'started_at',v_existing.started_at,
    'updated_at',v_existing.updated_at
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public._resolve_business_day_window(p_branch_id uuid, p_business_date date)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_mode text := 'fixed_time';
  v_start_time time := '00:00';
  v_end_time time := '00:00';
  v_nominal_start timestamptz;
  v_nominal_next timestamptz;
  v_start timestamptz;
  v_end timestamptz;
  v_shift_count integer := 0;
  v_open_shift_count integer := 0;
  v_state jsonb;
  v_state_date date;
  v_state_start timestamptz;
  v_previous_cutoff timestamptz;
  v_configured_cutoff timestamptz;
BEGIN
  SELECT
    COALESCE(bs.business_day_mode,'fixed_time'),
    COALESCE(bs.business_day_start,'00:00'::time),
    COALESCE(bs.business_day_end,'00:00'::time)
  INTO v_mode,v_start_time,v_end_time
  FROM public.branch_settings bs
  WHERE bs.branch_id=p_branch_id;
  v_mode:=COALESCE(v_mode,'fixed_time');
  v_start_time:=COALESCE(v_start_time,'00:00'::time);
  v_end_time:=COALESCE(v_end_time,'00:00'::time);

  v_nominal_start := ((p_business_date::timestamp + v_start_time) AT TIME ZONE 'Africa/Cairo');
  v_nominal_next := (((p_business_date+1)::timestamp + v_start_time) AT TIME ZONE 'Africa/Cairo');

  v_state:=public._ensure_business_day_state(p_branch_id);
  v_state_date:=NULLIF(v_state->>'business_date','')::date;
  v_state_start:=NULLIF(v_state->>'started_at','')::timestamptz;

  IF COALESCE(v_mode,'fixed_time')='fixed_time' THEN
    v_configured_cutoff:=private.business_day_fixed_cutoff(p_branch_id,p_business_date);
    v_previous_cutoff:=private.business_day_fixed_cutoff(p_branch_id,p_business_date-1);
    v_start:=v_nominal_start;
    -- Preserve the existing rollover rule: after a verified previous close,
    -- any transactions between the cutoff and nominal opening belong to the
    -- next accounting day. Existing report snapshots remain immutable.
    IF v_previous_cutoff<=v_nominal_start AND EXISTS (
      SELECT 1 FROM public.daily_closes dc
      WHERE dc.branch_id=p_branch_id AND dc.business_date=p_business_date-1
        AND dc.status='closed' AND dc.closed_at>=v_previous_cutoff
        AND (dc.report_snapshot->>'window_end')::timestamptz=v_previous_cutoff
    ) THEN
      v_start:=v_previous_cutoff + interval '1 microsecond';
    END IF;
    -- Before opening, a report is empty rather than an inverted time range.
    -- After the cutoff, a final or live report never includes the next day.
    v_end:=GREATEST(v_start,LEAST(now(),v_configured_cutoff));
    SELECT count(*)::int,count(*) FILTER (WHERE s.status='open')::int
    INTO v_shift_count,v_open_shift_count
    FROM public.shifts s
    WHERE s.branch_id=p_branch_id AND s.opened_at<=v_end
      AND COALESCE(s.closed_at,now())>=v_start;
    RETURN jsonb_build_object(
      'mode','fixed_time','start_at',v_start,'end_at',v_end,
      'nominal_start_at',v_nominal_start,'next_cutoff_at',v_nominal_next,
      'configured_cutoff_at',v_configured_cutoff,'shift_count',v_shift_count,
      'open_shift_count',v_open_shift_count,'has_shifts',v_shift_count>0,
      'configured_start',v_start_time::text,'configured_end',v_end_time::text,
      'active_state',COALESCE(v_state_date=p_business_date,false));
  END IF;

  IF v_state_date=p_business_date
     AND v_state_start IS NOT NULL
     AND EXISTS (
       SELECT 1
       FROM public.shifts s
       WHERE s.branch_id=p_branch_id
         AND s.status='open'
     ) THEN
    SELECT
      count(*)::int,
      count(*) FILTER (WHERE s.status='open')::int
    INTO v_shift_count,v_open_shift_count
    FROM public.shifts s
    WHERE s.branch_id=p_branch_id
      AND s.opened_at<=now()
      AND COALESCE(s.closed_at,now())>=v_state_start;

    RETURN jsonb_build_object(
      'mode',v_mode,
      'start_at',v_state_start,
      'end_at',now(),
      'nominal_start_at',v_nominal_start,
      'next_cutoff_at',v_nominal_next,
      'shift_count',v_shift_count,
      'open_shift_count',v_open_shift_count,
      'has_shifts',v_shift_count>0,
      'configured_start',v_start_time::text,
      'configured_end',v_end_time::text,
      'active_state',true
    );
  END IF;

  IF v_mode='shift_span' THEN
    SELECT
      min(s.opened_at),
      max(COALESCE(s.closed_at,now())),
      count(*)::int,
      count(*) FILTER (WHERE s.status='open')::int
    INTO v_start,v_end,v_shift_count,v_open_shift_count
    FROM public.shifts s
    WHERE s.branch_id=p_branch_id
      AND s.opened_at>=v_nominal_start
      AND s.opened_at<v_nominal_next;

    IF v_shift_count=0 OR v_start IS NULL THEN
      v_start := v_nominal_start;
      v_end := v_nominal_start;
    END IF;
  ELSE
    v_start := v_nominal_start;
    v_end := (
      ((p_business_date + CASE WHEN v_end_time<=v_start_time THEN 1 ELSE 0 END)::timestamp + v_end_time)
      AT TIME ZONE 'Africa/Cairo'
    );
  END IF;

  RETURN jsonb_build_object(
    'mode',v_mode,
    'start_at',v_start,
    'end_at',v_end,
    'nominal_start_at',v_nominal_start,
    'next_cutoff_at',v_nominal_next,
    'shift_count',v_shift_count,
    'open_shift_count',v_open_shift_count,
    'has_shifts',v_shift_count>0,
    'configured_start',v_start_time::text,
    'configured_end',v_end_time::text,
    'active_state',false
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public._build_day_closing_report(p_branch_id uuid, p_business_date date)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_window jsonb:=public._resolve_business_day_window(p_branch_id,p_business_date);
  v_start timestamptz:=(v_window->>'start_at')::timestamptz;
  v_end timestamptz:=(v_window->>'end_at')::timestamptz;
  v_mode text:=COALESCE(v_window->>'mode','fixed_time');
  v_branch_name text;
  v_sales jsonb:='[]'::jsonb;
  v_expenses jsonb:='[]'::jsonb;
  v_purchases jsonb:='[]'::jsonb;
  v_shifts jsonb:='[]'::jsonb;
  v_users jsonb:='[]'::jsonb;
  v_payments jsonb:='[]'::jsonb;
  v_gross numeric:=0; v_discounts numeric:=0; v_taxes numeric:=0; v_returns numeric:=0;
  v_net_sales numeric:=0; v_expense_total numeric:=0; v_cash_purchases numeric:=0;
  v_cash_sales numeric:=0; v_cash_expenses numeric:=0;
  v_active_shift public.shifts%ROWTYPE;
  v_start_time time:='00:00';
  v_active_business_date date;
BEGIN
  SELECT COALESCE(b.name,b.name_en,'-') INTO v_branch_name
  FROM public.branches b WHERE b.id=p_branch_id;

  -- Only shift-span mode may derive the live window from an open shift.
  -- Fixed-time reporting always uses the branch's resolved accounting window.
  SELECT * INTO v_active_shift
  FROM public.shifts s
  WHERE s.branch_id=p_branch_id AND s.status='open'
  ORDER BY s.opened_at DESC,s.id DESC
  LIMIT 1;

  IF v_mode='shift_span' AND v_active_shift.id IS NOT NULL THEN
    SELECT COALESCE(bs.business_day_start,'00:00'::time)
    INTO v_start_time
    FROM public.branch_settings bs
    WHERE bs.branch_id=p_branch_id;

    v_active_business_date := (v_active_shift.opened_at AT TIME ZONE 'Africa/Cairo')::date;
    IF (v_active_shift.opened_at AT TIME ZONE 'Africa/Cairo')::time < v_start_time THEN
      v_active_business_date := v_active_business_date - 1;
    END IF;

    IF v_active_business_date=p_business_date THEN
      v_start := v_active_shift.opened_at;
      v_end := now();
    END IF;
  END IF;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'sale_id',s.id,'invoice_number',s.invoice_number,'user_id',s.cashier_id,
    'user_name',COALESCE(u.full_name,u.email,'-'),
    'subtotal',s.subtotal,'discount_amount',s.discount_amount,'tax_amount',s.tax_amount,'total',s.total,
    'paid_amount',s.paid_amount,'refunded_amount',COALESCE(s.refunded_amount,0),
    'payment_method',s.payment_method,
    'payments',COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'method',st.method,
        'amount',round(st.amount,2)
      ) ORDER BY st.method)
      FROM private.report_sale_settlement_lines(s.id) st
      WHERE st.amount>0
    ),'[]'::jsonb),
    'order_type',s.order_type,'status',s.status,'created_at',s.created_at
  ) ORDER BY s.created_at,s.invoice_number),'[]'::jsonb)
  INTO v_sales
  FROM public.sales s
  LEFT JOIN public.users u ON u.id=s.cashier_id
  WHERE s.branch_id=p_branch_id
    AND COALESCE(s.is_archived,false)=false
    AND s.created_at>=v_start
    AND s.created_at<=v_end;

  SELECT
    COALESCE(sum((x->>'subtotal')::numeric),0),
    COALESCE(sum((x->>'discount_amount')::numeric),0),
    COALESCE(sum((x->>'tax_amount')::numeric),0),
    COALESCE(sum((x->>'refunded_amount')::numeric),0),
    COALESCE(sum((x->>'total')::numeric-(x->>'refunded_amount')::numeric),0)
  INTO v_gross,v_discounts,v_taxes,v_returns,v_net_sales
  FROM jsonb_array_elements(v_sales) x;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'expense_id',e.id,'category',e.category,'description',e.description,'amount',e.amount,
    'payment_method',COALESCE(e.payment_method,'cash'),'expense_date',e.expense_date,'notes',e.notes,
    'created_at',e.created_at,'created_by',e.created_by,'created_by_name',COALESCE(u.full_name,u.email,'-'),
    'shift_id',e.shift_id
  ) ORDER BY e.created_at,e.id),'[]'::jsonb)
  INTO v_expenses
  FROM public.expenses e
  LEFT JOIN public.users u ON u.id=e.created_by
  WHERE e.branch_id=p_branch_id
    AND e.status='posted'
    AND e.created_at>=v_start
    AND e.created_at<=v_end;

  SELECT
    COALESCE(sum((x->>'amount')::numeric),0),
    COALESCE(sum(CASE WHEN COALESCE(x->>'payment_method','cash')='cash' THEN (x->>'amount')::numeric ELSE 0 END),0)
  INTO v_expense_total,v_cash_expenses
  FROM jsonb_array_elements(v_expenses) x;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'purchase_id',p.id,'invoice_number',p.invoice_number,'supplier_id',p.supplier_id,
    'supplier_name',COALESCE(sup.name,'-'),'buyer_id',p.buyer_id,'buyer_name',COALESCE(u.full_name,u.email,'-'),
    'subtotal',p.subtotal,'discount_amount',p.discount_amount,'tax_amount',p.tax_amount,'total',p.total,
    'paid_amount',p.paid_amount,'returned_amount',COALESCE(p.returned_amount,0),
    'cash_outflow',GREATEST(COALESCE(p.paid_amount,0)-COALESCE(p.returned_amount,0),0),
    'payment_method',p.payment_method,'status',p.status,'created_at',p.created_at
  ) ORDER BY p.created_at,p.invoice_number),'[]'::jsonb)
  INTO v_purchases
  FROM public.purchases p
  LEFT JOIN public.suppliers sup ON sup.id=p.supplier_id
  LEFT JOIN public.users u ON u.id=p.buyer_id
  WHERE p.branch_id=p_branch_id
    AND COALESCE(p.payment_method,'cash')='cash'
    AND p.created_at>=v_start
    AND p.created_at<=v_end
    AND COALESCE(p.status,'completed') IN ('completed','returned');

  SELECT COALESCE(sum((x->>'cash_outflow')::numeric),0)
  INTO v_cash_purchases
  FROM jsonb_array_elements(v_purchases) x;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'shift_id',s.id,'cashier_id',s.cashier_id,'cashier_name',COALESCE(u.full_name,u.email,'-'),
    'opened_at',s.opened_at,'closed_at',s.closed_at,'opening_amount',s.opening_amount,
    'expected_amount',s.expected_amount,'actual_amount',s.actual_amount,'difference',s.difference,'status',s.status
  ) ORDER BY s.opened_at,s.id),'[]'::jsonb)
  INTO v_shifts
  FROM public.shifts s
  LEFT JOIN public.users u ON u.id=s.cashier_id
  WHERE s.branch_id=p_branch_id
    AND s.opened_at<=v_end
    AND COALESCE(s.closed_at,now())>=v_start;

  WITH sale_rows AS (
    SELECT s.id
    FROM public.sales s
    WHERE s.branch_id=p_branch_id
      AND COALESCE(s.is_archived,false)=false
      AND s.created_at>=v_start AND s.created_at<=v_end
  ),
  tenders AS (
    SELECT sr.id sale_id,st.method,st.amount,st.source
    FROM sale_rows sr
    CROSS JOIN LATERAL private.report_sale_settlement_lines(sr.id) st
    WHERE st.amount>0
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'method',q.method,
    'invoice_count',q.invoice_count,
    'sales_total',q.sales_total,
    'source_quality',q.source_quality
  ) ORDER BY q.method),'[]'::jsonb),
  COALESCE(sum(CASE WHEN q.method='cash' THEN q.sales_total ELSE 0 END),0)
  INTO v_payments,v_cash_sales
  FROM (
    SELECT
      method,
      count(DISTINCT sale_id)::int invoice_count,
      round(sum(amount),2) sales_total,
      CASE
        WHEN bool_or(source='journal_legacy_split') THEN 'legacy_journal_fallback'
        WHEN bool_or(source='receivable') THEN 'receivable'
        ELSE 'canonical'
      END source_quality
    FROM tenders
    GROUP BY method
  ) q;

  WITH ids AS (
    SELECT DISTINCT id FROM (
      SELECT NULLIF(x->>'user_id','')::uuid id FROM jsonb_array_elements(v_sales) x
      UNION ALL SELECT NULLIF(x->>'created_by','')::uuid FROM jsonb_array_elements(v_expenses) x
      UNION ALL SELECT NULLIF(x->>'buyer_id','')::uuid FROM jsonb_array_elements(v_purchases) x
      UNION ALL SELECT NULLIF(x->>'cashier_id','')::uuid FROM jsonb_array_elements(v_shifts) x
    ) z WHERE id IS NOT NULL
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'user_id',u.id,'display_name',COALESCE(u.full_name,u.email,'-'),
    'invoice_count',(SELECT count(*) FROM jsonb_array_elements(v_sales) x WHERE x->>'user_id'=u.id::text),
    'sales_total',COALESCE((SELECT sum((x->>'total')::numeric) FROM jsonb_array_elements(v_sales) x WHERE x->>'user_id'=u.id::text),0),
    'discounts',COALESCE((SELECT sum((x->>'discount_amount')::numeric) FROM jsonb_array_elements(v_sales) x WHERE x->>'user_id'=u.id::text),0),
    'returns',COALESCE((SELECT sum((x->>'refunded_amount')::numeric) FROM jsonb_array_elements(v_sales) x WHERE x->>'user_id'=u.id::text),0),
    'expenses',COALESCE((SELECT sum((x->>'amount')::numeric) FROM jsonb_array_elements(v_expenses) x WHERE x->>'created_by'=u.id::text),0),
    'cash_purchases',COALESCE((SELECT sum((x->>'cash_outflow')::numeric) FROM jsonb_array_elements(v_purchases) x WHERE x->>'buyer_id'=u.id::text),0),
    'sales',(SELECT COALESCE(jsonb_agg(x),'[]'::jsonb) FROM jsonb_array_elements(v_sales) x WHERE x->>'user_id'=u.id::text),
    'expenses_detail',(SELECT COALESCE(jsonb_agg(x),'[]'::jsonb) FROM jsonb_array_elements(v_expenses) x WHERE x->>'created_by'=u.id::text),
    'cash_purchases_detail',(SELECT COALESCE(jsonb_agg(x),'[]'::jsonb) FROM jsonb_array_elements(v_purchases) x WHERE x->>'buyer_id'=u.id::text)
  ) ORDER BY COALESCE(u.full_name,u.email)),'[]'::jsonb)
  INTO v_users
  FROM ids JOIN public.users u ON u.id=ids.id;

  RETURN jsonb_build_object(
    'success',true,
    'branch_id',p_branch_id,'branch_name',v_branch_name,'business_date',p_business_date,
    'business_day_mode',v_mode,'window_start',v_start,'window_end',v_end,
    'gross_sales',round(v_gross,2),'discounts',round(v_discounts,2),'taxes',round(v_taxes,2),'returns',round(v_returns,2),
    'net_sales',round(v_net_sales,2),'expenses',round(v_expense_total,2),'cash_purchases',round(v_cash_purchases,2),
    'net_after_expenses',round(v_net_sales-v_expense_total,2),
    'net_after_expenses_and_cash_purchases',round(v_net_sales-v_expense_total-v_cash_purchases,2),
    'cash_sales',round(v_cash_sales,2),'cash_expenses',round(v_cash_expenses,2),
    'cash_after_outflows',round(v_cash_sales-v_cash_expenses-v_cash_purchases,2),
    'invoice_count',jsonb_array_length(v_sales),'shift_count',jsonb_array_length(v_shifts),
    'payment_methods',v_payments,'shifts',v_shifts,'sales_details',v_sales,'expense_details',v_expenses,
    'cash_purchase_details',v_purchases,'users',v_users
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public._finalize_day_close(p_branch_id uuid, p_business_date date, p_closed_by uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_id uuid;
  v_report jsonb;
  v_existing jsonb;
  v_window jsonb;
  v_mode text;
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.shifts
    WHERE branch_id=p_branch_id AND status='open'
  ) THEN
    RETURN jsonb_build_object('success',false,'error','OPEN_SHIFTS_REMAIN');
  END IF;

  SELECT id,report_snapshot INTO v_id,v_existing
  FROM public.daily_closes
  WHERE branch_id=p_branch_id AND business_date=p_business_date;

  IF v_id IS NOT NULL THEN
    RETURN jsonb_build_object(
      'success',true,'already_closed',true,'daily_close_id',v_id,
      'report',private.normalize_day_close_cash(v_existing,p_branch_id)
    );
  END IF;

  IF COALESCE((SELECT bs.business_day_mode FROM public.branch_settings bs WHERE bs.branch_id=p_branch_id),'fixed_time')='fixed_time'
     AND (private.business_day_fixed_cutoff(p_branch_id,p_business_date) IS NULL
          OR now()<private.business_day_fixed_cutoff(p_branch_id,p_business_date)) THEN
    RETURN jsonb_build_object('success',false,'error','BUSINESS_DAY_NOT_FINISHED',
      'business_date',p_business_date,'cutoff_at',private.business_day_fixed_cutoff(p_branch_id,p_business_date));
  END IF;
  v_window:=public._resolve_business_day_window(p_branch_id,p_business_date);
  v_mode:=COALESCE(v_window->>'mode','fixed_time');
  IF v_mode='shift_span' AND COALESCE((v_window->>'has_shifts')::boolean,false) IS NOT TRUE THEN
    RETURN jsonb_build_object('success',false,'error','NO_SHIFTS_FOR_DAY');
  END IF;

  v_report:=private.normalize_day_close_cash(
    public._build_day_closing_report(p_branch_id,p_business_date),
    p_branch_id
  );

  INSERT INTO public.daily_closes(branch_id,business_date,closed_by,report_snapshot)
  VALUES(p_branch_id,p_business_date,p_closed_by,v_report)
  RETURNING id INTO v_id;

  RETURN jsonb_build_object(
    'success',true,'already_closed',false,'daily_close_id',v_id,'report',v_report
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.rollover_business_day(p_branch_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_uid uuid:=auth.uid();
  v_state public.business_day_state%ROWTYPE;
  v_shift public.shifts%ROWTYPE;
  v_report jsonb;
  v_close_id uuid;
  v_next_date date;
  v_now timestamptz:=now();
  v_cutoff timestamptz;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success',false,'error','AUTH_REQUIRED');
  END IF;
  IF NOT public.is_pos_admin() AND NOT public.can_permission('shifts.day_close') THEN
    RETURN jsonb_build_object('success',false,'error','PERMISSION_DENIED','permission','shifts.day_close');
  END IF;
  IF NOT public.is_pos_admin() AND NOT public.user_may_access_branch(p_branch_id) THEN
    RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('business_day_state:'||p_branch_id::text,0));
  PERFORM public._ensure_business_day_state(p_branch_id);

  SELECT * INTO v_state
  FROM public.business_day_state
  WHERE branch_id=p_branch_id
  FOR UPDATE;

  SELECT * INTO v_shift
  FROM public.shifts s
  WHERE s.branch_id=p_branch_id AND s.status='open'
  ORDER BY s.opened_at DESC,s.id DESC
  LIMIT 1;

  IF v_shift.id IS NULL THEN
    RETURN jsonb_build_object('success',false,'error','NO_OPEN_SHIFT_FOR_ROLLOVER');
  END IF;

  v_cutoff:=private.business_day_fixed_cutoff(p_branch_id,v_state.business_date);
  IF v_cutoff IS NULL OR v_now < v_cutoff THEN
    RETURN jsonb_build_object(
      'success',false,
      'error','BUSINESS_DAY_NOT_FINISHED',
      'business_date',v_state.business_date,
      'cutoff_at',v_cutoff
    );
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.daily_closes dc
    WHERE dc.branch_id=p_branch_id AND dc.business_date=v_state.business_date
  ) THEN
    RETURN jsonb_build_object('success',false,'error','CURRENT_BUSINESS_DAY_ALREADY_CLOSED');
  END IF;

  v_next_date:=v_state.business_date+1;
  IF EXISTS (
    SELECT 1 FROM public.daily_closes dc
    WHERE dc.branch_id=p_branch_id AND dc.business_date=v_next_date
  ) THEN
    RETURN jsonb_build_object(
      'success',false,
      'error','NEXT_BUSINESS_DAY_ALREADY_CLOSED',
      'business_date',v_state.business_date,
      'next_business_date',v_next_date
    );
  END IF;

  v_report:=public._build_day_closing_report(p_branch_id,v_state.business_date);

  INSERT INTO public.daily_closes(branch_id,business_date,closed_by,report_snapshot)
  VALUES(p_branch_id,v_state.business_date,v_uid,v_report)
  RETURNING id INTO v_close_id;

  UPDATE public.business_day_state
  SET business_date=v_next_date,
      started_at=v_cutoff,
      updated_at=v_now
  WHERE branch_id=p_branch_id;

  PERFORM public.log_audit_action(
    p_branch_id,
    'business_day_rollover',
    'daily_close',
    v_close_id,
    jsonb_build_object(
      'closed_business_date',v_state.business_date,
      'next_business_date',v_next_date,
      'shift_id',v_shift.id,
      'shift_preserved',true,
      'boundary_at',v_cutoff
    )
  );

  RETURN jsonb_build_object(
    'success',true,
    'rolled_over',true,
    'daily_close_id',v_close_id,
    'closed_business_date',v_state.business_date,
    'next_business_date',v_next_date,
    'shift_id',v_shift.id,
    'shift_preserved',true,
    'boundary_at',v_cutoff,
    'report',v_report
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.day_close(p_branch_id uuid, p_business_date date DEFAULT CURRENT_DATE)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_uid uuid:=auth.uid();
  v_result jsonb;
  v_state jsonb;
  v_state_date date;
  v_next_date date;
  v_target_date date;
  v_cutoff timestamptz;
  v_max_state_date date;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success',false,'error','AUTH_REQUIRED');
  END IF;
  IF NOT public.is_pos_admin() AND NOT public.can_permission('shifts.day_close') THEN
    RETURN jsonb_build_object('success',false,'error','PERMISSION_DENIED','permission','shifts.day_close');
  END IF;
  IF NOT public.is_pos_admin() AND NOT public.user_may_access_branch(p_branch_id) THEN
    RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH');
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.shifts s
    WHERE s.branch_id=p_branch_id AND s.status='open'
  ) THEN
    RETURN public.rollover_business_day(p_branch_id);
  END IF;

  v_target_date:=COALESCE(p_business_date,(now() AT TIME ZONE 'Africa/Cairo')::date);
  v_cutoff:=private.business_day_fixed_cutoff(p_branch_id,v_target_date);
  v_max_state_date:=private.max_reachable_business_state_date(p_branch_id,now());
  IF v_target_date>v_max_state_date OR (
    COALESCE((SELECT bs.business_day_mode FROM public.branch_settings bs WHERE bs.branch_id=p_branch_id),'fixed_time')='fixed_time'
    AND (v_cutoff IS NULL OR now()<v_cutoff)
  ) THEN
    RETURN jsonb_build_object(
      'success',false,
      'error','BUSINESS_DAY_NOT_FINISHED',
      'business_date',v_target_date,
      'cutoff_at',v_cutoff
    );
  END IF;

  v_result:=public._finalize_day_close(
    p_branch_id,
    v_target_date,
    v_uid
  );

  IF COALESCE((v_result->>'success')::boolean,false) IS TRUE
     AND COALESCE((v_result->>'already_closed')::boolean,false) IS NOT TRUE THEN
    v_state:=public._ensure_business_day_state(p_branch_id);
    v_state_date:=NULLIF(v_state->>'business_date','')::date;

    IF v_state_date=v_target_date THEN
      v_max_state_date:=private.max_reachable_business_state_date(p_branch_id,now());
      v_next_date:=public._next_unclosed_business_date(p_branch_id,v_state_date+1);
      v_next_date:=LEAST(v_next_date,v_max_state_date);

      UPDATE public.business_day_state
      SET business_date=v_next_date,
          started_at=v_cutoff,
          updated_at=now()
      WHERE branch_id=p_branch_id;

      v_result:=v_result || jsonb_build_object(
        'closed_business_date',v_state_date,
        'next_business_date',v_next_date,
        'shift_preserved',false
      );
    END IF;
  END IF;

  RETURN v_result;
END;
$function$;
