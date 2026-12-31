-- Disabled new saved-order creation witness only. No old-order attribution,
-- kitchen/edit/settlement activation, or new client replay semantics.
BEGIN;
CREATE FUNCTION private.fiscal_order_create_ready(p_org uuid) RETURNS boolean
 LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$;
CREATE TABLE private.fiscal_order_create_source(
 order_id uuid PRIMARY KEY REFERENCES public.orders(id),
 branch_id uuid NOT NULL REFERENCES public.branches(id),
 shift_id uuid NOT NULL REFERENCES public.shifts(id),
 effective_date date NOT NULL,created_at timestamptz NOT NULL,
 created_by uuid NOT NULL,order_number text NOT NULL,
 order_type text NOT NULL,initial_items_digest text NOT NULL
);
ALTER TABLE private.fiscal_order_create_source ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_order_create_source FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_order_create_source_immutable BEFORE UPDATE OR DELETE ON private.fiscal_order_create_source
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE FUNCTION private.fiscal_order_create_enter(p_branch uuid,p_type text,p_table uuid,p_actor uuid)
 RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid;v_day date;v_shift uuid;
BEGIN
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 IF NOT FOUND OR private.fiscal_stage_ready(v_org) IS NOT TRUE OR private.fiscal_order_create_ready(v_org) IS NOT TRUE THEN RETURN NULL; END IF;
 IF auth.uid() IS NULL OR p_actor IS DISTINCT FROM auth.uid() OR NOT public.user_may_access_branch(p_branch)
 OR NOT public._pos_order_type_allowed(p_type,p_table) THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 PERFORM 1 FROM private.fiscal_period_registry WHERE branch_id=p_branch AND organization_id=v_org FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 PERFORM 1 FROM public.branch_settings WHERE branch_id=p_branch FOR SHARE;
 PERFORM 1 FROM public.business_day_state WHERE branch_id=p_branch FOR SHARE;
 v_day:=private.fiscal_stage_current_fixed_date(v_org,p_branch);
 IF v_day IS NULL THEN RAISE EXCEPTION 'FISCAL_EFFECTIVE_DATE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,p_branch,v_day);
 -- Only self cashier with one actual open shift, previously recorded by the
 -- canonical disabled opening leaf. No attribution from wall clock alone.
 IF (SELECT count(*) FROM public.shifts WHERE branch_id=p_branch AND status='open')<>1
 THEN RAISE EXCEPTION 'FISCAL_ORDER_SHIFT_UNKNOWN'; END IF;
 SELECT s.id INTO v_shift FROM public.shifts s JOIN private.fiscal_shift_open_source os ON os.shift_id=s.id
 WHERE s.branch_id=p_branch AND s.cashier_id=p_actor AND s.status='open'
 AND os.branch_id=p_branch AND os.opened_by=p_actor AND os.effective_date=v_day AND os.opened_at=s.opened_at
 FOR SHARE OF s;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_ORDER_SHIFT_UNKNOWN'; END IF;
 RETURN jsonb_build_object('branch',p_branch,'organization',v_org,'date',v_day,'shift',v_shift);
END; $$;
CREATE FUNCTION private.fiscal_order_create_touch(p_scope jsonb,p_order uuid,p_actor uuid,p_number text,p_type text)
 RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid;v_branch uuid;v_day date;v_shift uuid;v_started timestamptz;v_cutoff timestamptz;v_created timestamptz;v_digest text;
BEGIN
 IF p_scope IS NULL THEN RETURN; END IF;
 v_org:=(p_scope->>'organization')::uuid;v_branch:=(p_scope->>'branch')::uuid;
 v_day:=(p_scope->>'date')::date;v_shift:=(p_scope->>'shift')::uuid;
 SELECT started_at INTO v_started FROM public.business_day_state WHERE branch_id=v_branch AND business_date=v_day;
 v_cutoff:=private.business_day_fixed_cutoff(v_branch,v_day);
 SELECT created_at INTO v_created FROM public.orders WHERE id=p_order AND branch_id=v_branch AND cashier_id=p_actor
 AND status='open' AND order_number=p_number AND order_type=p_type;
 IF NOT FOUND OR v_created IS NULL OR v_started IS NULL OR v_cutoff IS NULL OR v_created<v_started OR v_created>=v_cutoff
 OR private.fiscal_stage_current_fixed_date(v_org,v_branch) IS DISTINCT FROM v_day
 OR NOT EXISTS(SELECT 1 FROM public.shifts s JOIN private.fiscal_shift_open_source os ON os.shift_id=s.id
 WHERE s.id=v_shift AND s.branch_id=v_branch AND s.status='open' AND s.cashier_id=p_actor AND os.effective_date=v_day AND os.opened_at=s.opened_at)
 OR EXISTS(SELECT 1 FROM public.order_items oi JOIN public.products p ON p.id=oi.product_id WHERE oi.order_id=p_order AND p.branch_id IS DISTINCT FROM v_branch)
 THEN RAISE EXCEPTION 'FISCAL_ORDER_CREATE_SOURCE_UNKNOWN'; END IF;
 SELECT md5(jsonb_agg(to_jsonb(i) ORDER BY id)::text) INTO v_digest FROM public.order_items i WHERE order_id=p_order;
 IF v_digest IS NULL OR p_actor IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'FISCAL_ORDER_CREATE_SOURCE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,v_branch,v_day);
 INSERT INTO private.fiscal_order_create_source(order_id,branch_id,shift_id,effective_date,created_at,created_by,order_number,order_type,initial_items_digest)
 VALUES(p_order,v_branch,v_shift,v_day,v_created,p_actor,p_number,p_type,v_digest);
 UPDATE private.fiscal_period_registry SET evidence_revision=evidence_revision+1 WHERE branch_id=v_branch AND organization_id=v_org;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_order_create_ready(uuid),private.fiscal_order_create_enter(uuid,text,uuid,uuid),
 private.fiscal_order_create_touch(jsonb,uuid,uuid,text,text) FROM PUBLIC,anon,authenticated,service_role;
DO $bind$
DECLARE d text;
 decl constant text:='v_order_id uuid;';
 marker constant text:='IF p_table_id IS NOT NULL AND NOT EXISTS (';
 success constant text:=$m$RETURN jsonb_build_object('success', true, 'order_id', v_order_id, 'order_number', v_number->>'number');$m$;
BEGIN
 d:=pg_get_functiondef('public.create_order(uuid,text,uuid,uuid,integer,text,jsonb,numeric,numeric,text,numeric,numeric,uuid)'::regprocedure);
 IF (length(d)-length(replace(d,decl,'')))/length(decl)<>1
 OR (length(d)-length(replace(d,marker,'')))/length(marker)<>1
 OR (length(d)-length(replace(d,success,'')))/length(success)<>1
 OR position(marker in d)<position('BRANCH_MISMATCH' in d)
 OR position(marker in d)>position('v_number := public.next_document_number' in d)
 THEN RAISE EXCEPTION 'fiscal order creation binding source drift'; END IF;
 d:=replace(d,decl,decl||chr(10)||'  v_fiscal_order_scope jsonb;');
 d:=replace(d,marker,'v_fiscal_order_scope:=private.fiscal_order_create_enter(p_branch_id,p_order_type,p_table_id,v_effective_cashier);'||chr(10)||'    '||marker);
 d:=replace(d,success,'PERFORM private.fiscal_order_create_touch(v_fiscal_order_scope,v_order_id,v_effective_cashier,v_number->>''number'',p_order_type);'||chr(10)||'    '||success);
 EXECUTE d;
END $bind$;
COMMIT;
