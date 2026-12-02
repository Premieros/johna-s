CREATE OR REPLACE FUNCTION public.get_recorded_consumption_report(p_branch_id uuid, p_from_date date, p_to_date date, p_search text DEFAULT ''::text, p_page integer DEFAULT 0, p_page_size integer DEFAULT 100)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE v_from date:=public.history_clamp_from(p_from_date); v_to date:=public.history_clamp_to(p_to_date); result jsonb;
BEGIN
IF auth.uid() IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
IF NOT (public.can_permission('reports.view') AND public.can_permission('reports.costing')) THEN RAISE EXCEPTION 'PERMISSION_DENIED:reports.costing'; END IF;
IF p_branch_id IS NOT NULL AND NOT public.user_may_access_branch(p_branch_id) THEN RAISE EXCEPTION 'BRANCH_ACCESS_DENIED'; END IF;
IF v_from IS NULL OR v_to IS NULL OR v_to<v_from OR v_to-v_from>366 OR p_page IS NULL OR p_page<0 OR p_page_size IS NULL OR p_page_size NOT BETWEEN 1 AND 5000 THEN RAISE EXCEPTION 'INVALID_REPORT_OPTIONS'; END IF;
WITH quantities AS MATERIALIZED (
 SELECT il.branch_id,il.raw_material_id,
 sum(CASE WHEN il.entry_type IN ('sale','kitchen_send') AND il.quantity<0 THEN -il.quantity ELSE 0 END) consumed_quantity,
 sum(CASE WHEN il.entry_type IN ('refund','kitchen_void') AND il.quantity>0 THEN il.quantity ELSE 0 END) returned_quantity,
 sum(CASE WHEN il.entry_type IN ('sale','kitchen_send') AND il.quantity<0 THEN abs(coalesce(il.total_cost,0)) WHEN il.entry_type IN ('refund','kitchen_void') AND il.quantity>0 THEN -abs(coalesce(il.total_cost,0)) ELSE 0 END) consumption_value,
 count(*) FILTER (WHERE il.quantity<>0 AND coalesce(il.total_cost,0)=0) zero_cost_movements
 FROM inventory_ledger il WHERE il.raw_material_id IS NOT NULL
 AND (p_branch_id IS NULL OR il.branch_id=p_branch_id)
 AND il.created_at>=v_from::timestamp AT TIME ZONE 'Africa/Cairo' AND il.created_at<(v_to+1)::timestamp AT TIME ZONE 'Africa/Cairo'
 AND ((il.entry_type IN ('sale','kitchen_send') AND il.reference_type IN ('sale','kitchen_send') AND il.quantity<0) OR (il.entry_type IN ('refund','kitchen_void') AND il.reference_type IN ('sale','refund','kitchen_send') AND il.quantity>0))
 GROUP BY il.branch_id,il.raw_material_id
), rows AS MATERIALIZED (
 SELECT q.*,b.name branch_name,rm.name raw_material_name,rm.code raw_material_code,coalesce(mu.symbol,mu.code,mu.name,'') unit_name,
 q.consumed_quantity-q.returned_quantity net_quantity,0::numeric waste_quantity,
 NULL::numeric unit_price,'recorded_ledger'::text price_source,NULL::timestamptz price_date,NULL::text price_reference,
 q.zero_cost_movements>0 price_missing,NULL::uuid product_id,NULL::text product_name
 FROM quantities q JOIN raw_materials rm ON rm.id=q.raw_material_id AND rm.branch_id=q.branch_id JOIN branches b ON b.id=q.branch_id LEFT JOIN measurement_units mu ON mu.id=rm.unit_id
 WHERE coalesce(p_search,'')='' OR concat_ws(' ',rm.name,rm.code,b.name) ILIKE '%'||p_search||'%'
), page AS (SELECT * FROM rows ORDER BY branch_name,raw_material_name,branch_id,raw_material_id LIMIT p_page_size OFFSET p_page::bigint*p_page_size)
SELECT jsonb_build_object('rows',coalesce((SELECT jsonb_agg(to_jsonb(p)) FROM page p),'[]'::jsonb),'summary',(SELECT jsonb_build_object('count',count(*),'total',coalesce(sum(consumption_value),0),'unpriced_count',count(*) FILTER(WHERE price_missing),'unattributed_count',0,'complete',count(*) FILTER(WHERE price_missing)=0) FROM rows),'pricing_basis','recorded_ledger','from',v_from,'to',v_to,'generated_at',statement_timestamp()) INTO result;
RETURN result;
END;$function$
;
REVOKE EXECUTE ON FUNCTION public.get_recorded_consumption_report(uuid,date,date,text,integer,integer) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.get_recorded_consumption_report(uuid,date,date,text,integer,integer) TO authenticated;
