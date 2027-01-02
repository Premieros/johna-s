-- A stock_transactions product purchase row is source metadata only when it
-- uniquely mirrors an already independently proven original inventory ledger.
-- The mirror never creates an additional quantity, GL or financial effect.
BEGIN;
CREATE FUNCTION private.fiscal_late_direct_purchase_stock_mirror_metadata(b private.fiscal_owner_program_balance_bundle,e private.fiscal_late_existing_event,p_verified_purchase_proof jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE t public.stock_transactions%ROWTYPE;l public.inventory_ledger%ROWTYPE;parent private.fiscal_late_existing_event%ROWTYPE;k private.fiscal_late_existing_core_pin%ROWTYPE;proof jsonb;
BEGIN
 IF b.owner_id IS DISTINCT FROM auth.uid() OR NOT private.fiscal_stage_owner(b.organization_id) OR e.observation_id IS DISTINCT FROM b.observation_id OR e.source_kind<>'stock_transaction' OR e.source_role<>'movement' OR e.recognition_status<>'recognized_new' OR e.effective_date IS NULL THEN RETURN NULL;END IF;
 SELECT * INTO t FROM public.stock_transactions WHERE id::text=e.source_id AND branch_id=e.branch_id;
 IF NOT FOUND OR t.transaction_type<>'purchase' OR t.reference_type<>'purchase' OR t.component_flow IS DISTINCT FROM false OR t.reference_id IS NULL OR t.warehouse_id IS NULL OR t.quantity<=0 OR t.unit_cost IS NULL OR t.unit_cost<=0 OR t.before_quantity+t.quantity IS DISTINCT FROM t.after_quantity OR t.created_at IS DISTINCT FROM e.event_at OR t.created_by IS NULL OR md5(to_jsonb(t)::text) IS DISTINCT FROM e.source_digest THEN RETURN NULL;END IF;
 SELECT * INTO parent FROM private.fiscal_late_existing_event WHERE observation_id=b.observation_id AND branch_id=t.branch_id AND source_kind='purchase' AND source_role='document' AND source_id=t.reference_id::text;
 IF NOT FOUND OR parent.recognition_status<>'recognized_lifecycle' OR parent.effective_date IS DISTINCT FROM e.effective_date THEN RETURN NULL;END IF;
 proof:=p_verified_purchase_proof;
 IF proof IS NULL OR proof->>'document_digest' IS DISTINCT FROM parent.source_digest OR proof->>'recorded_effects_only' IS DISTINCT FROM 'true' OR NOT EXISTS(SELECT 1 FROM public.purchases p WHERE p.id=t.reference_id AND p.branch_id=t.branch_id AND md5(to_jsonb(p)::text)=parent.source_digest) OR NOT EXISTS(SELECT 1 FROM private.fiscal_late_existing_core_pin j WHERE j.projection_id=b.core_id AND j.branch_id=t.branch_id AND j.source_kind='journal' AND j.proof_status='verified_journal' AND j.effective_date=e.effective_date AND j.pin_digest=proof->>'journal_pin' AND j.payload->>'reference_type'='purchase' AND j.payload->>'reference_id'=t.reference_id::text) THEN RETURN NULL;END IF;
 IF (SELECT count(*) FROM public.inventory_ledger x WHERE x.reference_type='purchase' AND x.reference_id=t.reference_id AND x.entry_type='purchase' AND x.branch_id=t.branch_id AND x.product_id=t.product_id AND x.raw_material_id IS NULL AND x.warehouse_id=t.warehouse_id AND x.quantity=t.quantity AND x.before_qty=t.before_quantity AND x.after_qty=t.after_quantity AND x.unit_cost=t.unit_cost AND x.created_at=t.created_at AND x.created_by=t.created_by)<>1 THEN RETURN NULL;END IF;
 SELECT * INTO l FROM public.inventory_ledger x WHERE x.reference_type='purchase' AND x.reference_id=t.reference_id AND x.entry_type='purchase' AND x.branch_id=t.branch_id AND x.product_id=t.product_id AND x.raw_material_id IS NULL AND x.warehouse_id=t.warehouse_id AND x.quantity=t.quantity AND x.before_qty=t.before_quantity AND x.after_qty=t.after_quantity AND x.unit_cost=t.unit_cost AND x.created_at=t.created_at AND x.created_by=t.created_by;
 IF (SELECT count(*) FROM public.stock_transactions x WHERE x.reference_type='purchase' AND x.reference_id=l.reference_id AND x.transaction_type='purchase' AND x.component_flow=false AND x.branch_id=l.branch_id AND x.product_id=l.product_id AND x.warehouse_id=l.warehouse_id AND x.quantity=l.quantity AND x.before_quantity=l.before_qty AND x.after_quantity=l.after_qty AND x.unit_cost=l.unit_cost AND x.created_at=l.created_at AND x.created_by=l.created_by)<>1 THEN RETURN NULL;END IF;
 SELECT * INTO k FROM private.fiscal_late_existing_core_pin WHERE projection_id=b.core_id AND branch_id=l.branch_id AND source_kind='inventory' AND source_id=l.id::text AND source_digest=md5(to_jsonb(l)::text) AND effective_date=e.effective_date AND proof_status='verified_inventory';
 IF NOT FOUND OR (SELECT count(*) FROM jsonb_array_elements(proof->'items')x WHERE x->>'ledger_pin'=k.pin_digest)<>1 THEN RETURN NULL;END IF;
 RETURN jsonb_build_object('recorded_stock_mirror_only',true,'parent_purchase_digest',parent.source_digest,'purchase_effect_digest',md5(proof::text),'original_ledger_pin',k.pin_digest,'mirror_source_digest',e.source_digest,'financial_posting_certified',false,'stock_movement_counted_again',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_direct_purchase_stock_mirror_metadata(private.fiscal_owner_program_balance_bundle,private.fiscal_late_existing_event,jsonb) FROM PUBLIC,anon,authenticated,service_role;
DO $coverage$
DECLARE f regprocedure:='private.fiscal_owner_event_coverage(private.fiscal_owner_holdings_evidence_scope,private.fiscal_owner_program_balance_bundle,uuid)'::regprocedure;d text;x record;
BEGIN
 SELECT pg_get_functiondef(f) INTO d;
 IF md5(d)<>'64239c1c70390de43393187aef811863' THEN RAISE EXCEPTION 'FISCAL_PURCHASE_MIRROR_COVERAGE_DRIFT';END IF;
 FOR x IN SELECT * FROM (VALUES
 ($m$), grn_facts AS MATERIALIZED ($m$,$m$), purchase_mirror_sources AS MATERIALIZED (
 SELECT e.branch_id,e.source_id,e.source_digest,e.effective_date,md5(m.proof::text) digest FROM private.fiscal_late_existing_event e JOIN public.stock_transactions t ON t.id::text=e.source_id AND t.branch_id=e.branch_id JOIN purchase_facts f ON f.source_id=t.reference_id::text AND f.branch_id=e.branch_id AND f.effective_date=e.effective_date
 CROSS JOIN LATERAL(SELECT private.fiscal_late_direct_purchase_stock_mirror_metadata(b,e,f.proof) proof)m WHERE e.observation_id=o.id AND e.source_kind='stock_transaction' AND f.proof IS NOT NULL AND m.proof IS NOT NULL
 ), grn_facts AS MATERIALIZED ($m$),
 ($m$md5(pm.proof::text)) pin_digest$m$,$m$md5(pm.proof::text),sm.digest) pin_digest$m$),
 ($m$WHEN gf.digest IS NOT NULL THEN 'RECORDED_GRN_STOCK_EFFECT_BOUND'$m$,$m$WHEN e.source_kind='stock_transaction' AND gf.digest IS NOT NULL THEN 'RECORDED_STOCK_MIRROR_METADATA_BOUND'
 WHEN gf.digest IS NOT NULL THEN 'RECORDED_GRN_STOCK_EFFECT_BOUND'$m$),
 ($m$WHEN pm.proof IS NOT NULL THEN 'RECORDED_PRICING_METADATA_BOUND'$m$,$m$WHEN pm.proof IS NOT NULL THEN 'RECORDED_PRICING_METADATA_BOUND' WHEN sm.digest IS NOT NULL THEN 'RECORDED_STOCK_MIRROR_METADATA_BOUND'$m$),
 ($m$pm ON true WHERE e.observation_id=o.id$m$,$m$pm ON true LEFT JOIN purchase_mirror_sources sm ON e.source_kind='stock_transaction' AND e.branch_id=sm.branch_id AND e.source_id=sm.source_id AND e.source_digest=sm.source_digest AND e.effective_date=sm.effective_date WHERE e.observation_id=o.id$m$)
 )v(marker,replacement) LOOP
  IF (length(d)-length(replace(d,x.marker,'')))/length(x.marker)<>1 THEN RAISE EXCEPTION 'FISCAL_PURCHASE_MIRROR_COVERAGE_DRIFT';END IF;d:=replace(d,x.marker,x.replacement);
 END LOOP;
 IF (length(d)-length(replace(d,$m$x->>7='RECORDED_PRICING_METADATA_BOUND'$m$, '')))/length($m$x->>7='RECORDED_PRICING_METADATA_BOUND'$m$)<>2 THEN RAISE EXCEPTION 'FISCAL_PURCHASE_MIRROR_METADATA_AGGREGATION_DRIFT';END IF;
 d:=replace(d,$m$x->>7='RECORDED_PRICING_METADATA_BOUND'$m$,$m$x->>7 IN('RECORDED_PRICING_METADATA_BOUND','RECORDED_STOCK_MIRROR_METADATA_BOUND')$m$);EXECUTE d;
END $coverage$;
COMMIT;
