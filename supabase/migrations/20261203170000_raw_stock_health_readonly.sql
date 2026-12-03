-- Draft: Johna's native raw-material balances + recorded quantities only.
-- No inventory writes, order/recipe reconstruction, pricing or CI-only objects.
CREATE FUNCTION public.get_raw_stock_health(p_branch_id uuid, p_mode text, p_offset integer DEFAULT 0)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = ''
AS $fn$
DECLARE
  v_today date := public.history_business_date();
  v_from date := v_today - 30;
  v_count bigint;
  v_payload jsonb;
BEGIN
  IF auth.uid() IS NULL OR p_branch_id IS NULL
    OR public.user_may_access_branch(p_branch_id) IS NOT TRUE
    OR public.can_permission('inventory.view') IS NOT TRUE
    OR public.can_permission('inventory.ledger.view') IS NOT TRUE
    OR public.can_permission('history.unlimited') IS NOT TRUE THEN
    RAISE EXCEPTION 'RAW_STOCK_HEALTH_ACCESS_DENIED' USING ERRCODE = '42501';
  END IF;
  IF p_mode IS NULL OR p_mode NOT IN ('cover','idle') OR p_offset IS NULL OR p_offset NOT BETWEEN 0 AND 5000 THEN
    RAISE EXCEPTION 'RAW_STOCK_HEALTH_INVALID_OPTIONS' USING ERRCODE = '22023';
  END IF;

  WITH recent AS MATERIALIZED (
    -- Existing branch_id/created_at index; cap the input before aggregation.
    -- If this fence is exceeded, reject the entire report (no partial metrics).
    SELECT l.raw_material_id, l.quantity, l.entry_type, l.reference_type
    FROM public.inventory_ledger l
    WHERE l.branch_id = p_branch_id
      AND l.created_at >= (v_from::timestamp AT TIME ZONE 'Africa/Cairo')
      AND l.created_at < (v_today::timestamp AT TIME ZONE 'Africa/Cairo')
    LIMIT 100001
  ), size AS (
    SELECT count(*) AS input_rows FROM recent
  ), demand AS (
    SELECT r.raw_material_id, greatest(-sum(r.quantity),0) AS net_issued,
           bool_or(r.quantity < 0) AS had_issue
    FROM recent r
    WHERE r.raw_material_id IS NOT NULL
      AND ((r.entry_type = 'sale' AND r.reference_type = 'sale' AND r.quantity < 0)
        OR (r.entry_type = 'kitchen_send' AND r.reference_type = 'kitchen_send' AND r.quantity < 0)
        OR (r.entry_type = 'production' AND r.reference_type = 'production' AND r.quantity < 0)
        OR (r.entry_type = 'refund' AND r.reference_type IN ('sale','refund','sale_refund') AND r.quantity > 0)
        OR (r.entry_type = 'kitchen_void' AND r.reference_type = 'kitchen_send' AND r.quantity > 0))
    GROUP BY r.raw_material_id
  ), results AS (
    SELECT m.id, m.name, m.code, coalesce(u.symbol,u.code,u.name,'') AS unit,
      b.quantity AS on_hand, coalesce(d.net_issued,0) AS net_issued,
      CASE WHEN d.net_issued > 0 THEN round(greatest(b.quantity,0) * 30 / d.net_issued,1) END AS cover_days
    FROM size s
    JOIN public.raw_material_inventory b ON s.input_rows <= 100000 AND b.branch_id = p_branch_id
    JOIN public.raw_materials m ON m.id = b.raw_material_id AND m.branch_id = b.branch_id
    LEFT JOIN public.measurement_units u ON u.id = m.unit_id
    LEFT JOIN demand d ON d.raw_material_id = m.id
    WHERE (p_mode = 'cover' AND d.net_issued > 0)
       OR (p_mode = 'idle' AND b.quantity > 0 AND NOT coalesce(d.had_issue,false))
    ORDER BY cover_days NULLS LAST, m.name, m.id
    LIMIT 51 OFFSET p_offset
  )
  SELECT s.input_rows,
    jsonb_build_object('branch_id',p_branch_id,'from',v_from,'to',v_today-1,
      'rows',coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.cover_days NULLS LAST,r.name,r.id) FROM results r),'[]'::jsonb))
  INTO v_count,v_payload FROM size s;

  IF v_count > 100000 THEN
    RAISE EXCEPTION 'RAW_STOCK_HEALTH_VOLUME_LIMIT' USING ERRCODE = '54000';
  END IF;
  RETURN v_payload;
END;
$fn$;

REVOKE ALL ON FUNCTION public.get_raw_stock_health(uuid,text,integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_raw_stock_health(uuid,text,integer) TO authenticated;
