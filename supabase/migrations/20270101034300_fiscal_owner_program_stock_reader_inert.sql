-- Materialize observed labels and expose exact selected-branch stock evidence.
-- Read-only owner preparation; no balance change or seal authority.
BEGIN;
DO $labels$
DECLARE f regprocedure:='private.fiscal_late_stock_whole_scope_materialize(private.fiscal_late_existing_event_observation,private.fiscal_late_existing_core_projection,private.fiscal_late_observed_archive)'::regprocedure;d text;updated text;marker text:=$m$'coordinate_key',md5(jsonb_build_array(b,f.kind,f.item,f.warehouse)::text))||f.fact$m$;replacement text:=$m$'coordinate_key',md5(jsonb_build_array(b,f.kind,f.item,f.warehouse)::text),'observed_item_label',CASE WHEN f.kind='raw' THEN (SELECT x.name FROM public.raw_materials x WHERE x.id=f.item AND x.branch_id=b) ELSE (SELECT x.name FROM public.products x WHERE x.id=f.item AND x.branch_id=b) END,'observed_warehouse_label',(SELECT x.name FROM public.warehouses x WHERE x.id=f.warehouse AND x.branch_id=b))||f.fact$m$;
BEGIN
 SELECT pg_get_functiondef(f) INTO d;
 IF md5(d)<>'2c63ad828915f7af7cbf5a75f1c286cb' OR (length(d)-length(replace(d,marker,'')))/length(marker)<>1 THEN RAISE EXCEPTION 'FISCAL_STOCK_LABEL_SOURCE_DRIFT';END IF;
 updated:=replace(d,marker,replacement);EXECUTE updated;
 IF replace(pg_get_functiondef(f),replacement,marker) IS DISTINCT FROM d THEN RAISE EXCEPTION 'FISCAL_STOCK_LABEL_SOURCE_DRIFT';END IF;
END $labels$;
CREATE FUNCTION public.get_fiscal_owner_program_stock_page(p_branch_id uuid,p_scope_id uuid,p_scope_digest text,p_bundle_id uuid,p_bundle_digest text,p_offset integer,p_limit integer)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE h private.fiscal_owner_holdings_evidence_scope%ROWTYPE;r private.fiscal_owner_program_balance_bundle%ROWTYPE;pr private.fiscal_late_stock_carry_projection%ROWTYPE;k private.fiscal_late_stock_carry_pin%ROWTYPE;v jsonb;rows jsonb:='[]'::jsonb;n integer;
BEGIN
 h:=private.fiscal_owner_holdings_scope_for_owner(p_branch_id,p_scope_id,p_scope_digest);
 IF h.id IS NULL OR NOT private.fiscal_late_coordinate_permissions() THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROGRAM_OWNER_SCOPE_REQUIRED'); END IF;
 SELECT * INTO r FROM private.fiscal_owner_program_balance_bundle WHERE id=p_bundle_id AND source_digest=p_bundle_digest AND scope_id=h.id AND scope_digest=h.scope_digest AND owner_id=auth.uid() AND organization_id=h.organization_id;
 IF NOT FOUND OR p_offset IS NULL OR p_offset NOT BETWEEN 0 AND 20000 OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 25 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROGRAM_PAGE_INVALID'); END IF;
 SELECT * INTO pr FROM private.fiscal_late_stock_carry_projection WHERE id=r.stock_id AND owner_id=r.owner_id AND organization_id=r.organization_id AND observation_id=r.observation_id AND core_projection_id=r.core_id;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_STOCK_SOURCE_REQUIRED'); END IF;
 SELECT count(*)::int INTO n FROM private.fiscal_late_stock_carry_pin WHERE projection_id=pr.id AND branch_id=p_branch_id;
 IF n>20000 OR p_offset>n THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROGRAM_PAGE_INVALID'); END IF;
 FOR k IN SELECT * FROM private.fiscal_late_stock_carry_pin WHERE projection_id=pr.id AND branch_id=p_branch_id ORDER BY coordinate_key OFFSET p_offset LIMIT p_limit LOOP
  IF md5(k.payload::text) IS DISTINCT FROM k.pin_digest THEN RETURN jsonb_build_object('success',false,'error','FISCAL_STOCK_ARCHIVE_SOURCE_CHANGED'); END IF;
  v:=private.fiscal_late_stock_terminal_coordinate(p_branch_id,pr.id,k.kind,k.item_id,k.warehouse_id,h.through_date);
  rows:=rows||jsonb_build_array(jsonb_build_object('key',k.coordinate_key,'kind',k.kind,'item_label',k.payload->'observed_item_label','warehouse_label',k.payload->'observed_warehouse_label','terminal_quantity',v->'terminal_quantity','terminal_recorded_value',v->'terminal_recorded_value','recorded_currency',v->'recorded_currency','new_movement_quantity_as_observed',v->'new_movement_quantity_as_observed','quantity_as_observed',v->'quantity_as_observed','quantity_status',k.quantity_status,'value_status',k.value_status,'usable',v->>'success'='true'));
 END LOOP;
 RETURN jsonb_build_object('success',true,'branch_id',p_branch_id,'scope_reference',h.id,'bundle_reference',r.id,'bundle_digest',r.source_digest,'terminal_date',h.through_date,'opening_date',h.through_date+1,'observed_at',pr.observed_at,'offset',p_offset,'limit',p_limit,'total',n,'rows',rows,'recorded_candidate_only',true,'historically_certified',false,'current_balance',false,'operational_balance_changed',false,'ready',false);
END $$;
REVOKE ALL ON FUNCTION public.get_fiscal_owner_program_stock_page(uuid,uuid,text,uuid,text,integer,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_fiscal_owner_program_stock_page(uuid,uuid,text,uuid,text,integer,integer) TO authenticated;
COMMIT;
