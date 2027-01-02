-- Catalog price changes are dated source events, not stock or journal movements.
-- Canonical pre-receipt behavior stays intact; future exact receipt admission is inert.
BEGIN;
CREATE FUNCTION private.fiscal_raw_price_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$SELECT false$$;
CREATE TABLE private.fiscal_raw_price_admission(
 operation_id uuid PRIMARY KEY,backend_pid integer NOT NULL,transaction_id text NOT NULL,actor_id uuid NOT NULL,branch_id uuid NOT NULL,raw_material_id uuid NOT NULL,unit_cost numeric NOT NULL,event_id uuid
);
CREATE TABLE private.fiscal_raw_price_operation(
 operation_id uuid PRIMARY KEY,receipt_id uuid NOT NULL REFERENCES private.fiscal_prospective_receipt(id),
 organization_id uuid NOT NULL REFERENCES public.organizations(id),branch_id uuid NOT NULL REFERENCES public.branches(id),
 actor_id uuid NOT NULL REFERENCES public.users(id),raw_material_id uuid NOT NULL REFERENCES public.raw_materials(id),
 work_date date NOT NULL,window_start timestamptz NOT NULL,window_end timestamptz NOT NULL,
 request jsonb NOT NULL,event_id uuid NOT NULL UNIQUE REFERENCES public.raw_material_price_events(id),
 event_digest text NOT NULL,raw_before_digest text NOT NULL,raw_after_digest text NOT NULL,committed_revision bigint NOT NULL,result jsonb NOT NULL,
 CHECK(window_start<window_end)
);
ALTER TABLE private.fiscal_raw_price_admission ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.fiscal_raw_price_operation ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_raw_price_admission,private.fiscal_raw_price_operation FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_raw_price_operation_immutable BEFORE UPDATE OR DELETE ON private.fiscal_raw_price_operation FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE FUNCTION private.fiscal_raw_price_source_digest(p_branch uuid,p_raw uuid)
RETURNS text LANGUAGE sql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
 SELECT md5(jsonb_build_array(to_jsonb(r),(SELECT to_jsonb(e) FROM public.raw_material_price_events e WHERE e.branch_id=p_branch AND e.raw_material_id=p_raw ORDER BY e.priced_at DESC,e.id DESC LIMIT 1))::text)
 FROM public.raw_materials r WHERE r.id=p_raw AND r.branch_id=p_branch AND r.is_active
$$;
CREATE FUNCTION private.fiscal_raw_price_event_digest(p_event uuid)
RETURNS text LANGUAGE sql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$SELECT md5(to_jsonb(e)::text) FROM public.raw_material_price_events e WHERE id=p_event$$;
REVOKE ALL ON FUNCTION private.fiscal_raw_price_event_digest(uuid) FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION private.fiscal_raw_price_canonical_guard(p_branch uuid,p_raw uuid)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE org uuid;
BEGIN
 IF auth.uid() IS NULL OR NOT public.can_permission('raw_materials.manage') OR NOT public.user_may_access_branch(p_branch) THEN RETURN; END IF;
 IF EXISTS(SELECT 1 FROM private.fiscal_raw_price_admission a WHERE a.backend_pid=pg_backend_pid() AND a.transaction_id=pg_current_xact_id()::text AND a.actor_id=auth.uid() AND a.branch_id=p_branch AND a.raw_material_id=p_raw) THEN RETURN; END IF;
 SELECT organization_id INTO org FROM public.branches WHERE id=p_branch AND is_active;
 PERFORM private.fiscal_refuse_unbound_stage_after_receipt(org,p_branch);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_raw_price_ready(uuid),private.fiscal_raw_price_source_digest(uuid,uuid),private.fiscal_raw_price_canonical_guard(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
DO $bind$
DECLARE sig constant text:='public.set_raw_material_price(uuid,uuid,numeric,text)';d text;marker constant text:='  SELECT rm.branch_id';event_marker constant text:='  -- Keep default_cost aligned';acl jsonb;cfg jsonb;
BEGIN
 SELECT pg_get_functiondef(p.oid),to_jsonb(p.proacl),to_jsonb(p.proconfig) INTO d,acl,cfg FROM pg_proc p WHERE p.oid=sig::regprocedure AND p.prosecdef AND pg_get_userbyid(p.proowner)='postgres';
 IF NOT FOUND OR cardinality(string_to_array(d,marker))<>2 OR cardinality(string_to_array(d,event_marker))<>2 OR position('raw_materials.manage' IN d)=0 OR position('FOR UPDATE' IN d)=0 THEN RAISE EXCEPTION 'FISCAL_RAW_PRICE_CANONICAL_SOURCE_DRIFT'; END IF;
 d:=replace(d,marker,'  PERFORM private.fiscal_raw_price_canonical_guard(p_branch_id,p_raw_material_id);'||chr(10)||marker);
 EXECUTE replace(d,event_marker,$m$  UPDATE private.fiscal_raw_price_admission SET event_id=v_event_id
   WHERE backend_pid=pg_backend_pid() AND transaction_id=pg_current_xact_id()::text AND actor_id=auth.uid() AND branch_id=p_branch_id AND raw_material_id=p_raw_material_id AND unit_cost=round(p_unit_cost,6);
$m$||event_marker);
 IF NOT EXISTS(SELECT 1 FROM pg_proc p WHERE p.oid=sig::regprocedure AND to_jsonb(p.proacl) IS NOT DISTINCT FROM acl AND to_jsonb(p.proconfig) IS NOT DISTINCT FROM cfg AND p.prosecdef) THEN RAISE EXCEPTION 'FISCAL_RAW_PRICE_CANONICAL_AUTH_DRIFT'; END IF;
END $bind$;
-- Native catalog default_cost is intentionally 2-decimal display precision;
-- the explicit approved event keeps six decimals. Suppress its redundant
-- auto-catalog event only for the exact private dated transaction witness.
DO $price_catalog$
DECLARE sig constant text:='private.capture_raw_catalog_price()';d text;marker constant text:=' IF EXISTS(SELECT 1 FROM public.raw_material_price_events pe';acl jsonb;cfg jsonb;
BEGIN
 SELECT pg_get_functiondef(p.oid),to_jsonb(p.proacl),to_jsonb(p.proconfig) INTO d,acl,cfg FROM pg_proc p WHERE p.oid=sig::regprocedure AND p.prosecdef;
 IF NOT FOUND OR cardinality(string_to_array(d,marker))<>2 OR position('PRICE-CATALOG-' IN d)=0 THEN RAISE EXCEPTION 'FISCAL_RAW_PRICE_CATALOG_SOURCE_DRIFT'; END IF;
 EXECUTE replace(d,marker,$m$ IF EXISTS(SELECT 1 FROM private.fiscal_raw_price_admission a JOIN public.raw_material_price_events e ON e.id=a.event_id
  WHERE a.backend_pid=pg_backend_pid() AND a.transaction_id=pg_current_xact_id()::text AND a.actor_id=auth.uid()
  AND a.branch_id=NEW.branch_id AND a.raw_material_id=NEW.id AND e.branch_id=a.branch_id AND e.raw_material_id=a.raw_material_id
  AND e.created_by=a.actor_id AND e.source='pricing' AND e.unit_cost=a.unit_cost AND round(e.unit_cost,2)=NEW.default_cost
  AND e.priced_at>=transaction_timestamp()) THEN RETURN NEW; END IF;
$m$||marker);
 IF NOT EXISTS(SELECT 1 FROM pg_proc p WHERE p.oid=sig::regprocedure AND to_jsonb(p.proacl) IS NOT DISTINCT FROM acl AND to_jsonb(p.proconfig) IS NOT DISTINCT FROM cfg AND p.prosecdef) THEN RAISE EXCEPTION 'FISCAL_RAW_PRICE_CATALOG_AUTH_DRIFT'; END IF;
END $price_catalog$;

CREATE FUNCTION public.get_fiscal_raw_price_state(p_branch_id uuid,p_raw_material_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE;d date;digest text;
BEGIN
 IF auth.uid() IS NULL OR NOT public.can_permission('raw_materials.manage') OR NOT public.user_may_access_branch(p_branch_id) THEN RETURN jsonb_build_object('success',false,'error','NOT_ALLOWED'); END IF;
 digest:=private.fiscal_raw_price_source_digest(p_branch_id,p_raw_material_id);
 IF digest IS NULL THEN RETURN jsonb_build_object('success',false,'error','RAW_MATERIAL_NOT_FOUND'); END IF;
 SELECT * INTO r FROM private.fiscal_report_receipt_for_branch(p_branch_id);
 IF r.id IS NULL THEN RETURN jsonb_build_object('success',true,'mode','legacy'); END IF;
 IF NOT private.fiscal_report_receipt_scope_valid(p_branch_id,r.id) OR NOT private.fiscal_stage_ready(r.organization_id) OR NOT private.fiscal_raw_price_ready(r.organization_id)
 THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_RAW_PRICE_NOT_READY'); END IF;
 d:=private.fiscal_stage_current_fixed_date(r.organization_id,p_branch_id);
 IF d IS NULL OR d<=r.through_date THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_RAW_PRICE_DATE_UNVERIFIED'); END IF;
 RETURN jsonb_build_object('success',true,'mode','fiscal','ready',true,'business_date',d,'source_digest',digest);
END $$;
CREATE FUNCTION public.process_fiscal_raw_price(p_operation_id uuid,p_branch_id uuid,p_raw_material_id uuid,p_business_date date,p_source_digest text,p_unit_cost numeric,p_note text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE actor uuid:=auth.uid();r private.fiscal_prospective_receipt%ROWTYPE;prior private.fiscal_raw_price_operation%ROWTYPE;raw_before public.raw_materials%ROWTYPE;raw_after public.raw_materials%ROWTYPE;e public.raw_material_price_events%ROWTYPE;
 req jsonb;rev jsonb;day date;start_at timestamptz;end_at timestamptz;outcome jsonb;n integer;before_stock jsonb;after_stock jsonb;before_count bigint;after_count bigint;before_events bigint;after_events bigint;digest text;
BEGIN
 IF actor IS NULL OR NOT public.can_permission('raw_materials.manage') OR NOT public.user_may_access_branch(p_branch_id) THEN RETURN jsonb_build_object('success',false,'error','NOT_ALLOWED'); END IF;
 IF p_operation_id IS NULL OR p_raw_material_id IS NULL OR p_business_date IS NULL OR NOT COALESCE(p_source_digest~'^[0-9a-f]{32}$',false) OR p_unit_cost IS NULL OR p_unit_cost<=0 OR round(p_unit_cost,2)>=10000000000 OR p_unit_cost<>round(p_unit_cost,6) OR length(COALESCE(p_note,''))>500 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_PRICE_INPUT_UNSUPPORTED'); END IF;
 req:=jsonb_build_object('branch_id',p_branch_id,'raw_material_id',p_raw_material_id,'business_date',p_business_date,'source_digest',p_source_digest,'unit_cost',p_unit_cost,'note',NULLIF(btrim(COALESCE(p_note,'')),''));
 SELECT * INTO r FROM private.fiscal_report_receipt_for_branch(p_branch_id);
 IF r.id IS NULL OR NOT private.fiscal_report_receipt_scope_valid(p_branch_id,r.id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_RECEIPT_REQUIRED'); END IF;
 rev:=private.fiscal_scope_revisions(r.organization_id,ARRAY[p_branch_id]);
 IF rev IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN'); END IF;
 IF NOT pg_try_advisory_xact_lock(hashtextextended('fiscal-price:'||p_operation_id::text,0)) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_PRICE_OPERATION_BUSY'); END IF;
 SELECT * INTO prior FROM private.fiscal_raw_price_operation WHERE operation_id=p_operation_id;
 IF FOUND THEN
  IF prior.receipt_id=r.id AND prior.actor_id=actor AND prior.request=req AND EXISTS(SELECT 1 FROM public.raw_material_price_events x WHERE x.id=prior.event_id AND x.branch_id=p_branch_id AND x.raw_material_id=p_raw_material_id AND private.fiscal_raw_price_event_digest(x.id)=prior.event_digest) THEN RETURN prior.result||jsonb_build_object('replay',true); END IF;
  RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_PRICE_OPERATION_CONFLICT');
 END IF;
 IF NOT private.fiscal_stage_ready(r.organization_id) OR NOT private.fiscal_raw_price_ready(r.organization_id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_PRICE_NOT_READY'); END IF;
 PERFORM 1 FROM public.branch_settings WHERE branch_id=p_branch_id FOR SHARE;
 PERFORM 1 FROM public.business_day_state WHERE branch_id=p_branch_id FOR SHARE;
 day:=private.fiscal_stage_current_fixed_date(r.organization_id,p_branch_id);
 IF day IS NULL OR day<=r.through_date OR day IS DISTINCT FROM p_business_date THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_PRICE_DATE_UNVERIFIED'); END IF;
 PERFORM private.fiscal_assert_open_date(r.organization_id,p_branch_id,day);
 SELECT started_at INTO start_at FROM public.business_day_state WHERE branch_id=p_branch_id AND business_date=day;
 end_at:=private.business_day_fixed_cutoff(p_branch_id,day);
 IF start_at IS NULL OR end_at IS NULL OR start_at>=end_at OR clock_timestamp()<start_at OR clock_timestamp()>=end_at OR (day=r.through_date+1 AND (NOT COALESCE(pg_input_is_valid(r.final_boundaries->p_branch_id::text->>'window_end','timestamp with time zone'),false) OR start_at IS DISTINCT FROM (r.final_boundaries->p_branch_id::text->>'window_end')::timestamptz)) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_PRICE_DATE_UNVERIFIED'); END IF;
 SELECT * INTO raw_before FROM public.raw_materials WHERE id=p_raw_material_id AND branch_id=p_branch_id AND is_active FOR UPDATE;
 IF NOT FOUND OR p_source_digest IS DISTINCT FROM private.fiscal_raw_price_source_digest(p_branch_id,p_raw_material_id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_PRICE_SOURCE_CHANGED'); END IF;
 SELECT to_jsonb(i) INTO before_stock FROM public.raw_material_inventory i WHERE i.raw_material_id=p_raw_material_id AND i.branch_id=p_branch_id;
 SELECT count(*) INTO before_count FROM public.inventory_ledger WHERE raw_material_id=p_raw_material_id AND branch_id=p_branch_id;
 SELECT count(*) INTO before_events FROM public.raw_material_price_events WHERE raw_material_id=p_raw_material_id AND branch_id=p_branch_id;
 INSERT INTO private.fiscal_raw_price_admission(operation_id,backend_pid,transaction_id,actor_id,branch_id,raw_material_id,unit_cost) VALUES(p_operation_id,pg_backend_pid(),pg_current_xact_id()::text,actor,p_branch_id,p_raw_material_id,p_unit_cost);
 outcome:=public.set_raw_material_price(p_raw_material_id,p_branch_id,p_unit_cost,p_note);
 DELETE FROM private.fiscal_raw_price_admission WHERE operation_id=p_operation_id;
 IF outcome->>'success' IS DISTINCT FROM 'true' OR NOT COALESCE(pg_input_is_valid(outcome->>'event_id','uuid'),false) THEN RAISE EXCEPTION 'FISCAL_RAW_PRICE_SOURCE_FAILED'; END IF;
 SELECT * INTO e FROM public.raw_material_price_events WHERE id=(outcome->>'event_id')::uuid;
 SELECT * INTO raw_after FROM public.raw_materials WHERE id=p_raw_material_id AND branch_id=p_branch_id;
 SELECT to_jsonb(i) INTO after_stock FROM public.raw_material_inventory i WHERE i.raw_material_id=p_raw_material_id AND i.branch_id=p_branch_id;
 SELECT count(*) INTO after_count FROM public.inventory_ledger WHERE raw_material_id=p_raw_material_id AND branch_id=p_branch_id;
 SELECT count(*) INTO after_events FROM public.raw_material_price_events WHERE raw_material_id=p_raw_material_id AND branch_id=p_branch_id;
 IF e.id IS NULL OR e.branch_id IS DISTINCT FROM p_branch_id OR e.raw_material_id IS DISTINCT FROM p_raw_material_id OR e.created_by IS DISTINCT FROM actor OR e.source IS DISTINCT FROM 'pricing' OR e.unit_cost IS DISTINCT FROM p_unit_cost OR e.priced_at<start_at OR e.priced_at>=end_at OR e.detail IS DISTINCT FROM req->>'note'
 OR raw_after.id IS NULL OR raw_after.default_cost IS DISTINCT FROM round(p_unit_cost,2) OR to_jsonb(raw_before)-'default_cost'-'updated_at' IS DISTINCT FROM to_jsonb(raw_after)-'default_cost'-'updated_at'
 OR before_stock IS DISTINCT FROM after_stock OR before_count<>after_count OR after_events<>before_events+1 OR private.fiscal_stage_current_fixed_date(r.organization_id,p_branch_id) IS DISTINCT FROM day THEN RAISE EXCEPTION 'FISCAL_RAW_PRICE_EFFECT_UNVERIFIED'; END IF;
 UPDATE private.fiscal_period_registry SET evidence_revision=evidence_revision+1 WHERE organization_id=r.organization_id AND branch_id=p_branch_id AND evidence_revision=(rev->>p_branch_id::text)::bigint;
 GET DIAGNOSTICS n=ROW_COUNT;IF n<>1 THEN RAISE EXCEPTION 'FISCAL_RAW_PRICE_REVISION_CHANGED'; END IF;
 outcome:=outcome||jsonb_build_object('replay',false,'business_date',day,'financial_posting',false);
 INSERT INTO private.fiscal_raw_price_operation(operation_id,receipt_id,organization_id,branch_id,actor_id,raw_material_id,work_date,window_start,window_end,request,event_id,event_digest,raw_before_digest,raw_after_digest,committed_revision,result)
 VALUES(p_operation_id,r.id,r.organization_id,p_branch_id,actor,p_raw_material_id,day,start_at,end_at,req,e.id,private.fiscal_raw_price_event_digest(e.id),p_source_digest,private.fiscal_raw_price_source_digest(p_branch_id,p_raw_material_id),(rev->>p_branch_id::text)::bigint+1,outcome);
 RETURN outcome;
END $$;
REVOKE ALL ON FUNCTION public.get_fiscal_raw_price_state(uuid,uuid),public.process_fiscal_raw_price(uuid,uuid,uuid,date,text,numeric,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_fiscal_raw_price_state(uuid,uuid),public.process_fiscal_raw_price(uuid,uuid,uuid,date,text,numeric,text) TO authenticated;
COMMIT;
