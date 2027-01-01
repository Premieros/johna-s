-- The owner materializer also observes these four existing source tables.
-- Preserve their prior RLS/ACL and add the same direct and service receipt fence.
BEGIN;
CREATE FUNCTION private.fiscal_observed_source_relation_scope(p_kind text,p_row jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE b uuid;ref uuid;refs uuid[]:=ARRAY[]::uuid[];unknown boolean:=false;key text;
BEGIN
 IF p_row IS NULL THEN RETURN jsonb_build_object('branches','[]'::jsonb,'unknown',false); END IF;
 b:=(p_row->>'branch_id')::uuid;
 IF p_kind='raw_material_price_events' THEN
  SELECT branch_id INTO ref FROM public.raw_materials WHERE id=(p_row->>'raw_material_id')::uuid;
  IF ref IS NULL THEN unknown:=true; ELSE refs:=array_append(refs,ref); END IF;
 ELSIF p_kind='supplier_payment_allocations' THEN
  SELECT branch_id INTO ref FROM public.supplier_payments WHERE id=(p_row->>'supplier_payment_id')::uuid;
  IF ref IS NULL THEN unknown:=true; ELSE refs:=array_append(refs,ref); END IF;
  SELECT branch_id INTO ref FROM public.suppliers WHERE id=(p_row->>'supplier_id')::uuid;
  IF ref IS NULL THEN unknown:=true; ELSE refs:=array_append(refs,ref); END IF;
  IF p_row->>'purchase_id' IS NOT NULL THEN
   SELECT branch_id INTO ref FROM public.purchases WHERE id=(p_row->>'purchase_id')::uuid;
   IF ref IS NULL THEN unknown:=true; ELSE refs:=array_append(refs,ref); END IF;
  END IF;
  IF p_row->>'opening_balance_id' IS NOT NULL THEN
   SELECT branch_id INTO ref FROM public.supplier_opening_balances WHERE id=(p_row->>'opening_balance_id')::uuid;
   IF ref IS NULL THEN unknown:=true; ELSE refs:=array_append(refs,ref); END IF;
  END IF;
  IF p_row->>'reverses_allocation_id' IS NOT NULL THEN
   SELECT branch_id INTO ref FROM public.supplier_payment_allocations WHERE id=(p_row->>'reverses_allocation_id')::uuid;
   IF ref IS NULL THEN unknown:=true; ELSE refs:=array_append(refs,ref); END IF;
  END IF;
 ELSIF p_kind='inventory_unit_entries' THEN
  SELECT branch_id INTO ref FROM public.inventory_units WHERE id=(p_row->>'unit_id')::uuid;
  IF ref IS NULL THEN unknown:=true; ELSE refs:=array_append(refs,ref); END IF;
  IF p_row->>'warehouse_id' IS NOT NULL THEN
   SELECT branch_id INTO ref FROM public.warehouses WHERE id=(p_row->>'warehouse_id')::uuid;
   IF ref IS NULL THEN unknown:=true; ELSE refs:=array_append(refs,ref); END IF;
  ELSE unknown:=true; END IF;
 ELSIF p_kind='approval_requests' THEN
  IF p_row->>'entity_id' IS NOT NULL THEN
   key:=p_row->>'entity_type';
   CASE key
    WHEN 'order' THEN SELECT branch_id INTO ref FROM public.orders WHERE id=(p_row->>'entity_id')::uuid;
    WHEN 'sale' THEN SELECT branch_id INTO ref FROM public.sales WHERE id=(p_row->>'entity_id')::uuid;
    WHEN 'shift' THEN SELECT branch_id INTO ref FROM public.shifts WHERE id=(p_row->>'entity_id')::uuid;
    WHEN 'order_item' THEN SELECT o.branch_id INTO ref FROM public.order_items i JOIN public.orders o ON o.id=i.order_id WHERE i.id=(p_row->>'entity_id')::uuid;
    ELSE ref:=NULL;
   END CASE;
   IF ref IS NULL THEN unknown:=true; ELSE refs:=array_append(refs,ref); END IF;
  END IF;
  IF p_row->'payload'->>'branch_id' IS NOT NULL AND pg_input_is_valid(p_row->'payload'->>'branch_id','uuid') THEN refs:=array_append(refs,(p_row->'payload'->>'branch_id')::uuid); END IF;
 ELSE unknown:=true; END IF;
 RETURN jsonb_build_object('branch',b,'branches',to_jsonb(refs),'unknown',unknown);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_observed_source_relation_scope(text,jsonb) FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION private.fiscal_observed_source_relation_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE scope jsonb;source_branch uuid;ref uuid;
BEGIN
 FOR scope IN SELECT * FROM (VALUES
 (private.fiscal_observed_source_relation_scope(TG_TABLE_NAME,CASE WHEN TG_OP='INSERT' THEN NULL ELSE to_jsonb(OLD) END)),
 (private.fiscal_observed_source_relation_scope(TG_TABLE_NAME,CASE WHEN TG_OP='DELETE' THEN NULL ELSE to_jsonb(NEW) END)))v(s)
 LOOP
  source_branch:=(scope->>'branch')::uuid;
  IF source_branch IS NULL THEN CONTINUE; END IF;
  -- Only an actual receipt in a known supplied or linked branch activates
  -- the stricter relation test; unrelated ordinary branches are untouched.
  IF NOT EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt r JOIN public.branches b ON b.organization_id=r.organization_id WHERE b.id=source_branch OR scope->'branches' ? b.id::text) THEN CONTINUE; END IF;
  IF COALESCE((scope->>'unknown')::boolean,true) THEN RAISE EXCEPTION 'FISCAL_OBSERVED_SOURCE_RELATION_UNVERIFIED'; END IF;
  FOR ref IN SELECT x::uuid FROM jsonb_array_elements_text(scope->'branches') x LOOP
   IF ref IS DISTINCT FROM source_branch THEN RAISE EXCEPTION 'FISCAL_OBSERVED_SOURCE_RELATION_MISMATCH'; END IF;
  END LOOP;
 END LOOP;
 IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END $$;
REVOKE ALL ON FUNCTION private.fiscal_observed_source_relation_guard() FROM PUBLIC,anon,authenticated,service_role;
DO $coverage$
DECLARE t text;rel oid;expr constant text:='public.fiscal_direct_source_write_allowed(branch_id)';
BEGIN
 FOREACH t IN ARRAY ARRAY['raw_material_price_events','supplier_payment_allocations','inventory_unit_entries','approval_requests'] LOOP
  rel:=to_regclass(format('public.%I',t));
  IF rel IS NULL OR NOT EXISTS(SELECT 1 FROM pg_class c WHERE c.oid=rel AND c.relrowsecurity AND c.relkind IN('r','p')) OR NOT EXISTS(SELECT 1 FROM pg_attribute a WHERE a.attrelid=rel AND a.attname='branch_id' AND a.atttypid='uuid'::regtype AND a.attnum>0 AND NOT a.attisdropped) OR EXISTS(SELECT 1 FROM private.fiscal_direct_rls_coverage x WHERE x.table_name=t)
  THEN RAISE EXCEPTION 'FISCAL_OBSERVED_SCOPE_SOURCE_DRIFT:%',t; END IF;
  EXECUTE format('CREATE POLICY fiscal_direct_source_insert ON public.%I AS RESTRICTIVE FOR INSERT TO authenticated WITH CHECK (%s)',t,expr);
  EXECUTE format('CREATE POLICY fiscal_direct_source_update ON public.%I AS RESTRICTIVE FOR UPDATE TO authenticated USING (%s) WITH CHECK (%s)',t,expr,expr);
  EXECUTE format('CREATE POLICY fiscal_direct_source_delete ON public.%I AS RESTRICTIVE FOR DELETE TO authenticated USING (%s)',t,expr);
  EXECUTE format('CREATE TRIGGER fiscal_service_source_write_guard BEFORE INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION private.fiscal_service_source_write_guard(%L)',t,'branch');
  EXECUTE format('CREATE TRIGGER fiscal_observed_source_relation_guard BEFORE INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION private.fiscal_observed_source_relation_guard()',t);
  INSERT INTO private.fiscal_direct_rls_coverage(table_name,scope_kind) VALUES(t,'branch');
 END LOOP;
END $coverage$;
COMMIT;
