-- Read recorded movement quantities and valuations; never join live recipes or prices.
-- A missing historical source is displayed as unattributed, not allocated or fabricated.
CREATE FUNCTION public.get_recorded_consumption_breakdown(
 p_branch_id uuid, p_from_date date, p_to_date date, p_group_by text,
 p_search text DEFAULT '', p_page integer DEFAULT 0, p_page_size integer DEFAULT 100
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path = public, pg_temp AS $function$
DECLARE
 v_from date := public.history_clamp_from(p_from_date);
 v_to date := public.history_clamp_to(p_to_date);
 v_start timestamptz;
 v_end timestamptz;
 v_branches uuid[];
 v_result jsonb;
BEGIN
 IF auth.uid() IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
 IF NOT (public.can_permission('reports.view') AND public.can_permission('reports.costing')) THEN
  RAISE EXCEPTION 'PERMISSION_DENIED:reports.costing';
 END IF;
 IF p_branch_id IS NOT NULL AND NOT public.user_may_access_branch(p_branch_id) THEN
  RAISE EXCEPTION 'BRANCH_ACCESS_DENIED';
 END IF;
 IF v_from IS NULL OR v_to IS NULL OR v_to < v_from OR v_to-v_from > 366
  OR p_group_by IS NULL OR p_group_by NOT IN ('product','unit')
  OR p_page IS NULL OR p_page < 0 OR p_page_size IS NULL OR p_page_size NOT BETWEEN 1 AND 5000 THEN
  RAISE EXCEPTION 'INVALID_REPORT_OPTIONS';
 END IF;
 v_start := v_from::timestamp AT TIME ZONE 'Africa/Cairo';
 v_end := (v_to+1)::timestamp AT TIME ZONE 'Africa/Cairo';
 SELECT ARRAY(SELECT id FROM public.branches
  WHERE (p_branch_id IS NULL OR id=p_branch_id) AND public.user_may_access_branch(id)) INTO v_branches;
 WITH movements AS MATERIALIZED (
  SELECT il.branch_id,il.raw_material_id item_id,il.quantity,abs(il.total_cost) cost,
   il.reference_type,il.reference_id,NULL::uuid source_sale_item_id
  FROM public.inventory_ledger il
  WHERE p_group_by='product' AND il.branch_id=ANY(v_branches) AND il.raw_material_id IS NOT NULL
   AND il.created_at>=v_start AND il.created_at<v_end
   AND EXISTS (SELECT 1 FROM public.raw_materials rm WHERE rm.id=il.raw_material_id AND rm.branch_id=il.branch_id)
   AND ((il.entry_type IN ('sale','kitchen_send') AND il.reference_type IN ('sale','kitchen_send') AND il.quantity<0)
    OR (il.entry_type IN ('refund','kitchen_void') AND il.reference_type IN ('sale','refund','kitchen_send') AND il.quantity>0))
  UNION ALL
  SELECT iue.branch_id,iue.unit_id,iue.quantity,NULL::numeric,
   iue.reference_type,iue.reference_id,iue.source_sale_item_id
  FROM public.inventory_unit_entries iue
  WHERE p_group_by='unit' AND iue.branch_id=ANY(v_branches)
   AND EXISTS (SELECT 1 FROM public.inventory_units unit WHERE unit.id=iue.unit_id AND unit.unit_type='manufactured'
     AND (unit.branch_id=iue.branch_id OR unit.branch_id IS NULL))
   AND iue.created_at>=v_start AND iue.created_at<v_end
   AND ((iue.entry_type IN ('sale','kitchen_send') AND iue.reference_type IN ('sale','kitchen_send') AND iue.quantity<0)
    OR (iue.entry_type IN ('refund','kitchen_void') AND iue.reference_type IN ('sale','refund','kitchen_send') AND iue.quantity>0))
 ), sources AS MATERIALIZED (
  SELECT DISTINCT branch_id,reference_type,reference_id,source_sale_item_id FROM movements
 ), attribution AS MATERIALIZED (
  SELECT k.*,
   coalesce(si.product_id,oi.product_id,settled.product_id,only_product.product_id) product_id
  FROM sources k
  LEFT JOIN public.order_kitchen_inventory_events e
   ON k.reference_type='kitchen_send' AND e.id=k.reference_id AND e.branch_id=k.branch_id
  LEFT JOIN public.order_items oi ON oi.id=e.order_item_id AND oi.order_id=e.order_id
  LEFT JOIN public.sales s ON s.id=CASE WHEN k.reference_type='sale' THEN k.reference_id ELSE e.settled_sale_id END
   AND s.branch_id=k.branch_id
  LEFT JOIN public.sale_items si ON si.id=k.source_sale_item_id AND si.sale_id=s.id
  LEFT JOIN LATERAL (
   SELECT (array_agg(DISTINCT line.product_id) FILTER(WHERE line.product_id IS NOT NULL))[1] product_id
   FROM public.sale_items line WHERE e.id IS NOT NULL AND oi.product_id IS NULL
    AND line.sale_id=s.id AND line.source_order_item_id=e.order_item_id
   HAVING count(*)>0 AND count(line.product_id)=count(*) AND count(DISTINCT line.product_id)=1
  ) settled ON true
  LEFT JOIN LATERAL (
   SELECT (array_agg(DISTINCT line.product_id) FILTER(WHERE line.product_id IS NOT NULL))[1] product_id
   FROM public.sale_items line WHERE k.reference_type='sale' AND k.source_sale_item_id IS NULL
    AND line.sale_id=s.id
   HAVING count(*)>0 AND count(line.product_id)=count(*) AND count(DISTINCT line.product_id)=1
  ) only_product ON true
 ), quantities AS MATERIALIZED (
  SELECT m.branch_id,m.item_id,a.product_id,
   sum(greatest(-m.quantity,0)) consumed_quantity,
   sum(greatest(m.quantity,0)) returned_quantity,
   -sum(m.quantity) net_quantity,
   sum(CASE WHEN m.quantity<0 THEN m.cost ELSE -m.cost END) consumption_value,
   coalesce(bool_or(m.cost=0),false) price_missing
  FROM movements m LEFT JOIN attribution a ON a.branch_id=m.branch_id AND a.reference_type=m.reference_type
   AND a.reference_id=m.reference_id AND a.source_sale_item_id IS NOT DISTINCT FROM m.source_sale_item_id
  GROUP BY m.branch_id,m.item_id,a.product_id
 ), rows AS MATERIALIZED (
  SELECT q.branch_id,b.name branch_name,q.product_id,p.name product_name,
   CASE WHEN p_group_by='product' THEN q.item_id END raw_material_id,rm.name raw_material_name,rm.code raw_material_code,
   CASE WHEN p_group_by='unit' THEN q.item_id END inventory_unit_id,iu.name inventory_unit_name,iu.code inventory_unit_code,
   coalesce(mu.symbol,mu.code,mu.name,'') unit_name,
   q.consumed_quantity,q.returned_quantity,q.net_quantity,q.consumption_value,q.price_missing,
   0::numeric waste_quantity,NULL::numeric unit_price,'recorded_ledger'::text price_source,
   NULL::timestamptz price_date,NULL::text price_reference
  FROM quantities q JOIN public.branches b ON b.id=q.branch_id
  LEFT JOIN public.products p ON p.id=q.product_id AND (p.branch_id=q.branch_id OR p.branch_id IS NULL)
  LEFT JOIN public.raw_materials rm ON p_group_by='product' AND rm.id=q.item_id AND rm.branch_id=q.branch_id
  LEFT JOIN public.measurement_units mu ON mu.id=rm.unit_id
  LEFT JOIN public.inventory_units iu ON p_group_by='unit' AND iu.id=q.item_id AND (iu.branch_id=q.branch_id OR iu.branch_id IS NULL)
  WHERE coalesce(p_search,'')='' OR concat_ws(' ',b.name,p.name,rm.name,rm.code,iu.name,iu.code) ILIKE '%'||p_search||'%'
 ), page AS MATERIALIZED (
  SELECT r.*,row_number() OVER (ORDER BY branch_name,product_name NULLS FIRST,coalesce(raw_material_name,inventory_unit_name),
   branch_id,product_id NULLS FIRST,coalesce(raw_material_id,inventory_unit_id)) sort_position
  FROM rows r ORDER BY sort_position LIMIT p_page_size OFFSET p_page::bigint*p_page_size
 ), totals AS (
  SELECT count(*) n,coalesce(sum(consumption_value),0) amount,
   count(*) FILTER(WHERE price_missing) zero_cost,
   count(*) FILTER(WHERE product_id IS NULL) unattributed
  FROM rows
 ), payload AS (
  SELECT coalesce(jsonb_agg(to_jsonb(page)-'sort_position' ORDER BY sort_position),'[]'::jsonb) items FROM page
 )
 SELECT jsonb_build_object(
  'rows',CASE WHEN p_group_by='product' THEN items ELSE '[]'::jsonb END,
  'manufactured_units',CASE WHEN p_group_by='unit' THEN items END,
  'manufactured_unit_count',CASE WHEN p_group_by='unit' THEN n END,
  'summary',jsonb_build_object('count',n,'total',amount,'unpriced_count',zero_cost,
   'unattributed_count',unattributed,'complete',unattributed=0),
  'pricing_basis','recorded_ledger','from',v_from,'to',v_to,'generated_at',statement_timestamp()
 ) INTO v_result FROM totals CROSS JOIN payload;
 RETURN v_result;
END;
$function$;
REVOKE ALL ON FUNCTION public.get_recorded_consumption_breakdown(uuid,date,date,text,text,integer,integer) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.get_recorded_consumption_breakdown(uuid,date,date,text,text,integer,integer) TO authenticated;
