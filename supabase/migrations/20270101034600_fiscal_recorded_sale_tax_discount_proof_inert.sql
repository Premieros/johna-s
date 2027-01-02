-- Prove recorded invoice tax and discount from its original scoped journal.
-- This is not a tax policy recomputation, refund repair or inventory valuation.
BEGIN;
CREATE FUNCTION private.fiscal_late_sale_money_effect(b private.fiscal_owner_program_balance_bundle,e private.fiscal_late_existing_event)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE s public.sales%ROWTYPE;j private.fiscal_late_existing_core_pin%ROWTYPE;net numeric;rev uuid;vat uuid;discount uuid;cash uuid;bank uuid;expected uuid[];n int;goods numeric;source_n int;
BEGIN
 IF b.owner_id IS DISTINCT FROM auth.uid() OR NOT private.fiscal_stage_owner(b.organization_id) OR e.observation_id IS DISTINCT FROM b.observation_id OR e.source_kind<>'sale' OR e.source_role<>'document' OR e.recognition_status<>'recognized_lifecycle' OR e.effective_date IS NULL THEN RETURN NULL;END IF;
 SELECT * INTO s FROM public.sales WHERE id::text=e.source_id AND branch_id=e.branch_id;
 IF NOT FOUND OR COALESCE(s.is_archived,false) OR s.status<>'completed' OR s.created_at IS DISTINCT FROM e.event_at OR s.subtotal IS NULL OR s.subtotal<=0 OR s.tax_amount IS NULL OR s.tax_amount<0 OR s.discount_amount IS NULL OR s.discount_amount<0 OR s.discount_amount>s.subtotal OR s.total IS DISTINCT FROM s.subtotal-s.discount_amount+s.tax_amount OR s.paid_amount IS DISTINCT FROM s.total OR COALESCE(s.refunded_amount,0)<>0 OR COALESCE(s.bonus_amount,0)<>0 OR NOT EXISTS(SELECT 1 FROM public.branches WHERE id=s.branch_id AND organization_id=b.organization_id) THEN RETURN NULL;END IF;
 SELECT count(*)::int,sum(i.total) INTO n,goods FROM public.sale_items i WHERE sale_id=s.id;
 IF n=0 OR goods IS DISTINCT FROM s.subtotal OR EXISTS(SELECT 1 FROM public.sale_items i WHERE i.sale_id=s.id AND (i.quantity<=0 OR i.unit_price<=0 OR i.discount_amount IS DISTINCT FROM 0::numeric OR COALESCE(i.bonus_quantity,0)<>0 OR i.total IS DISTINCT FROM round(i.quantity*i.unit_price,2) OR COALESCE(i.refunded_quantity,0)<>0)) OR md5(jsonb_build_array(to_jsonb(s),(SELECT coalesce(jsonb_agg(to_jsonb(i) ORDER BY i.id),'[]'::jsonb) FROM public.sale_items i WHERE i.sale_id=s.id))::text) IS DISTINCT FROM e.source_digest THEN RETURN NULL;END IF;
 SELECT count(*)::int INTO source_n FROM public.journal_entries x WHERE x.reference_type='sale' AND x.reference_id=s.id;
 IF source_n<>1 THEN RETURN NULL;END IF;
 SELECT pin.* INTO j FROM private.fiscal_late_existing_core_pin pin JOIN public.journal_entries x ON x.id::text=pin.source_id WHERE pin.projection_id=b.core_id AND pin.branch_id=s.branch_id AND pin.source_kind='journal' AND pin.effective_date=e.effective_date AND pin.proof_status='verified_journal' AND x.reference_type='sale' AND x.reference_id=s.id AND x.branch_id=s.branch_id;
 IF NOT FOUND OR j.payload->>'reference_id' IS DISTINCT FROM s.id::text OR j.payload->>'reference_type'<>'sale' OR NOT EXISTS(SELECT 1 FROM public.journal_entries x WHERE x.id::text=j.source_id AND x.branch_id=s.branch_id AND md5(jsonb_build_array(to_jsonb(x),(SELECT coalesce(jsonb_agg(to_jsonb(lx) ORDER BY lx.id),'[]'::jsonb) FROM public.journal_entry_lines lx WHERE lx.journal_entry_id=x.id))::text)=j.source_digest) THEN RETURN NULL;END IF;
 SELECT account_id INTO rev FROM public.account_mappings WHERE branch_id=s.branch_id AND semantic_key='revenue';
 SELECT account_id INTO vat FROM public.account_mappings WHERE branch_id=s.branch_id AND semantic_key='vat_payable';
 SELECT account_id INTO discount FROM public.account_mappings WHERE branch_id=s.branch_id AND semantic_key='discount_given';
 SELECT account_id INTO cash FROM public.account_mappings WHERE branch_id=s.branch_id AND semantic_key='cash';
 SELECT account_id INTO bank FROM public.account_mappings WHERE branch_id=s.branch_id AND semantic_key='bank';
 expected:=ARRAY[rev,vat,discount,cash,bank];
 IF array_position(expected,NULL::uuid) IS NOT NULL OR cardinality(expected)<>(SELECT count(DISTINCT a) FROM unnest(expected)a) THEN RETURN NULL;END IF;
 IF private.fiscal_late_cash_gl_effect(j.payload,rev) IS DISTINCT FROM -s.subtotal OR private.fiscal_late_cash_gl_effect(j.payload,vat) IS DISTINCT FROM -s.tax_amount OR private.fiscal_late_cash_gl_effect(j.payload,discount) IS DISTINCT FROM s.discount_amount OR private.fiscal_late_cash_gl_effect(j.payload,cash)+private.fiscal_late_cash_gl_effect(j.payload,bank) IS DISTINCT FROM s.total THEN RETURN NULL;END IF;
 RETURN jsonb_build_object('recorded_invoice_money_only',true,'original_source_digest',e.source_digest,'journal_pin',j.pin_digest,'recorded_subtotal',s.subtotal,'recorded_discount',s.discount_amount,'recorded_tax',s.tax_amount,'recorded_funding_total',s.total,'updated_tax_policy_used',false,'stock_valuation_certified',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_sale_money_effect(private.fiscal_owner_program_balance_bundle,private.fiscal_late_existing_event) FROM PUBLIC,anon,authenticated,service_role;
DO $coverage$
DECLARE f regprocedure:='private.fiscal_owner_event_coverage(private.fiscal_owner_holdings_evidence_scope,private.fiscal_owner_program_balance_bundle,uuid)'::regprocedure;d text;updated text;
 marker text:=$m$SELECT d.branch_id,d.sale_id,d.work_date,d.pin_digest,ev.source_digest$m$;
 replacement text:=$m$SELECT d.branch_id,d.sale_id,d.work_date,CASE WHEN invoice_money.proof IS NOT NULL THEN md5(jsonb_build_array(d.pin_digest,invoice_money.proof)::text) ELSE d.pin_digest END pin_digest,ev.source_digest$m$;
 source_marker text:=$m$JOIN public.sales s ON s.id::text=d.sale_id AND s.branch_id=d.branch_id
 WHERE ev.source_digest=md5(jsonb_build_array(to_jsonb(s),(SELECT COALESCE(jsonb_agg(to_jsonb(i) ORDER BY i.id),'[]'::jsonb) FROM public.sale_items i WHERE i.sale_id=s.id))::text)$m$;
 source_replacement text:=$m$JOIN public.sales s ON s.id::text=d.sale_id AND s.branch_id=d.branch_id
 LEFT JOIN LATERAL (SELECT private.fiscal_late_sale_money_effect(b,ev) proof WHERE COALESCE(s.tax_amount,0)>0 OR COALESCE(s.discount_amount,0)>0)invoice_money ON true
 WHERE ev.source_digest=md5(jsonb_build_array(to_jsonb(s),(SELECT COALESCE(jsonb_agg(to_jsonb(i) ORDER BY i.id),'[]'::jsonb) FROM public.sale_items i WHERE i.sale_id=s.id))::text)
 AND ((COALESCE(s.tax_amount,0)=0 AND COALESCE(s.discount_amount,0)=0) OR invoice_money.proof IS NOT NULL)$m$;
BEGIN
 SELECT pg_get_functiondef(f) INTO d;
 IF md5(d)<>'36ee56dc5b67cd1d117066f0ad7e65f6' OR (length(d)-length(replace(d,marker,'')))/length(marker)<>1 OR (length(d)-length(replace(d,source_marker,'')))/length(source_marker)<>1 THEN RAISE EXCEPTION 'FISCAL_SALE_MONEY_COVERAGE_DRIFT';END IF;
 updated:=replace(replace(d,marker,replacement),source_marker,source_replacement);EXECUTE updated;
 IF replace(replace(pg_get_functiondef(f),replacement,marker),source_replacement,source_marker) IS DISTINCT FROM d THEN RAISE EXCEPTION 'FISCAL_SALE_MONEY_COVERAGE_DRIFT';END IF;
END $coverage$;
COMMIT;
