-- Server-issued invoice/workday identity; no activation, old client cannot promote an unbound number after receipt.
BEGIN;
CREATE TABLE private.fiscal_online_sale_ticket(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,branch_id uuid NOT NULL,receipt_id uuid NOT NULL REFERENCES private.fiscal_prospective_receipt(id),
 actor_id uuid NOT NULL,shift_id uuid NOT NULL,order_id uuid,invoice_number text NOT NULL,work_date date NOT NULL,
 source_digest text NOT NULL CHECK(source_digest~'^[0-9a-f]{32}$'),issued_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 UNIQUE(branch_id,invoice_number)
);
CREATE TABLE private.fiscal_online_sale_ticket_binding(
 ticket_id uuid PRIMARY KEY REFERENCES private.fiscal_online_sale_ticket(id),
 operation_key text NOT NULL,request_hash text NOT NULL CHECK(request_hash~'^[0-9a-f]{32}$'),operation_kind text NOT NULL CHECK(operation_kind IN('normal','split'))
);
CREATE TABLE private.fiscal_online_sale_context(
 xid bigint NOT NULL,branch_id uuid NOT NULL,invoice_number text NOT NULL,ticket_id uuid NOT NULL REFERENCES private.fiscal_online_sale_ticket(id),operation_kind text NOT NULL,
 PRIMARY KEY(xid,branch_id,invoice_number)
);
ALTER TABLE private.fiscal_online_sale_ticket ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.fiscal_online_sale_ticket_binding ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.fiscal_online_sale_context ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_online_sale_ticket,private.fiscal_online_sale_ticket_binding,private.fiscal_online_sale_context FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_online_ticket_immutable BEFORE UPDATE OR DELETE ON private.fiscal_online_sale_ticket FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE TRIGGER fiscal_online_ticket_binding_immutable BEFORE UPDATE OR DELETE ON private.fiscal_online_sale_ticket_binding FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

CREATE FUNCTION private.fiscal_online_sale_date_source(p_org uuid,p_branch uuid,p_shift uuid,p_order uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE day date;state public.business_day_state%ROWTYPE;cfg public.branch_settings%ROWTYPE;sh public.shifts%ROWTYPE;cutoff timestamptz;
BEGIN
 day:=private.fiscal_stage_current_fixed_date(p_org,p_branch);
 IF day IS NULL THEN RETURN NULL; END IF;
 SELECT * INTO state FROM public.business_day_state WHERE branch_id=p_branch;
 SELECT * INTO cfg FROM public.branch_settings WHERE branch_id=p_branch;
 SELECT * INTO sh FROM public.shifts WHERE branch_id=p_branch AND id=p_shift AND status='open';
 IF NOT FOUND OR sh.opened_at IS NULL OR sh.opened_at>statement_timestamp() THEN RETURN NULL; END IF;
 IF p_order IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.orders x WHERE x.branch_id=p_branch AND x.id=p_order AND x.status='open') THEN RETURN NULL; END IF;
 cutoff:=private.business_day_fixed_cutoff(p_branch,day);
 IF cutoff IS NULL OR statement_timestamp()>=cutoff THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('date',day,'digest',md5(jsonb_build_object('branch',p_branch,'date',day,'cutoff',cutoff,'state',to_jsonb(state),'mode',cfg.business_day_mode,'start',cfg.business_day_start,'end',cfg.business_day_end,'shift',sh.id,'shift_opened_at',sh.opened_at,'order',p_order)::text));
END $$;
REVOKE ALL ON FUNCTION private.fiscal_online_sale_date_source(uuid,uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.next_fiscal_pos_sale_number(p_branch_id uuid,p_shift_id uuid,p_order_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE org uuid;r private.fiscal_prospective_receipt%ROWTYPE;v_source jsonb;v_number jsonb;result jsonb;
BEGIN
 IF auth.uid() IS NULL THEN RETURN jsonb_build_object('success',false,'error','AUTH_REQUIRED'); END IF;
 IF NOT COALESCE(public.can_permission('pos.payment.take') AND public.user_may_access_branch(p_branch_id),false) THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
 SELECT organization_id INTO org FROM public.branches WHERE id=p_branch_id AND is_active;
 IF org IS NULL THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
 PERFORM 1 FROM public.organizations WHERE id=org AND is_active FOR KEY SHARE NOWAIT;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
 SELECT * INTO r FROM private.fiscal_period_current_receipt(org);
 IF r.id IS NULL THEN RETURN public.next_sale_document_number('sale'); END IF;
 IF NOT (r.final_boundaries ? p_branch_id::text) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ONLINE_SOURCE_REQUIRED'); END IF;
 PERFORM 1 FROM private.fiscal_period_registry WHERE branch_id=p_branch_id AND organization_id=org FOR SHARE NOWAIT;
 PERFORM 1 FROM public.branch_settings WHERE branch_id=p_branch_id FOR SHARE NOWAIT;
 PERFORM 1 FROM public.business_day_state WHERE branch_id=p_branch_id FOR SHARE NOWAIT;
 PERFORM 1 FROM public.shifts WHERE branch_id=p_branch_id AND id=p_shift_id AND status='open' FOR SHARE NOWAIT;
 v_source:=private.fiscal_online_sale_date_source(org,p_branch_id,p_shift_id,p_order_id);
 IF v_source IS NULL OR (v_source->>'date')::date<=r.through_date THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ONLINE_RELOAD_WORKDAY'); END IF;
 v_number:=public.next_sale_document_number('sale');
 IF v_number->>'success' IS DISTINCT FROM 'true' OR NULLIF(v_number->>'number','') IS NULL THEN RETURN v_number; END IF;
 -- The legacy sale counter/display is global by design; do not change it at
 -- fiscal rollover. Bind the returned number only to this authorized branch
 -- and refuse collisions instead of selecting another branch or numbering source.
 IF NOT COALESCE((v_number->>'raw')~'^[1-9][0-9]*$',false)
 OR EXISTS(SELECT 1 FROM public.sales x WHERE x.branch_id=p_branch_id AND x.invoice_number=v_number->>'number')
 OR EXISTS(SELECT 1 FROM private.fiscal_online_sale_ticket x WHERE x.branch_id=p_branch_id AND x.invoice_number=v_number->>'number')
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ONLINE_NUMBER_CONFLICT'); END IF;

 INSERT INTO private.fiscal_online_sale_ticket(organization_id,branch_id,receipt_id,actor_id,shift_id,order_id,invoice_number,work_date,source_digest)
 VALUES(org,p_branch_id,r.id,auth.uid(),p_shift_id,p_order_id,v_number->>'number',(v_source->>'date')::date,v_source->>'digest');
 RETURN v_number||jsonb_build_object('fiscal_work_date',v_source->>'date','original_workday_bound',true);
EXCEPTION WHEN lock_not_available THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ONLINE_BOUNDARY_BUSY');
END $$;
REVOKE ALL ON FUNCTION public.next_fiscal_pos_sale_number(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.next_fiscal_pos_sale_number(uuid,uuid,uuid) TO authenticated;
CREATE FUNCTION private.fiscal_online_sale_enter(p_branch uuid,p_shift uuid,p_order uuid,p_invoice text,p_key text,p_hash text,p_kind text)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE org uuid;r private.fiscal_prospective_receipt%ROWTYPE;t private.fiscal_online_sale_ticket%ROWTYPE;bound private.fiscal_online_sale_ticket_binding%ROWTYPE;src jsonb;
BEGIN
 SELECT organization_id INTO org FROM public.branches WHERE id=p_branch AND is_active;
 SELECT * INTO r FROM private.fiscal_period_current_receipt(org);
 IF r.id IS NULL THEN RETURN; END IF;
 IF NOT (r.final_boundaries ? p_branch::text) THEN RAISE EXCEPTION 'FISCAL_ONLINE_SOURCE_REQUIRED'; END IF;
 IF auth.uid() IS NULL OR NOT COALESCE(public.can_permission('pos.payment.take') AND public.user_may_access_branch(p_branch),false) THEN RAISE EXCEPTION 'FISCAL_ONLINE_SOURCE_REQUIRED'; END IF;
 SELECT * INTO t FROM private.fiscal_online_sale_ticket WHERE branch_id=p_branch AND invoice_number=p_invoice FOR UPDATE NOWAIT;
 IF NOT FOUND OR t.organization_id IS DISTINCT FROM org OR t.receipt_id IS DISTINCT FROM r.id OR t.actor_id IS DISTINCT FROM auth.uid()
 OR t.shift_id IS DISTINCT FROM p_shift OR t.order_id IS DISTINCT FROM p_order THEN RAISE EXCEPTION 'FISCAL_ONLINE_ORIGINAL_WORKDAY_REQUIRED'; END IF;
 src:=private.fiscal_online_sale_date_source(org,p_branch,p_shift,p_order);
 IF src IS NULL OR (src->>'date')::date IS DISTINCT FROM t.work_date OR src->>'digest' IS DISTINCT FROM t.source_digest OR t.work_date<=r.through_date
 THEN RAISE EXCEPTION 'FISCAL_ONLINE_RELOAD_WORKDAY'; END IF;
 SELECT * INTO bound FROM private.fiscal_online_sale_ticket_binding WHERE ticket_id=t.id;
 IF FOUND THEN
  IF bound.operation_key IS DISTINCT FROM p_key OR bound.request_hash IS DISTINCT FROM p_hash OR bound.operation_kind IS DISTINCT FROM p_kind THEN RAISE EXCEPTION 'FISCAL_ONLINE_ORIGINAL_ATTEMPT_REQUIRED'; END IF;
 ELSE INSERT INTO private.fiscal_online_sale_ticket_binding(ticket_id,operation_key,request_hash,operation_kind) VALUES(t.id,p_key,p_hash,p_kind); END IF;
 INSERT INTO private.fiscal_online_sale_context(xid,branch_id,invoice_number,ticket_id,operation_kind) VALUES(txid_current(),p_branch,p_invoice,t.id,p_kind);
EXCEPTION WHEN lock_not_available THEN RAISE EXCEPTION 'FISCAL_ONLINE_BOUNDARY_BUSY';
END $$;
CREATE FUNCTION private.fiscal_online_sale_leaf(p_branch uuid,p_shift uuid,p_order uuid,p_invoice text,p_kind text)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE org uuid;r private.fiscal_prospective_receipt%ROWTYPE;t private.fiscal_online_sale_ticket%ROWTYPE;src jsonb;
BEGIN
 SELECT organization_id INTO org FROM public.branches WHERE id=p_branch AND is_active;
 SELECT * INTO r FROM private.fiscal_period_current_receipt(org);
 IF r.id IS NULL THEN RETURN; END IF;
 IF NOT (r.final_boundaries ? p_branch::text) THEN RAISE EXCEPTION 'FISCAL_ONLINE_SOURCE_REQUIRED'; END IF;
 SELECT a.* INTO t FROM private.fiscal_online_sale_context c JOIN private.fiscal_online_sale_ticket a ON a.id=c.ticket_id
 WHERE c.xid=txid_current() AND c.branch_id=p_branch AND c.invoice_number=p_invoice AND c.operation_kind=p_kind AND a.receipt_id=r.id AND a.actor_id=auth.uid() AND a.shift_id=p_shift AND a.order_id IS NOT DISTINCT FROM p_order;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_ONLINE_ORIGINAL_WORKDAY_REQUIRED'; END IF;
 src:=private.fiscal_online_sale_date_source(org,p_branch,p_shift,p_order);
 IF src IS NULL OR (src->>'date')::date IS DISTINCT FROM t.work_date OR src->>'digest' IS DISTINCT FROM t.source_digest THEN RAISE EXCEPTION 'FISCAL_ONLINE_RELOAD_WORKDAY'; END IF;
END $$;
CREATE FUNCTION private.fiscal_online_sale_leave(p_branch uuid,p_invoice text)
RETURNS void LANGUAGE sql SET search_path=pg_catalog AS $$
 DELETE FROM private.fiscal_online_sale_context WHERE xid=txid_current() AND branch_id=p_branch AND invoice_number=p_invoice
$$;
REVOKE ALL ON FUNCTION private.fiscal_online_sale_enter(uuid,uuid,uuid,text,text,text,text),private.fiscal_online_sale_leaf(uuid,uuid,uuid,text,text),private.fiscal_online_sale_leave(uuid,text) FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION private.fiscal_online_sale_serialize(p_branch uuid)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE org uuid;
BEGIN
 SELECT organization_id INTO org FROM public.branches WHERE id=p_branch AND is_active;
 IF org IS NOT NULL THEN PERFORM 1 FROM public.organizations WHERE id=org AND is_active FOR KEY SHARE NOWAIT; END IF;
EXCEPTION WHEN lock_not_available THEN RAISE EXCEPTION 'FISCAL_ONLINE_BOUNDARY_BUSY';
END $$;
CREATE FUNCTION private.fiscal_online_sale_early_replay(p_branch uuid,p_key text,p_hash text,p_kind text)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE org uuid;i private.pos_sale_idempotency%ROWTYPE;
BEGIN
 IF auth.uid() IS NULL OR NOT COALESCE(public.user_may_access_branch(p_branch) AND public.can_permission('pos.payment.take'),false) THEN RETURN NULL; END IF;
 SELECT organization_id INTO org FROM public.branches WHERE id=p_branch AND is_active;
 IF NOT EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=org) THEN RETURN NULL; END IF;
 SELECT * INTO i FROM private.pos_sale_idempotency WHERE branch_id=p_branch AND operation_key=p_key;
 IF NOT FOUND THEN RETURN NULL; END IF;
 IF i.operation_kind IS DISTINCT FROM p_kind OR i.request_hash IS DISTINCT FROM p_hash THEN RETURN jsonb_build_object('success',false,'error','IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD'); END IF;
 IF i.created_by IS DISTINCT FROM auth.uid() THEN RETURN jsonb_build_object('success',false,'error','IDEMPOTENCY_KEY_OWNER_MISMATCH'); END IF;
 IF NOT EXISTS(SELECT 1 FROM public.sales s WHERE s.id=i.sale_id AND s.branch_id=p_branch) OR i.response->>'success' IS DISTINCT FROM 'true' OR i.response->>'sale_id' IS DISTINCT FROM i.sale_id::text
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ONLINE_SALE_SOURCE_UNVERIFIED'); END IF;
 RETURN i.response||jsonb_build_object('idempotent_replay',true);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_online_sale_serialize(uuid),private.fiscal_online_sale_early_replay(uuid,text,text,text) FROM PUBLIC,anon,authenticated,service_role;
DO $guards$
DECLARE d text;i record;anchor text;inject text;
BEGIN
 FOR i IN SELECT * FROM (VALUES
 ('public.process_sale_idempotent(text,text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,numeric,text,text,jsonb,uuid,text,uuid,uuid,integer)','normal',
 E'  BEGIN IF private.fiscal_linked_sale_active(p_branch_id,p_order_id) THEN\n',
 E'  IF v_fiscal_linked_day IS NOT NULL THEN\n    INSERT INTO private.fiscal_linked_sale_context'),
 ('public.process_sale_split_idempotent(text,text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,jsonb,text,jsonb,uuid,text,uuid,uuid,integer)','split',
 E'  BEGIN PERFORM private.fiscal_split_sale_stage_enter',
 E'  v_result := public.process_sale_split(')
 )q(sig,kind,early_anchor,enter_anchor) LOOP
  d:=pg_get_functiondef(i.sig::regprocedure);
  IF cardinality(string_to_array(d,i.early_anchor))<>2 OR cardinality(string_to_array(d,i.enter_anchor))<>2 OR cardinality(string_to_array(d,'  RETURN v_result;'))<>2
  THEN RAISE EXCEPTION 'FISCAL_ONLINE_WRAPPER_SOURCE_DRIFT: %',i.sig; END IF;
  inject:='  v_result:=private.fiscal_online_sale_early_replay(p_branch_id,v_key,v_request_hash,'||quote_literal(i.kind)||'); IF v_result IS NOT NULL THEN RETURN v_result; END IF;'||chr(10)||'  BEGIN PERFORM private.fiscal_online_sale_serialize(p_branch_id); EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object(''success'',false,''error'',SQLERRM); END;'||chr(10);
  d:=replace(d,i.early_anchor,inject||i.early_anchor);
  inject:='  BEGIN PERFORM private.fiscal_online_sale_enter(p_branch_id,p_shift_id,p_order_id,p_invoice_number,v_key,v_request_hash,'||quote_literal(i.kind)||'); EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object(''success'',false,''error'',SQLERRM); END;'||chr(10);
  d:=replace(d,i.enter_anchor,inject||i.enter_anchor);
  d:=replace(d,'  RETURN v_result;','  PERFORM private.fiscal_online_sale_leave(p_branch_id,p_invoice_number);'||chr(10)||'  RETURN v_result;');
  EXECUTE d;
 END LOOP;
 FOR i IN SELECT * FROM (VALUES
 ('public.process_sale(text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,numeric,text,text,jsonb,uuid,text,uuid,uuid,integer)','normal','FISCAL_SALE_ADMISSION_FAILED'),
 ('public.process_sale_split(text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,jsonb,text,jsonb,uuid,text,uuid,uuid,integer)','split','FISCAL_SPLIT_ADMISSION_FAILED')
 )q(sig,kind,err) LOOP
  d:=pg_get_functiondef(i.sig::regprocedure);
  anchor:='BEGIN PERFORM private.fiscal_refuse_offline_new_sale(p_branch_id,p_invoice_number);';
  IF cardinality(string_to_array(d,anchor))<>2 THEN RAISE EXCEPTION 'FISCAL_ONLINE_LEAF_SOURCE_DRIFT: %',i.sig; END IF;
  d:=replace(d,anchor,'BEGIN PERFORM private.fiscal_online_sale_serialize(p_branch_id); EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object(''success'',false,''error'',SQLERRM); END;'||chr(10)||anchor);
  anchor:='RETURN jsonb_build_object(''success'',false,''error'','||quote_literal(i.err)||',''detail'',SQLERRM); END;';
  IF cardinality(string_to_array(d,anchor))<>2 THEN RAISE EXCEPTION 'FISCAL_ONLINE_LEAF_STAGE_DRIFT: %',i.sig; END IF;
  d:=replace(d,anchor,anchor||chr(10)||'  BEGIN PERFORM private.fiscal_online_sale_leaf(p_branch_id,p_shift_id,p_order_id,p_invoice_number,'||quote_literal(i.kind)||'); EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object(''success'',false,''error'',SQLERRM); END;');
  EXECUTE d;
 END LOOP;
END $guards$;
COMMIT;
