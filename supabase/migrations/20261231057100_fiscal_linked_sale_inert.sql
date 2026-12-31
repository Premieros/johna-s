-- Disabled linked normal full cash checkout; original request receipt remains authoritative.
BEGIN;
CREATE FUNCTION private.fiscal_linked_sale_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$;
CREATE TABLE private.fiscal_linked_sale_source(
 sale_id uuid PRIMARY KEY REFERENCES public.sales(id),order_id uuid UNIQUE NOT NULL REFERENCES public.orders(id),
 branch_id uuid NOT NULL REFERENCES public.branches(id),shift_id uuid NOT NULL REFERENCES public.shifts(id),
 effective_date date NOT NULL,actor_id uuid NOT NULL,operation_key text NOT NULL,request_hash text NOT NULL,
 journal_id uuid UNIQUE NOT NULL REFERENCES public.journal_entries(id),amount numeric NOT NULL CHECK(amount>0),
 UNIQUE(branch_id,operation_key)
);
CREATE TABLE private.fiscal_linked_sale_context(
 xid bigint PRIMARY KEY,branch_id uuid NOT NULL,order_id uuid NOT NULL,shift_id uuid NOT NULL,
 effective_date date NOT NULL,actor_id uuid NOT NULL,operation_key text NOT NULL,request_hash text NOT NULL
);
ALTER TABLE private.fiscal_linked_sale_source ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.fiscal_linked_sale_context ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_linked_sale_source,private.fiscal_linked_sale_context FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_linked_sale_source_immutable BEFORE UPDATE OR DELETE ON private.fiscal_linked_sale_source
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE FUNCTION private.fiscal_linked_sale_active(p_branch uuid,p_order uuid) RETURNS boolean
 LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT p_order IS NOT NULL AND EXISTS(SELECT 1 FROM public.branches b WHERE b.id=p_branch AND b.is_active
 AND private.fiscal_stage_ready(b.organization_id) AND private.fiscal_linked_sale_ready(b.organization_id))
$$;
CREATE FUNCTION private.fiscal_linked_sale_enter(p_branch uuid,p_order uuid,p_shift uuid,p_warehouse uuid,p_method text,p_status text,p_total numeric,p_paid numeric,p_key text)
 RETURNS date LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid;v_day date;v_order public.orders%ROWTYPE;v_created private.fiscal_order_create_source%ROWTYPE;v_sent private.fiscal_order_send_source%ROWTYPE;
 v_send text;v_event text;v_effect text;v_digest text;
BEGIN
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 IF auth.uid() IS NULL OR NOT public.user_may_access_branch(p_branch) OR NOT public.can_permission('pos.payment.take') THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 PERFORM 1 FROM private.fiscal_period_registry WHERE branch_id=p_branch AND organization_id=v_org FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 PERFORM 1 FROM public.branch_settings WHERE branch_id=p_branch FOR SHARE;
 PERFORM 1 FROM public.business_day_state WHERE branch_id=p_branch FOR SHARE;
 v_day:=private.fiscal_stage_current_fixed_date(v_org,p_branch);
 IF v_day IS NULL THEN RAISE EXCEPTION 'FISCAL_EFFECTIVE_DATE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,p_branch,v_day);
 IF v_day IS DISTINCT FROM CURRENT_DATE THEN RAISE EXCEPTION 'FISCAL_LINKED_POSTING_DATE_CONFLICT'; END IF;
 IF p_method IS DISTINCT FROM 'cash' OR p_status IS DISTINCT FROM 'completed' OR p_total IS NULL OR p_total<=0 OR p_paid IS DISTINCT FROM p_total OR p_shift IS NULL
 THEN RAISE EXCEPTION 'FISCAL_LINKED_SCOPE_UNSUPPORTED'; END IF;
 SELECT * INTO v_order FROM public.orders WHERE id=p_order FOR UPDATE;
 IF NOT FOUND OR v_order.branch_id IS DISTINCT FROM p_branch OR v_order.cashier_id IS DISTINCT FROM auth.uid()
 OR NOT public._pos_order_type_allowed(v_order.order_type,v_order.table_id) THEN RAISE EXCEPTION 'FISCAL_LINKED_SCOPE_UNKNOWN'; END IF;
 SELECT * INTO v_created FROM private.fiscal_order_create_source WHERE order_id=p_order;
 SELECT * INTO v_sent FROM private.fiscal_order_send_source WHERE order_id=p_order;
 IF v_created.order_id IS NULL OR v_sent.order_id IS NULL OR v_created.branch_id IS DISTINCT FROM p_branch OR v_sent.branch_id IS DISTINCT FROM p_branch
 OR v_created.shift_id IS DISTINCT FROM p_shift OR v_sent.shift_id IS DISTINCT FROM p_shift
 OR v_created.created_by IS DISTINCT FROM auth.uid() OR v_sent.actor_id IS DISTINCT FROM auth.uid()
 OR v_created.effective_date IS DISTINCT FROM v_day OR v_sent.effective_date IS DISTINCT FROM v_day
 OR v_sent.warehouse_id IS DISTINCT FROM p_warehouse OR v_order.inventory_warehouse_id IS DISTINCT FROM p_warehouse
 THEN RAISE EXCEPTION 'FISCAL_LINKED_SOURCE_UNKNOWN'; END IF;
 -- Exact admitted same-day original receipt may replay without new write.
 IF EXISTS(SELECT 1 FROM private.fiscal_linked_sale_source WHERE order_id=p_order AND branch_id=p_branch AND shift_id=p_shift
 AND effective_date=v_day AND operation_key=p_key AND actor_id=auth.uid()) THEN RETURN v_day; END IF;
 IF v_order.status NOT IN('open','held') OR EXISTS(SELECT 1 FROM public.sales WHERE source_order_id=p_order) THEN RAISE EXCEPTION 'FISCAL_LINKED_SOURCE_UNKNOWN'; END IF;
 PERFORM 1 FROM public.shifts WHERE id=p_shift AND branch_id=p_branch AND status='open' AND cashier_id=auth.uid() FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_LINKED_SOURCE_UNKNOWN'; END IF;
 SELECT md5(jsonb_agg(to_jsonb(i) ORDER BY id)::text) INTO v_digest FROM public.order_items i WHERE order_id=p_order;
 SELECT md5(jsonb_agg(to_jsonb(s) ORDER BY id)::text) INTO v_send FROM public.order_kitchen_sends s WHERE order_id=p_order;
 SELECT md5(jsonb_agg(to_jsonb(e) ORDER BY id)::text) INTO v_event FROM public.order_kitchen_inventory_events e WHERE order_id=p_order;
 SELECT md5(jsonb_agg(to_jsonb(f) ORDER BY f.id)::text) INTO v_effect FROM public.order_kitchen_inventory_effects f JOIN public.order_kitchen_inventory_events e ON e.id=f.event_id WHERE e.order_id=p_order;
 IF v_digest IS DISTINCT FROM v_created.initial_items_digest OR v_send IS DISTINCT FROM v_sent.sends_digest
 OR v_event IS DISTINCT FROM v_sent.events_digest OR v_effect IS DISTINCT FROM v_sent.effects_digest
 THEN RAISE EXCEPTION 'FISCAL_LINKED_SOURCE_UNKNOWN'; END IF;
 RETURN v_day;
END; $$;
CREATE FUNCTION private.fiscal_linked_sale_leaf(p_branch uuid,p_order uuid,p_shift uuid,p_method text,p_status text)
 RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF p_method IS DISTINCT FROM 'cash' OR p_status IS DISTINCT FROM 'completed' OR NOT EXISTS(
 SELECT 1 FROM private.fiscal_linked_sale_context c WHERE c.xid=txid_current() AND c.branch_id=p_branch
 AND c.order_id=p_order AND c.shift_id=p_shift AND c.actor_id=auth.uid())
 THEN RAISE EXCEPTION 'FISCAL_LINKED_WRAPPER_REQUIRED'; END IF;
END; $$;
CREATE FUNCTION private.fiscal_linked_sale_touch(p_branch uuid,p_order uuid,p_shift uuid,p_day date,p_key text,p_hash text,p_sale uuid,p_amount numeric)
 RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid;v_journal uuid;v_cash uuid;v_debit numeric;v_credit numeric;v_cash_debit numeric;
 v_sent private.fiscal_order_send_source%ROWTYPE;v_effect text; v_started timestamptz; v_cutoff timestamptz;
BEGIN
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 SELECT * INTO v_sent FROM private.fiscal_order_send_source WHERE order_id=p_order;
 SELECT started_at INTO v_started FROM public.business_day_state WHERE branch_id=p_branch AND business_date=p_day;
 v_cutoff:=private.business_day_fixed_cutoff(p_branch,p_day);
 IF v_started IS NULL OR v_cutoff IS NULL OR private.fiscal_stage_current_fixed_date(v_org,p_branch) IS DISTINCT FROM p_day
 OR NOT EXISTS(SELECT 1 FROM private.pos_sale_idempotency WHERE branch_id=p_branch AND operation_key=p_key AND request_hash=p_hash
 AND operation_kind='normal' AND sale_id=p_sale AND created_by=auth.uid() AND created_at>=v_started AND created_at<v_cutoff)
 OR NOT EXISTS(SELECT 1 FROM public.sales WHERE id=p_sale AND source_order_id=p_order AND branch_id=p_branch AND status='completed'
 AND payment_method='cash' AND paid_amount=p_amount AND total=p_amount AND created_at>=v_started AND created_at<v_cutoff)
 OR NOT EXISTS(SELECT 1 FROM public.orders WHERE id=p_order AND branch_id=p_branch AND status='completed' AND payment_status='paid')
 OR (SELECT count(*) FROM public.sales WHERE source_order_id=p_order)<>1
 OR (SELECT count(*) FROM public.order_kitchen_inventory_events WHERE order_id=p_order AND settled_sale_id=p_sale AND voided_quantity=0)<>v_sent.line_count
 OR (SELECT count(*) FROM public.order_kitchen_inventory_events WHERE order_id=p_order)<>v_sent.line_count
 OR (SELECT count(*) FROM public.shift_operations WHERE shift_id=p_shift AND reference_type='sale' AND reference_id=p_sale AND payment_method='cash' AND amount=p_amount AND created_at>=v_started AND created_at<v_cutoff)<>1
 OR (SELECT count(*) FROM public.shift_operations WHERE reference_type='sale' AND reference_id=p_sale)<>1
 THEN RAISE EXCEPTION 'FISCAL_LINKED_PAYMENT_SOURCE_UNKNOWN'; END IF;
 -- Consumption is already recorded by kitchen send. The only expected
 -- settlement event change is the canonical settled_sale_id.
 IF (SELECT md5(jsonb_agg(to_jsonb(e)||jsonb_build_object('settled_sale_id',NULL) ORDER BY id)::text) FROM public.order_kitchen_inventory_events e WHERE order_id=p_order) IS DISTINCT FROM v_sent.events_digest
 THEN RAISE EXCEPTION 'FISCAL_LINKED_PAYMENT_SOURCE_UNKNOWN'; END IF;
 SELECT md5(jsonb_agg(to_jsonb(f) ORDER BY f.id)::text) INTO v_effect FROM public.order_kitchen_inventory_effects f JOIN public.order_kitchen_inventory_events e ON e.id=f.event_id WHERE e.order_id=p_order;
 IF v_effect IS DISTINCT FROM v_sent.effects_digest THEN RAISE EXCEPTION 'FISCAL_LINKED_PAYMENT_SOURCE_UNKNOWN'; END IF;
 SELECT id INTO STRICT v_journal FROM public.journal_entries WHERE branch_id=p_branch AND reference_type='sale' AND reference_id=p_sale AND entry_date=p_day;
 v_cash:=public.resolve_account_key(p_branch,'cash');
 SELECT sum(debit),sum(credit),sum(CASE WHEN account_id=v_cash THEN debit ELSE 0 END) INTO v_debit,v_credit,v_cash_debit
 FROM public.journal_entry_lines WHERE journal_entry_id=v_journal;
 IF v_cash IS NULL OR v_debit IS DISTINCT FROM v_credit OR v_cash_debit IS DISTINCT FROM p_amount THEN RAISE EXCEPTION 'FISCAL_LINKED_PAYMENT_SOURCE_UNKNOWN'; END IF;
 PERFORM private.fiscal_assert_open_date(v_org,p_branch,p_day);
 INSERT INTO private.fiscal_linked_sale_source(sale_id,order_id,branch_id,shift_id,effective_date,actor_id,operation_key,request_hash,journal_id,amount)
 VALUES(p_sale,p_order,p_branch,p_shift,p_day,auth.uid(),p_key,p_hash,v_journal,p_amount);
 UPDATE private.fiscal_period_registry SET evidence_revision=evidence_revision+1 WHERE branch_id=p_branch AND organization_id=v_org;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_linked_sale_ready(uuid),private.fiscal_linked_sale_active(uuid,uuid),
 private.fiscal_linked_sale_enter(uuid,uuid,uuid,uuid,text,text,numeric,numeric,text),
 private.fiscal_linked_sale_leaf(uuid,uuid,uuid,text,text),
 private.fiscal_linked_sale_touch(uuid,uuid,uuid,date,text,text,uuid,numeric) FROM PUBLIC,anon,authenticated,service_role;
DO $bind$
DECLARE d text;w text; a text; b text;
 leaf constant text:=$m$BEGIN v_fiscal_day:=private.fiscal_sale_stage_enter(p_branch_id,p_shift_id,p_payment_method,p_order_id,p_status); EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALE_ADMISSION_FAILED','detail',SQLERRM); END;$m$;
 wrap constant text:=$m$BEGIN PERFORM private.fiscal_sale_stage_enter(p_branch_id,p_shift_id,p_payment_method,p_order_id,p_status); EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALE_ADMISSION_FAILED','detail',SQLERRM); END;$m$;
 decl constant text:='v_sale_id uuid;';
 invoke constant text:='v_result := public.process_sale(';
 replay constant text:=$m$RETURN v_existing.response || jsonb_build_object('idempotent_replay',true);$m$;
 tail constant text:=$m$RETURN v_result;
END;$m$;
BEGIN
 d:=pg_get_functiondef('public.process_sale(text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,numeric,text,text,jsonb,uuid,text,uuid,uuid,integer)'::regprocedure);
 w:=pg_get_functiondef('public.process_sale_idempotent(text,text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,numeric,text,text,jsonb,uuid,text,uuid,uuid,integer)'::regprocedure);
 IF cardinality(string_to_array(d,leaf))<>2 OR cardinality(string_to_array(w,wrap))<>2 OR cardinality(string_to_array(w,decl))<>2
 OR cardinality(string_to_array(w,invoke))<>2 OR cardinality(string_to_array(w,replay))<>2 OR cardinality(string_to_array(w,tail))<>2
 THEN RAISE EXCEPTION 'fiscal linked checkout source drift'; END IF;
 a:=$m$BEGIN IF private.fiscal_linked_sale_active(p_branch_id,p_order_id) THEN
    PERFORM private.fiscal_linked_sale_leaf(p_branch_id,p_order_id,p_shift_id,p_payment_method,p_status);
  ELSE v_fiscal_day:=private.fiscal_sale_stage_enter(p_branch_id,p_shift_id,p_payment_method,p_order_id,p_status); END IF;
  EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALE_ADMISSION_FAILED','detail',SQLERRM); END;$m$;
 b:=$m$BEGIN IF private.fiscal_linked_sale_active(p_branch_id,p_order_id) THEN
    v_fiscal_linked_day:=private.fiscal_linked_sale_enter(p_branch_id,p_order_id,p_shift_id,p_warehouse_id,p_payment_method,p_status,p_total,p_paid_amount,v_key);
  ELSE PERFORM private.fiscal_sale_stage_enter(p_branch_id,p_shift_id,p_payment_method,p_order_id,p_status); END IF;
  EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALE_ADMISSION_FAILED','detail',SQLERRM); END;$m$;
 d:=replace(d,leaf,a);
 w:=replace(w,decl,decl||chr(10)||'  v_fiscal_linked_day date;');
 w:=replace(w,wrap,b);
 w:=replace(w,replay,$m$IF v_fiscal_linked_day IS NOT NULL AND NOT EXISTS(SELECT 1 FROM private.fiscal_linked_sale_source WHERE sale_id=v_existing.sale_id AND order_id=p_order_id
      AND branch_id=p_branch_id AND operation_key=v_key AND request_hash=v_request_hash AND actor_id=v_uid AND effective_date=v_fiscal_linked_day)
      THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LINKED_SOURCE_UNKNOWN'); END IF;
    $m$||replay);
 w:=replace(w,invoke,$m$IF v_fiscal_linked_day IS NOT NULL THEN
    INSERT INTO private.fiscal_linked_sale_context(xid,branch_id,order_id,shift_id,effective_date,actor_id,operation_key,request_hash)
    VALUES(txid_current(),p_branch_id,p_order_id,p_shift_id,v_fiscal_linked_day,v_uid,v_key,v_request_hash);
  END IF;
  $m$||invoke);
 w:=replace(w,tail,$m$IF v_fiscal_linked_day IS NOT NULL THEN
    IF COALESCE((v_result->>'success')::boolean,false) THEN
      PERFORM private.fiscal_linked_sale_touch(p_branch_id,p_order_id,p_shift_id,v_fiscal_linked_day,v_key,v_request_hash,v_sale_id,p_paid_amount);
    END IF;
    DELETE FROM private.fiscal_linked_sale_context WHERE xid=txid_current();
  END IF;
  $m$||tail);
 EXECUTE d; EXECUTE w;
END $bind$;
COMMIT;
