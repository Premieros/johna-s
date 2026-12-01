CREATE OR REPLACE FUNCTION public.get_product_sales_summary(p_branch_id uuid, p_from_ts timestamp with time zone, p_to_exclusive_ts timestamp with time zone, p_filters jsonb DEFAULT '{}'::jsonb, p_lang text DEFAULT 'ar'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE result jsonb; invalid boolean;
BEGIN
IF auth.uid() IS NULL THEN RAISE EXCEPTION 'AUTH_REQUIRED'; END IF;
IF p_from_ts IS NULL OR p_to_exclusive_ts IS NULL OR p_from_ts>=p_to_exclusive_ts THEN RAISE EXCEPTION 'REPORT_PERIOD_INVALID'; END IF;
WITH headers AS MATERIALIZED (
 SELECT s.id,s.branch_id,s.total,s.tax_amount,s.refunded_amount FROM sales s
 WHERE (p_branch_id IS NULL OR s.branch_id=p_branch_id) AND s.created_at>=p_from_ts AND s.created_at<p_to_exclusive_ts
 AND s.status IN ('completed','returned','refunded')
 AND (NULLIF(p_filters->>'warehouse','') IS NULL OR s.warehouse_id=NULLIF(p_filters->>'warehouse','')::uuid)
 AND (NULLIF(p_filters->>'cashier','') IS NULL OR s.cashier_id=NULLIF(p_filters->>'cashier','')::uuid)
 AND (NULLIF(p_filters->>'customer','') IS NULL OR s.customer_id=NULLIF(p_filters->>'customer','')::uuid)
 AND (NULLIF(p_filters->>'order_type','') IS NULL OR s.order_type=p_filters->>'order_type')
 AND (NULLIF(p_filters->>'payment_method','') IS NULL OR s.payment_method=p_filters->>'payment_method')
 AND (NULLIF(p_filters->>'status','') IS NULL OR s.status=p_filters->>'status')
 AND (NULLIF(p_filters->>'table','') IS NULL OR s.table_id=NULLIF(p_filters->>'table','')::uuid)
), items AS MATERIALIZED (
 SELECT h.id sale_id,h.branch_id,h.total invoice_total,h.tax_amount invoice_tax,h.refunded_amount invoice_refund,
 i.id,i.product_id,i.unit_name,i.quantity,i.unit_price,i.bonus_quantity,i.refunded_quantity,i.modifiers_snapshot,i.modifier_option_ids,
 greatest(coalesce(i.total,0),0) w,greatest(coalesce(i.refunded_amount,0),0) rw
 FROM headers h JOIN sale_items i ON i.sale_id=h.id
), weights AS (
 SELECT *,sum(w) OVER(PARTITION BY sale_id) sw,sum(rw) OVER(PARTITION BY sale_id) srw FROM items
), shares AS (
 SELECT *,coalesce(round(coalesce(invoice_total,0)*100)*w/nullif(sw,0),0) a,
 coalesce(round(coalesce(invoice_tax,0)*100)*w/nullif(sw,0),0) t,
 coalesce(round(coalesce(invoice_refund,0)*100)*(CASE WHEN srw>0 THEN rw ELSE w END)/nullif(CASE WHEN srw>0 THEN srw ELSE sw END,0),0) r FROM weights
), ranked AS (
 SELECT *,row_number() OVER(PARTITION BY sale_id ORDER BY a-floor(a) DESC,id) ar,
 row_number() OVER(PARTITION BY sale_id ORDER BY t-floor(t) DESC,id) tr,
 row_number() OVER(PARTITION BY sale_id ORDER BY r-floor(r) DESC,id) rr,
 sum(floor(a)) OVER(PARTITION BY sale_id) sa,sum(floor(t)) OVER(PARTITION BY sale_id) st,sum(floor(r)) OVER(PARTITION BY sale_id) sr FROM shares
), allocated AS (
 SELECT *, (floor(a)+CASE WHEN sw>0 AND ar<=round(coalesce(invoice_total,0)*100)-sa THEN 1 ELSE 0 END)/100 orig,
 (floor(t)+CASE WHEN sw>0 AND tr<=round(coalesce(invoice_tax,0)*100)-st THEN 1 ELSE 0 END)/100 tax,
 (floor(r)+CASE WHEN (srw>0 OR sw>0) AND rr<=round(coalesce(invoice_refund,0)*100)-sr THEN 1 ELSE 0 END)/100 refund FROM ranked
), labeled AS (
 SELECT a.*,coalesce(p.name,'') name,coalesce(c.name,CASE WHEN p_lang='ar' THEN 'غير مصنف' ELSE 'Uncategorized' END) category,
 coalesce(CASE WHEN p_lang='ar' THEN k.name_ar ELSE coalesce(nullif(k.name_en,''),k.name_ar) END,CASE WHEN p_lang='ar' THEN 'غير محدد' ELSE 'Unassigned' END) station,
 coalesce(o.signature,'[]'::jsonb) signature,coalesce(o.label,'') options,
 greatest(coalesce(quantity,0)-coalesce(refunded_quantity,0),0) nq,
 coalesce(quantity,0)*coalesce(unit_price,0) gross,least(orig,refund) ref,greatest(orig-least(orig,refund),0) net
 FROM allocated a LEFT JOIN products p ON p.id=a.product_id LEFT JOIN categories c ON c.id=p.category_id LEFT JOIN kitchen_stations k ON k.id=c.kitchen_station_id
 LEFT JOIN LATERAL (SELECT jsonb_agg(jsonb_build_array(x->>'group_id',x->>'option_id',(x->>'price_delta')::numeric) ORDER BY x->>'option_id') signature,
 string_agg(coalesce(CASE WHEN p_lang='en' THEN coalesce(nullif(x->>'group_name_en',''),x->>'group_name') ELSE x->>'group_name' END,'')||': '||coalesce(CASE WHEN p_lang='en' THEN coalesce(nullif(x->>'option_name_en',''),x->>'option_name') ELSE x->>'option_name' END,''),'، ' ORDER BY x->>'option_id') label
 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a.modifiers_snapshot)='array' THEN a.modifiers_snapshot ELSE '[]'::jsonb END) x) o ON true
 WHERE (NULLIF(p_filters->>'product','') IS NULL OR a.product_id=NULLIF(p_filters->>'product','')::uuid)
 AND (NULLIF(p_filters->>'category','') IS NULL OR p.category_id=NULLIF(p_filters->>'category','')::uuid)
 AND (NULLIF(p_filters->>'station','') IS NULL OR coalesce(k.id::text,'unassigned')=p_filters->>'station')
), grouped AS (
 SELECT branch_id,product_id,name,unit_name,category,station,coalesce(product_id,id) identity,
 CASE WHEN p_filters->>'sales_view'='options' THEN signature ELSE '[]'::jsonb END sig,
 min(options) options,count(distinct sale_id) invoice_count,sum(coalesce(bonus_quantity,0)) bonus,sum(coalesce(quantity,0)) sold,sum(coalesce(refunded_quantity,0)) returned,sum(nq) nq,sum(gross) gross,sum(gross-(orig-tax)) discount,sum(tax) tax,sum(ref) refunded,sum(net) net,sum(CASE WHEN orig>0 THEN net*(orig-tax)/orig ELSE 0 END) before_tax
 FROM labeled GROUP BY 1,2,3,4,5,6,7,8
)
SELECT coalesce((SELECT jsonb_agg(jsonb_build_object('branchId',branch_id,'productId',product_id,'name',name,'unit',unit_name,'category',category,'station',station,'options',options,'invoiceCount',invoice_count,'bonusQuantity',bonus,'soldQuantity',sold,'returnedQuantity',returned,'netQuantity',nq,'gross',gross,'discount',discount,'tax',tax,'refunded',refunded,'net',net,'netBeforeTax',before_tax) ORDER BY net DESC,identity) FROM grouped),'[]'::jsonb),
 EXISTS(SELECT 1 FROM headers h WHERE NOT EXISTS(SELECT 1 FROM items i WHERE i.sale_id=h.id))
 OR (p_filters->>'sales_view'='options' AND EXISTS(SELECT 1 FROM labeled l WHERE jsonb_typeof(l.modifiers_snapshot) IS DISTINCT FROM 'array' OR EXISTS(SELECT 1 FROM unnest(l.modifier_option_ids) m WHERE NOT EXISTS(SELECT 1 FROM jsonb_array_elements(l.modifiers_snapshot) x WHERE x->>'option_id'=m::text))))
 INTO result,invalid;
IF invalid THEN RAISE EXCEPTION 'REPORT_DATASET_INCOMPLETE'; END IF;
RETURN result;
END;$function$
;
REVOKE EXECUTE ON FUNCTION public.get_product_sales_summary(uuid,timestamptz,timestamptz,jsonb,text) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.get_product_sales_summary(uuid,timestamptz,timestamptz,jsonb,text) TO authenticated;
