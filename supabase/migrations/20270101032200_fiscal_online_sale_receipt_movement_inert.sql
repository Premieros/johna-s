-- Immutable ticket-to-sale proof and exact configured workday range for prospective report reads.
BEGIN;
ALTER TABLE private.fiscal_online_sale_ticket ADD COLUMN window_start timestamptz NOT NULL,ADD COLUMN window_end timestamptz NOT NULL,ADD CHECK(window_start<window_end);
CREATE OR REPLACE FUNCTION private.fiscal_online_sale_date_source(p_org uuid,p_branch uuid,p_shift uuid,p_order uuid)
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
 RETURN jsonb_build_object('date',day,'window_start',state.started_at,'window_end',cutoff,'digest',md5(jsonb_build_object('branch',p_branch,'date',day,'cutoff',cutoff,'state',to_jsonb(state),'mode',cfg.business_day_mode,'start',cfg.business_day_start,'end',cfg.business_day_end,'shift',sh.id,'shift_opened_at',sh.opened_at,'order',p_order)::text));
END $$;
REVOKE ALL ON FUNCTION private.fiscal_online_sale_date_source(uuid,uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION public.next_fiscal_pos_sale_number(p_branch_id uuid,p_shift_id uuid,p_order_id uuid)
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

 INSERT INTO private.fiscal_online_sale_ticket(organization_id,branch_id,receipt_id,actor_id,shift_id,order_id,invoice_number,work_date,source_digest,window_start,window_end)
 VALUES(org,p_branch_id,r.id,auth.uid(),p_shift_id,p_order_id,v_number->>'number',(v_source->>'date')::date,v_source->>'digest',(v_source->>'window_start')::timestamptz,(v_source->>'window_end')::timestamptz);
 RETURN v_number||jsonb_build_object('fiscal_work_date',v_source->>'date','original_workday_bound',true);
EXCEPTION WHEN lock_not_available THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ONLINE_BOUNDARY_BUSY');
END $$;
REVOKE ALL ON FUNCTION public.next_fiscal_pos_sale_number(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.next_fiscal_pos_sale_number(uuid,uuid,uuid) TO authenticated;
CREATE TABLE private.fiscal_online_sale_movement(
 sale_id uuid PRIMARY KEY REFERENCES public.sales(id),ticket_id uuid NOT NULL UNIQUE REFERENCES private.fiscal_online_sale_ticket(id),
 organization_id uuid NOT NULL,branch_id uuid NOT NULL,receipt_id uuid NOT NULL REFERENCES private.fiscal_prospective_receipt(id),
 work_date date NOT NULL,source_digest text NOT NULL CHECK(source_digest~'^[0-9a-f]{32}$')
);
ALTER TABLE private.fiscal_online_sale_movement ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_online_sale_movement FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_online_sale_movement_immutable BEFORE UPDATE OR DELETE ON private.fiscal_online_sale_movement FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

CREATE FUNCTION private.fiscal_online_sale_finish(p_branch uuid,p_invoice text,p_result jsonb)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE t private.fiscal_online_sale_ticket%ROWTYPE;b private.fiscal_online_sale_ticket_binding%ROWTYPE;i private.pos_sale_idempotency%ROWTYPE;
 sale uuid;stage jsonb;
BEGIN
 SELECT a.* INTO t FROM private.fiscal_online_sale_context c JOIN private.fiscal_online_sale_ticket a ON a.id=c.ticket_id
 WHERE c.xid=txid_current() AND c.branch_id=p_branch AND c.invoice_number=p_invoice;
 IF NOT FOUND THEN RETURN; END IF;
 IF p_result->>'success'='true' THEN
  sale:=NULLIF(p_result->>'sale_id','')::uuid;
  SELECT * INTO STRICT b FROM private.fiscal_online_sale_ticket_binding WHERE ticket_id=t.id;
  SELECT * INTO STRICT i FROM private.pos_sale_idempotency WHERE branch_id=t.branch_id AND operation_key=b.operation_key AND operation_kind=b.operation_kind AND request_hash=b.request_hash AND sale_id=sale AND created_by=t.actor_id;
  IF i.response->>'sale_id' IS DISTINCT FROM sale::text OR NOT EXISTS(SELECT 1 FROM public.sales s WHERE s.id=sale AND s.branch_id=t.branch_id AND s.invoice_number=t.invoice_number AND s.created_at>=t.window_start AND s.created_at<t.window_end) THEN RAISE EXCEPTION 'FISCAL_ONLINE_RECEIPT_SOURCE_UNVERIFIED'; END IF;
  IF b.operation_kind='split' THEN SELECT to_jsonb(f) INTO stage FROM private.fiscal_split_sale_source f WHERE f.sale_id=sale AND f.branch_id=t.branch_id AND f.shift_id=t.shift_id AND f.effective_date=t.work_date;
  ELSIF t.order_id IS NOT NULL THEN SELECT to_jsonb(f) INTO stage FROM private.fiscal_linked_sale_source f WHERE f.sale_id=sale AND f.branch_id=t.branch_id AND f.shift_id=t.shift_id AND f.effective_date=t.work_date AND f.order_id=t.order_id AND f.actor_id=t.actor_id AND f.operation_key=b.operation_key AND f.request_hash=b.request_hash;
  ELSE SELECT to_jsonb(f) INTO stage FROM private.fiscal_sale_source f WHERE f.sale_id=sale AND f.branch_id=t.branch_id AND f.shift_id=t.shift_id AND f.effective_date=t.work_date; END IF;
  IF stage IS NULL THEN RAISE EXCEPTION 'FISCAL_ONLINE_RECEIPT_SOURCE_UNVERIFIED'; END IF;
  INSERT INTO private.fiscal_online_sale_movement(sale_id,ticket_id,organization_id,branch_id,receipt_id,work_date,source_digest)
  VALUES(sale,t.id,t.organization_id,t.branch_id,t.receipt_id,t.work_date,md5(jsonb_build_object('ticket',to_jsonb(t),'binding',to_jsonb(b),'sale',sale,'stage',stage)::text));
 END IF;
 PERFORM private.fiscal_online_sale_leave(p_branch,p_invoice);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_online_sale_finish(uuid,text,jsonb) FROM PUBLIC,anon,authenticated,service_role;
DO $finish$
DECLARE s text;d text;anchor constant text:='PERFORM private.fiscal_online_sale_leave(p_branch_id,p_invoice_number);';
BEGIN
 FOREACH s IN ARRAY ARRAY['public.process_sale_idempotent(text,text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,numeric,text,text,jsonb,uuid,text,uuid,uuid,integer)','public.process_sale_split_idempotent(text,text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,jsonb,text,jsonb,uuid,text,uuid,uuid,integer)'] LOOP
  d:=pg_get_functiondef(s::regprocedure);
  IF cardinality(string_to_array(d,anchor))<>2 THEN RAISE EXCEPTION 'FISCAL_ONLINE_FINISH_SOURCE_DRIFT'; END IF;
  EXECUTE replace(d,anchor,'PERFORM private.fiscal_online_sale_finish(p_branch_id,p_invoice_number,v_result);');
 END LOOP;
END $finish$;
CREATE FUNCTION private.fiscal_online_sale_movement_proof(p_org uuid,p_branch uuid,p_sale uuid,p_day date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE m private.fiscal_online_sale_movement%ROWTYPE;t private.fiscal_online_sale_ticket%ROWTYPE;b private.fiscal_online_sale_ticket_binding%ROWTYPE;stage jsonb;
BEGIN
 SELECT * INTO m FROM private.fiscal_online_sale_movement WHERE sale_id=p_sale AND organization_id=p_org AND branch_id=p_branch AND work_date=p_day;
 IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt r WHERE r.id=m.receipt_id AND r.organization_id=p_org AND r.final_boundaries ? p_branch::text) THEN RETURN NULL; END IF;
 SELECT * INTO STRICT t FROM private.fiscal_online_sale_ticket WHERE id=m.ticket_id AND receipt_id=m.receipt_id AND branch_id=p_branch AND organization_id=p_org AND work_date=p_day;
 SELECT * INTO STRICT b FROM private.fiscal_online_sale_ticket_binding WHERE ticket_id=t.id;
 IF NOT EXISTS(SELECT 1 FROM private.pos_sale_idempotency i WHERE i.branch_id=p_branch AND i.operation_key=b.operation_key AND i.operation_kind=b.operation_kind AND i.request_hash=b.request_hash AND i.sale_id=p_sale AND i.created_by=t.actor_id AND i.response->>'sale_id'=p_sale::text) THEN RETURN NULL; END IF;
 IF b.operation_kind='split' THEN SELECT to_jsonb(f) INTO stage FROM private.fiscal_split_sale_source f WHERE f.sale_id=p_sale AND f.branch_id=p_branch AND f.shift_id=t.shift_id AND f.effective_date=p_day;
 ELSIF t.order_id IS NOT NULL THEN SELECT to_jsonb(f) INTO stage FROM private.fiscal_linked_sale_source f WHERE f.sale_id=p_sale AND f.branch_id=p_branch AND f.shift_id=t.shift_id AND f.effective_date=p_day AND f.order_id=t.order_id AND f.actor_id=t.actor_id AND f.operation_key=b.operation_key AND f.request_hash=b.request_hash;
 ELSE SELECT to_jsonb(f) INTO stage FROM private.fiscal_sale_source f WHERE f.sale_id=p_sale AND f.branch_id=p_branch AND f.shift_id=t.shift_id AND f.effective_date=p_day; END IF;
 IF stage IS NULL OR md5(jsonb_build_object('ticket',to_jsonb(t),'binding',to_jsonb(b),'sale',p_sale,'stage',stage)::text) IS DISTINCT FROM m.source_digest THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('receipt_id',m.receipt_id,'ticket_reference',t.id,'source_digest',m.source_digest,'work_date',p_day,'window_start',t.window_start,'window_end',t.window_end,'shift_id',t.shift_id);
EXCEPTION WHEN no_data_found THEN RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION private.fiscal_online_sale_movement_proof(uuid,uuid,uuid,date) FROM PUBLIC,anon,authenticated,service_role;
CREATE OR REPLACE FUNCTION private.fiscal_observe_selected_sale_event(p_org uuid,p_branch uuid,p_sale uuid,p_kind text,p_day date,p_old boolean)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE s public.sales%ROWTYPE; j public.journal_entries%ROWTYPE; source_shift uuid; source_date date;
 line_snapshot jsonb; v_tender_snapshot jsonb; drawer_snapshot jsonb; journal_snapshot jsonb; stock_snapshot jsonb;
 cash numeric; card numeric; gross numeric; line_total numeric; dr numeric; cr numeric; cogs numeric;
 cash_gl uuid; bank_gl uuid; cost_gl uuid; cash_effect numeric; bank_effect numeric; unit_cost_effect numeric; journal_count int;
 new_tenders jsonb; res jsonb; n int;ticket_proof jsonb;ws timestamptz;we timestamptz;
BEGIN
 IF NOT private.fiscal_stage_owner(p_org) OR NOT public.user_may_access_branch(p_branch)
 OR NOT public.can_permission('reports.financial') THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALES_ACCESS_REQUIRED'); END IF;
 IF p_kind NOT IN ('sale','refund') OR p_day IS NULL OR p_old IS NULL
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALES_EVENT_UNSUPPORTED'); END IF;
 SELECT s0.* INTO s FROM public.sales s0 JOIN public.branches b ON b.id=s0.branch_id AND b.organization_id=p_org AND b.is_active
  WHERE s0.id=p_sale AND s0.branch_id=p_branch;
 IF NOT FOUND OR s.total IS NULL OR s.total<=0 OR s.subtotal IS DISTINCT FROM s.total
 OR s.tax_amount IS DISTINCT FROM 0 OR s.discount_amount IS DISTINCT FROM 0 OR s.bonus_amount IS DISTINCT FROM 0
 OR s.payment_method NOT IN ('cash','split')
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALES_EVENT_UNSUPPORTED'); END IF;
 gross:=s.total;
 -- Existing immutable stage witness is required for new direct sources. Old
 -- source is only admitted by the saved-close and immutable pin in the selector.
 IF NOT p_old THEN
   IF s.payment_method='cash' THEN
    SELECT shift_id,effective_date INTO source_shift,source_date FROM private.fiscal_sale_source WHERE sale_id=p_sale AND branch_id=p_branch;
   ELSE
    SELECT f.shift_id,f.effective_date,f.tender_snapshot INTO source_shift,source_date,new_tenders FROM private.fiscal_split_sale_source f WHERE f.sale_id=p_sale AND f.branch_id=p_branch;
   END IF;
   IF NOT FOUND OR source_date IS DISTINCT FROM p_day THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALES_EVENT_DATE_UNVERIFIED'); END IF;
   ticket_proof:=private.fiscal_online_sale_movement_proof(p_org,p_branch,p_sale,p_day);
   IF ticket_proof IS NULL OR ticket_proof->>'shift_id' IS DISTINCT FROM source_shift::text THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALES_ORIGINAL_WORKDAY_UNVERIFIED'); END IF;
   ws:=(ticket_proof->>'window_start')::timestamptz;we:=(ticket_proof->>'window_end')::timestamptz;

 ELSE
   IF (s.created_at AT TIME ZONE 'Africa/Cairo')::date IS DISTINCT FROM p_day
   THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALES_EVENT_DATE_UNVERIFIED'); END IF;
   SELECT (array_agg(DISTINCT shift_id))[1],count(DISTINCT shift_id)::int INTO source_shift,n FROM public.shift_operations
   WHERE reference_id=p_sale AND reference_type='sale' AND operation_type='sale';
   IF n<>1 OR source_shift IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALES_EVENT_SOURCE_UNVERIFIED'); END IF;
 END IF;
 IF NOT EXISTS(SELECT 1 FROM public.shifts WHERE id=source_shift AND branch_id=p_branch)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALES_EVENT_SOURCE_UNVERIFIED'); END IF;
 SELECT jsonb_agg(jsonb_build_object('id',i.id,'product_id',i.product_id,'quantity',i.quantity,'unit_price',i.unit_price,'discount_amount',i.discount_amount,'total',i.total) ORDER BY i.id),
   sum(i.total) INTO line_snapshot,line_total FROM public.sale_items i WHERE i.sale_id=p_sale;
 IF line_snapshot IS NULL OR line_total IS DISTINCT FROM gross THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALES_LINES_UNVERIFIED'); END IF;
 SELECT jsonb_agg(to_jsonb(o) ORDER BY o.id),
  sum(o.amount) FILTER(WHERE o.payment_method='cash'),sum(o.amount) FILTER(WHERE o.payment_method='card'),
  count(*)::int INTO drawer_snapshot,cash,card,n FROM public.shift_operations o
 WHERE o.reference_id=p_sale AND o.reference_type=p_kind AND o.operation_type=p_kind AND o.shift_id=source_shift;
 IF drawer_snapshot IS NULL OR n<>(CASE s.payment_method WHEN 'cash' THEN 1 ELSE 2 END)
 OR EXISTS(SELECT 1 FROM public.shift_operations o WHERE o.reference_id=p_sale AND o.reference_type=p_kind AND (o.operation_type<>p_kind OR o.shift_id<>source_shift OR o.payment_method NOT IN ('cash','card') OR o.amount<=0 OR (CASE WHEN p_old THEN (o.created_at AT TIME ZONE 'Africa/Cairo')::date IS DISTINCT FROM p_day ELSE o.created_at IS NULL OR o.created_at<ws OR o.created_at>=we END)))
 OR COALESCE(cash,0)+COALESCE(card,0) IS DISTINCT FROM gross
 OR (s.payment_method='cash' AND (cash IS DISTINCT FROM gross OR card IS NOT NULL))
 OR (s.payment_method='split' AND (cash IS NULL OR card IS NULL))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALES_TENDER_UNVERIFIED'); END IF;
 -- Split original tender rows' amounts are immutable witness values; ignore
 -- subsequent refunded_amount and current invoice paid/refunded totals.
 IF s.payment_method='split' THEN
  SELECT jsonb_agg(jsonb_build_object('id',id,'payment_method',payment_method,'amount',amount) ORDER BY id) INTO v_tender_snapshot
  FROM public.sale_payments WHERE sale_id=p_sale AND branch_id=p_branch;
  IF v_tender_snapshot IS NULL OR jsonb_array_length(v_tender_snapshot)<>2
  OR (NOT p_old AND v_tender_snapshot IS DISTINCT FROM new_tenders)
  OR (SELECT sum((x->>'amount')::numeric) FROM jsonb_array_elements(v_tender_snapshot) x WHERE x->>'payment_method'='cash') IS DISTINCT FROM cash
  OR (SELECT sum((x->>'amount')::numeric) FROM jsonb_array_elements(v_tender_snapshot) x WHERE x->>'payment_method'='card') IS DISTINCT FROM card
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALES_TENDER_UNVERIFIED'); END IF;
 ELSE
  IF EXISTS(SELECT 1 FROM public.sale_payments WHERE sale_id=p_sale) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALES_TENDER_UNVERIFIED'); END IF;
  v_tender_snapshot:=jsonb_build_array(jsonb_build_object('payment_method','cash','amount',gross));
 END IF;
 SELECT count(*)::int INTO journal_count FROM public.journal_entries je WHERE je.branch_id=p_branch AND je.reference_type=p_kind
 AND ((p_kind='sale' AND je.reference_id=p_sale) OR (p_kind='refund' AND je.reference_number=s.invoice_number));
 IF journal_count<>1 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALES_JOURNAL_UNVERIFIED'); END IF;
 SELECT * INTO j FROM public.journal_entries je WHERE je.branch_id=p_branch AND je.reference_type=p_kind
 AND ((p_kind='sale' AND je.reference_id=p_sale) OR (p_kind='refund' AND je.reference_number=s.invoice_number))
 AND (je.entry_date=p_day OR (NOT p_old AND je.created_at>=ws AND je.created_at<we AND je.entry_date IN((je.created_at AT TIME ZONE 'UTC')::date,(je.created_at AT TIME ZONE 'Africa/Cairo')::date)));
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALES_JOURNAL_UNVERIFIED'); END IF;
 IF NOT p_old AND p_kind='refund' AND s.payment_method='split' AND NOT EXISTS(
 SELECT 1 FROM private.fiscal_split_refund_source f WHERE f.sale_id=p_sale AND f.branch_id=p_branch AND f.shift_id=source_shift AND f.effective_date=p_day AND f.refund_journal_id=j.id AND f.tender_snapshot=v_tender_snapshot)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALES_REFUND_SOURCE_UNVERIFIED'); END IF;
 SELECT account_id INTO cash_gl FROM public.account_mappings WHERE branch_id=p_branch AND semantic_key='cash';
 SELECT account_id INTO bank_gl FROM public.account_mappings WHERE branch_id=p_branch AND semantic_key='bank';
 SELECT account_id INTO cost_gl FROM public.account_mappings WHERE branch_id=p_branch AND semantic_key='cogs';
 IF cash_gl IS NULL OR bank_gl IS NULL OR cost_gl IS NULL OR cash_gl=bank_gl OR cash_gl=cost_gl OR bank_gl=cost_gl
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALES_JOURNAL_UNVERIFIED'); END IF;
 SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id),sum(l.debit),sum(l.credit),
  sum(l.debit-l.credit) FILTER (WHERE l.account_id=cash_gl),
  sum(l.debit-l.credit) FILTER (WHERE l.account_id=bank_gl),
  sum(l.debit-l.credit) FILTER (WHERE l.account_id=cost_gl)
 INTO journal_snapshot,dr,cr,cash_effect,bank_effect,cogs
 FROM public.journal_entry_lines l WHERE l.journal_entry_id=j.id;
 IF journal_snapshot IS NULL OR dr IS DISTINCT FROM cr OR cogs IS NULL
 OR cash_effect IS DISTINCT FROM (CASE WHEN p_kind='sale' THEN COALESCE(cash,0) ELSE -COALESCE(cash,0) END)
 OR COALESCE(bank_effect,0) IS DISTINCT FROM (CASE WHEN p_kind='sale' THEN COALESCE(card,0) ELSE -COALESCE(card,0) END)
 OR (p_kind='sale' AND cogs<=0) OR (p_kind='refund' AND cogs>=0)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALES_JOURNAL_UNVERIFIED'); END IF;
 SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id),round(-sum(l.quantity*l.unit_cost),2) INTO stock_snapshot,unit_cost_effect
 FROM public.inventory_unit_entries l WHERE l.branch_id=p_branch AND l.reference_id=p_sale AND l.reference_type='sale' AND l.entry_type=p_kind;
 IF stock_snapshot IS NULL OR unit_cost_effect IS DISTINCT FROM cogs
 OR EXISTS(SELECT 1 FROM public.inventory_ledger l WHERE l.branch_id=p_branch AND l.reference_id=p_sale AND l.reference_type='sale' AND l.entry_type=p_kind)
 OR EXISTS(SELECT 1 FROM public.inventory_unit_entries l WHERE l.branch_id=p_branch AND l.reference_id=p_sale AND l.reference_type='sale' AND l.entry_type=p_kind
   AND (l.unit_cost<=0 OR (p_kind='sale' AND l.quantity>=0) OR (p_kind='refund' AND l.quantity<=0) OR (CASE WHEN p_old THEN (l.created_at AT TIME ZONE 'Africa/Cairo')::date IS DISTINCT FROM p_day ELSE l.created_at IS NULL OR l.created_at<ws OR l.created_at>=we END)))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALES_COST_SOURCE_UNVERIFIED'); END IF;
 res:=jsonb_build_object('sale_id',p_sale,'branch_id',p_branch,'effective_date',p_day,'event_kind',p_kind,
 'invoice',jsonb_build_object('invoice_number',s.invoice_number,'subtotal',s.subtotal,'total',gross,'tax',s.tax_amount,'discount',s.discount_amount),
 'items',line_snapshot,'tender_snapshot',v_tender_snapshot,'drawer_source',drawer_snapshot,'journal_source',to_jsonb(j),'journal_lines',journal_snapshot,
 'inventory_source',stock_snapshot,'gross_effect',CASE WHEN p_kind='sale' THEN gross ELSE -gross END,
 'cash_effect',CASE WHEN p_kind='sale' THEN COALESCE(cash,0) ELSE -COALESCE(cash,0) END,
 'card_effect',CASE WHEN p_kind='sale' THEN COALESCE(card,0) ELSE -COALESCE(card,0) END,'recorded_cogs_effect',cogs);
 IF NOT p_old THEN res:=res||jsonb_build_object('original_workday_source',ticket_proof); END IF;
 RETURN jsonb_build_object('success',true,'source',res,'source_digest',md5(res::text));
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_observe_selected_sale_event(uuid,uuid,uuid,text,date,boolean) FROM PUBLIC,anon,authenticated,service_role;

COMMIT;
