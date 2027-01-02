-- Read-only cumulative proof of original untaxed, undiscounted refunds.
-- Never repair a drawer, tender, item, journal or tax residual; incompatible
-- and shiftless/cross-period sources remain unresolved.
BEGIN;
CREATE FUNCTION private.fiscal_late_cumulative_refund_effect(b private.fiscal_owner_program_balance_bundle,e private.fiscal_late_existing_event,p_sale_pin text)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE s public.sales%ROWTYPE;original private.fiscal_late_cash_reconciliation_pin%ROWTYPE;k private.fiscal_late_cash_reconciliation_pin%ROWTYPE;expected_ids text[];all_ids text[]:=ARRAY[]::text[];group_ids text[];source_digest text;group_digests jsonb:='[]';refund_methods jsonb;original_methods jsonb;payment_methods jsonb;payment_refunds jsonb;item_refund numeric;n int;v record;
BEGIN
 IF b.owner_id IS DISTINCT FROM auth.uid() OR NOT private.fiscal_stage_owner(b.organization_id) OR e.observation_id IS DISTINCT FROM b.observation_id OR e.source_kind<>'sale' OR e.source_role<>'document' OR e.recognition_status<>'recognized_lifecycle' OR e.effective_date IS NULL THEN RETURN NULL;END IF;
 SELECT * INTO s FROM public.sales WHERE id::text=e.source_id AND branch_id=e.branch_id;
 IF NOT FOUND OR s.refunded_amount IS NULL OR s.refunded_amount<=0 OR s.refunded_amount>s.total OR s.status NOT IN('completed','returned') OR COALESCE(s.is_archived,false) OR s.tax_amount IS DISTINCT FROM 0::numeric OR s.discount_amount IS DISTINCT FROM 0::numeric OR COALESCE(s.bonus_amount,0)<>0 OR s.total IS DISTINCT FROM s.subtotal OR NOT EXISTS(SELECT 1 FROM public.branches WHERE id=s.branch_id AND organization_id=b.organization_id) OR md5(jsonb_build_array(to_jsonb(s),(SELECT coalesce(jsonb_agg(to_jsonb(i) ORDER BY i.id),'[]'::jsonb) FROM public.sale_items i WHERE i.sale_id=s.id))::text) IS DISTINCT FROM e.source_digest THEN RETURN NULL;END IF;
 SELECT count(*)::int,sum(i.refunded_amount) INTO n,item_refund FROM public.sale_items i WHERE i.sale_id=s.id;
 IF n=0 OR item_refund IS DISTINCT FROM s.refunded_amount OR EXISTS(SELECT 1 FROM public.sale_items i WHERE i.sale_id=s.id AND (i.quantity<=0 OR i.unit_price<=0 OR i.discount_amount IS DISTINCT FROM 0::numeric OR COALESCE(i.bonus_quantity,0)<>0 OR i.refunded_quantity IS NULL OR i.refunded_quantity<0 OR i.refunded_quantity>i.quantity OR i.refunded_amount IS DISTINCT FROM round(i.refunded_quantity*i.unit_price,2))) THEN RETURN NULL;END IF;
 IF s.status='returned' AND (s.refunded_amount IS DISTINCT FROM s.total OR EXISTS(SELECT 1 FROM public.sale_items i WHERE i.sale_id=s.id AND i.refunded_quantity IS DISTINCT FROM i.quantity)) THEN RETURN NULL; END IF;
 SELECT * INTO original FROM private.fiscal_late_cash_reconciliation_pin WHERE reconciliation_id=b.cash_id AND family='drawer' AND status='verified' AND pin_digest=p_sale_pin AND payload->>'branch_id'=s.branch_id::text AND payload->>'reference_id'=s.id::text AND payload->>'operation_type'='sale' AND payload->>'classification'='linked_sale_or_refund';
 IF NOT FOUND OR jsonb_typeof(original.payload->'effects')<>'array' THEN RETURN NULL;END IF;
 SELECT coalesce(jsonb_object_agg(method,amount),'{}'::jsonb) INTO original_methods FROM(SELECT x->>'method' method,sum((x->>'amount')::numeric) amount FROM jsonb_array_elements(original.payload->'effects')x GROUP BY 1)q;
 IF EXISTS(SELECT 1 FROM jsonb_each_text(original_methods)x WHERE x.value::numeric<=0) OR (SELECT sum(x.value::numeric) FROM jsonb_each_text(original_methods)x) IS DISTINCT FROM s.total THEN RETURN NULL;END IF;
 SELECT array_agg(id::text ORDER BY id::text) INTO expected_ids FROM public.shift_operations WHERE reference_type='refund' AND reference_id=s.id AND operation_type='refund';
 IF expected_ids IS NULL THEN RETURN NULL;END IF;
 FOR k IN SELECT * FROM private.fiscal_late_cash_reconciliation_pin WHERE reconciliation_id=b.cash_id AND family='drawer' AND status='verified' AND payload->>'branch_id'=s.branch_id::text AND payload->>'reference_id'=s.id::text AND payload->>'operation_type'='refund' AND payload->>'classification'='linked_sale_or_refund' ORDER BY source_key LOOP
  SELECT array_agg(id ORDER BY id) INTO group_ids FROM jsonb_array_elements_text(k.payload->'source_ids')x(id);
  IF group_ids IS NULL OR cardinality(group_ids)<>(SELECT count(DISTINCT x) FROM unnest(group_ids)x) OR EXISTS(SELECT 1 FROM unnest(group_ids)x WHERE x=ANY(all_ids)) OR NOT group_ids<@expected_ids THEN RETURN NULL;END IF;
  SELECT md5(jsonb_agg(jsonb_build_array(x.source_id,x.source_digest) ORDER BY x.source_id)::text) INTO source_digest FROM private.fiscal_late_existing_event x WHERE x.observation_id=b.observation_id AND x.branch_id=s.branch_id AND x.source_kind='drawer' AND x.source_id=ANY(group_ids) AND x.recognition_status='recognized_new';
  IF source_digest IS DISTINCT FROM k.source_digest OR jsonb_typeof(k.payload->'effects')<>'array' OR EXISTS(SELECT 1 FROM jsonb_array_elements(k.payload->'effects')x WHERE (x->>'amount')::numeric>=0 OR NOT (original_methods ? (x->>'method'))) THEN RETURN NULL;END IF;
  all_ids:=all_ids||group_ids;group_digests:=group_digests||jsonb_build_array(k.pin_digest);
 END LOOP;
 IF (SELECT array_agg(x ORDER BY x) FROM unnest(all_ids)x) IS DISTINCT FROM expected_ids THEN RETURN NULL;END IF;
 SELECT coalesce(jsonb_object_agg(method,amount),'{}'::jsonb) INTO refund_methods FROM(SELECT x->>'method' method,-sum((x->>'amount')::numeric) amount FROM private.fiscal_late_cash_reconciliation_pin p CROSS JOIN LATERAL jsonb_array_elements(p.payload->'effects')x WHERE p.reconciliation_id=b.cash_id AND p.family='drawer' AND p.status='verified' AND p.pin_digest IN(SELECT jsonb_array_elements_text(group_digests)) GROUP BY 1)q;
 IF (SELECT sum(x.value::numeric) FROM jsonb_each_text(refund_methods)x) IS DISTINCT FROM s.refunded_amount OR EXISTS(SELECT 1 FROM jsonb_each_text(refund_methods)x WHERE x.value::numeric<=0 OR x.value::numeric>(original_methods->>x.key)::numeric) OR (s.refunded_amount=s.total AND s.status<>'returned') THEN RETURN NULL;END IF;
 IF EXISTS(SELECT 1 FROM public.sale_payments WHERE sale_id=s.id) THEN
  IF EXISTS(SELECT 1 FROM public.sale_payments p WHERE p.sale_id=s.id AND (p.branch_id IS DISTINCT FROM s.branch_id OR p.amount<=0 OR p.refunded_amount IS NULL OR p.refunded_amount<0 OR p.refunded_amount>p.amount OR private.fiscal_late_drawer_method(p.payment_method) IS NULL OR NOT EXISTS(SELECT 1 FROM private.fiscal_late_existing_event x WHERE x.observation_id=b.observation_id AND x.branch_id=s.branch_id AND x.source_kind='sale_payment' AND x.source_id=p.id::text AND x.source_digest=md5(to_jsonb(p)::text) AND x.recognition_status='recognized_lifecycle'))) THEN RETURN NULL;END IF;
  SELECT jsonb_object_agg(method,amount),jsonb_object_agg(method,refunded) INTO payment_methods,payment_refunds FROM(SELECT private.fiscal_late_drawer_method(payment_method) method,sum(amount) amount,sum(refunded_amount) refunded FROM public.sale_payments WHERE sale_id=s.id GROUP BY 1)q;
  IF payment_methods IS DISTINCT FROM original_methods OR EXISTS(SELECT 1 FROM jsonb_each_text(payment_refunds)x WHERE x.value::numeric IS DISTINCT FROM COALESCE((refund_methods->>x.key)::numeric,0)) THEN RETURN NULL;END IF;
 ELSE
  IF private.fiscal_late_drawer_method(s.payment_method) IS NULL OR (SELECT count(*) FROM jsonb_object_keys(original_methods))<>1 OR NOT(original_methods ? private.fiscal_late_drawer_method(s.payment_method)) THEN RETURN NULL;END IF;
 END IF;
 RETURN jsonb_build_object('recorded_cumulative_refund_only',true,'original_source_digest',e.source_digest,'original_sale_pin',p_sale_pin,'refund_group_digest',md5(group_digests::text),'recorded_refunded_total',s.refunded_amount,'recorded_original_total',s.total,'recorded_refund_methods',refund_methods,'tax_policy_certified',false,'ledger_repaired',false,'source_replayed',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_cumulative_refund_effect(private.fiscal_owner_program_balance_bundle,private.fiscal_late_existing_event,text) FROM PUBLIC,anon,authenticated,service_role;
DO $coverage$
DECLARE f regprocedure:='private.fiscal_owner_event_coverage(private.fiscal_owner_holdings_evidence_scope,private.fiscal_owner_program_balance_bundle,uuid)'::regprocedure;d text;updated text;x record;
BEGIN
 SELECT pg_get_functiondef(f) INTO d;
 IF md5(d)<>'6afa94141341b03e11a317a1fd4a3d98' THEN RAISE EXCEPTION 'FISCAL_CUMULATIVE_REFUND_COVERAGE_DRIFT';END IF;
 updated:=d;
 FOR x IN SELECT * FROM (VALUES
 ($m$CASE WHEN invoice_money.proof IS NOT NULL THEN md5(jsonb_build_array(d.pin_digest,invoice_money.proof)::text) ELSE d.pin_digest END pin_digest$m$,$m$CASE WHEN invoice_money.proof IS NOT NULL OR refund_total.proof IS NOT NULL THEN md5(jsonb_build_array(d.pin_digest,invoice_money.proof,refund_total.proof)::text) ELSE d.pin_digest END pin_digest$m$),
 ($m$invoice_money ON true
 WHERE ev.source_digest$m$,$m$invoice_money ON true
 LEFT JOIN LATERAL (SELECT private.fiscal_late_cumulative_refund_effect(b,ev,d.pin_digest) proof WHERE COALESCE(s.refunded_amount,0)>0 OR EXISTS(SELECT 1 FROM public.shift_operations so WHERE so.reference_type='refund' AND so.reference_id=s.id AND so.operation_type='refund'))refund_total ON true
 WHERE ev.source_digest$m$),
 ($m$OR invoice_money.proof IS NOT NULL)
 ), sale_tender$m$,$m$OR invoice_money.proof IS NOT NULL)
 AND ((COALESCE(s.refunded_amount,0)=0 AND NOT EXISTS(SELECT 1 FROM public.shift_operations so WHERE so.reference_type='refund' AND so.reference_id=s.id AND so.operation_type='refund')) OR refund_total.proof IS NOT NULL)
 ), sale_tender$m$)
 )v(marker,replacement) LOOP
  IF (length(updated)-length(replace(updated,x.marker,'')))/length(x.marker)<>1 THEN RAISE EXCEPTION 'FISCAL_CUMULATIVE_REFUND_COVERAGE_DRIFT';END IF;
  updated:=replace(updated,x.marker,x.replacement);
 END LOOP;
 EXECUTE updated;
END $coverage$;
COMMIT;
