-- Use exact saved old report boundary, not calendar day; preserve original archived payload.
BEGIN;
CREATE OR REPLACE FUNCTION private.fiscal_observe_selected_sale_event(p_org uuid,p_branch uuid,p_sale uuid,p_kind text,p_day date,p_old boolean)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE s public.sales%ROWTYPE; j public.journal_entries%ROWTYPE; source_shift uuid; source_date date;
 line_snapshot jsonb; v_tender_snapshot jsonb; drawer_snapshot jsonb; journal_snapshot jsonb; stock_snapshot jsonb;
 cash numeric; card numeric; gross numeric; line_total numeric; dr numeric; cr numeric; cogs numeric;
 cash_gl uuid; bank_gl uuid; cost_gl uuid; cash_effect numeric; bank_effect numeric; unit_cost_effect numeric; journal_count int;
 new_tenders jsonb; res jsonb; n int;ticket_proof jsonb;ws timestamptz;we timestamptz;old_receipt private.fiscal_prospective_receipt%ROWTYPE;old_report jsonb;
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
   SELECT * INTO old_receipt FROM private.fiscal_receipt_for_branch_date(p_branch,p_day);
   IF old_receipt.id IS NULL OR old_receipt.organization_id IS DISTINCT FROM p_org OR p_day>old_receipt.through_date THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALES_EVENT_DATE_UNVERIFIED'); END IF;
   old_report:=private.fiscal_prospective_period_treasury_read(p_org,p_branch,old_receipt.id,p_day,p_day);
   IF old_report->>'success' IS DISTINCT FROM 'true' OR NOT COALESCE(pg_input_is_valid(old_report->'rows'->0->'recorded_report'->>'window_start','timestamp with time zone'),false) OR NOT COALESCE(pg_input_is_valid(old_report->'rows'->0->'recorded_report'->>'window_end','timestamp with time zone'),false)
   THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALES_EVENT_DATE_UNVERIFIED'); END IF;
   ws:=(old_report->'rows'->0->'recorded_report'->>'window_start')::timestamptz;we:=(old_report->'rows'->0->'recorded_report'->>'window_end')::timestamptz;
   IF ws>=we OR s.created_at IS NULL OR s.created_at<ws OR s.created_at>=we THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALES_EVENT_DATE_UNVERIFIED'); END IF;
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
 OR EXISTS(SELECT 1 FROM public.shift_operations o WHERE o.reference_id=p_sale AND o.reference_type=p_kind AND (o.operation_type<>p_kind OR o.shift_id<>source_shift OR o.payment_method NOT IN ('cash','card') OR o.amount<=0 OR (o.created_at IS NULL OR o.created_at<ws OR o.created_at>=we)))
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
 AND je.created_at>=ws AND je.created_at<we AND (je.entry_date=p_day OR je.entry_date IN((je.created_at AT TIME ZONE 'UTC')::date,(je.created_at AT TIME ZONE 'Africa/Cairo')::date));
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
 IF journal_snapshot IS NULL OR dr IS DISTINCT FROM cr OR cogs IS NULL OR EXISTS(SELECT 1 FROM public.journal_entry_lines x WHERE x.journal_entry_id=j.id AND (x.created_at IS NULL OR x.created_at<ws OR x.created_at>=we))
 OR cash_effect IS DISTINCT FROM (CASE WHEN p_kind='sale' THEN COALESCE(cash,0) ELSE -COALESCE(cash,0) END)
 OR COALESCE(bank_effect,0) IS DISTINCT FROM (CASE WHEN p_kind='sale' THEN COALESCE(card,0) ELSE -COALESCE(card,0) END)
 OR (p_kind='sale' AND cogs<=0) OR (p_kind='refund' AND cogs>=0)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALES_JOURNAL_UNVERIFIED'); END IF;
 SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id),round(-sum(l.quantity*l.unit_cost),2) INTO stock_snapshot,unit_cost_effect
 FROM public.inventory_unit_entries l WHERE l.branch_id=p_branch AND l.reference_id=p_sale AND l.reference_type='sale' AND l.entry_type=p_kind;
 IF stock_snapshot IS NULL OR unit_cost_effect IS DISTINCT FROM cogs
 OR EXISTS(SELECT 1 FROM public.inventory_ledger l WHERE l.branch_id=p_branch AND l.reference_id=p_sale AND l.reference_type='sale' AND l.entry_type=p_kind)
 OR EXISTS(SELECT 1 FROM public.inventory_unit_entries l WHERE l.branch_id=p_branch AND l.reference_id=p_sale AND l.reference_type='sale' AND l.entry_type=p_kind
   AND (l.unit_cost<=0 OR (p_kind='sale' AND l.quantity>=0) OR (p_kind='refund' AND l.quantity<=0) OR (l.created_at IS NULL OR l.created_at<ws OR l.created_at>=we)))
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

CREATE OR REPLACE FUNCTION private.fiscal_prospective_selected_sale_read(p_org uuid,p_branch uuid,p_receipt uuid,p_sale uuid,p_from date,p_to date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE; scope uuid[]; cap private.fiscal_prospective_capture%ROWTYPE;
 base_pin private.fiscal_prospective_sale_event_pin%ROWTYPE; return_pin private.fiscal_prospective_sale_event_pin%ROWTYPE;
 obs jsonb; daily jsonb; events jsonb; old_side boolean; refund_exists boolean;terminal_end timestamptz;terminal_report jsonb;
BEGIN
 IF NOT private.fiscal_stage_owner(p_org) OR NOT public.user_may_access_branch(p_branch) OR NOT public.can_permission('reports.financial')
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALES_ACCESS_REQUIRED'); END IF;
 SELECT * INTO r FROM private.fiscal_prospective_receipt WHERE id=p_receipt AND organization_id=p_org AND final_boundaries ? p_branch::text;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_RECEIPT_REQUIRED'); END IF;
 SELECT * INTO cap FROM private.fiscal_prospective_capture WHERE id=r.capture_id AND organization_id=p_org AND owner_id=r.owner_id AND through_date=r.through_date AND captured_at<=r.confirmed_at;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_CAPTURE_UNVERIFIED'); END IF;
 SELECT array_agg(id ORDER BY id) INTO scope FROM public.branches WHERE organization_id=p_org;
 IF scope IS NULL OR EXISTS(SELECT 1 FROM public.branches WHERE organization_id=p_org AND is_active IS DISTINCT FROM true)
 OR EXISTS(SELECT 1 FROM unnest(scope) s(id) WHERE NOT public.user_may_access_branch(s.id))
 OR (SELECT array_agg(key::uuid ORDER BY key::uuid) FROM jsonb_object_keys(r.final_boundaries) t(key)) IS DISTINCT FROM scope
 OR (SELECT array_agg(key::uuid ORDER BY key::uuid) FROM jsonb_object_keys(cap.boundaries) t(key)) IS DISTINCT FROM scope
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN'); END IF;
 IF p_from IS NULL OR p_to IS NULL OR p_from>p_to OR p_to-p_from>30 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_RANGE_UNSUPPORTED'); END IF;
 IF p_from<=r.through_date AND p_to>r.through_date THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PERIOD_CROSS_CUTOFF'); END IF;
 old_side:=p_to<=r.through_date;
 SELECT * INTO base_pin FROM private.fiscal_prospective_sale_event_pin WHERE receipt_id=p_receipt AND branch_id=p_branch AND sale_id=p_sale AND event_kind='sale'
 AND effective_date BETWEEN p_from AND p_to;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALES_EVENT_UNPINNED','recorded_event',NULL); END IF;
 IF (old_side AND (base_pin.captured_at<cap.captured_at OR base_pin.captured_at>r.confirmed_at))
 OR (NOT old_side AND base_pin.captured_at<r.confirmed_at)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALES_CAPTURE_UNVERIFIED'); END IF;
 -- Old saved report identity is required; no live source fallback for old.
 IF old_side THEN
  daily:=private.fiscal_prospective_period_treasury_read(p_org,p_branch,p_receipt,base_pin.effective_date,base_pin.effective_date);
  IF daily->>'success' IS DISTINCT FROM 'true' THEN RETURN daily; END IF;
  terminal_report:=private.fiscal_prospective_period_treasury_read(p_org,p_branch,p_receipt,r.through_date,r.through_date);
  IF terminal_report->>'success' IS DISTINCT FROM 'true' OR NOT COALESCE(pg_input_is_valid(terminal_report->'rows'->0->'recorded_report'->>'window_end','timestamp with time zone'),false) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALES_EVENT_DATE_UNVERIFIED'); END IF;
  terminal_end:=(terminal_report->'rows'->0->'recorded_report'->>'window_end')::timestamptz;
  IF jsonb_typeof(daily->'rows'->0->'recorded_report'->'sales_details') IS DISTINCT FROM 'array'
  OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(daily->'rows'->0->'recorded_report'->'sales_details') x WHERE x->>'sale_id'=p_sale::text)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OLD_SALE_NOT_PINNED_IN_CLOSE'); END IF;
 ELSE
  -- New read still requires exact original terminal witness. New sources may
  -- be current-day events; do not imply a fully closed report or physical balance.
  daily:=private.fiscal_prospective_period_treasury_read(p_org,p_branch,p_receipt,r.through_date,r.through_date);
  IF daily->>'success' IS DISTINCT FROM 'true' THEN RETURN daily; END IF;
 END IF;
 obs:=private.fiscal_observe_selected_sale_event(p_org,p_branch,p_sale,'sale',base_pin.effective_date,old_side);
 IF (NOT old_side AND obs->'source'->'original_workday_source'->>'receipt_id' IS DISTINCT FROM r.id::text) OR obs->>'success' IS DISTINCT FROM 'true' OR obs->>'source_digest' IS DISTINCT FROM base_pin.source_digest
 OR obs->'source' IS DISTINCT FROM base_pin.source_payload
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALES_ORIGINAL_EVENT_UNVERIFIED','recorded_event',NULL); END IF;
 events:=jsonb_build_array(base_pin.source_payload);
 SELECT * INTO return_pin FROM private.fiscal_prospective_sale_event_pin WHERE receipt_id=p_receipt AND branch_id=p_branch AND sale_id=p_sale AND event_kind='refund';
 refund_exists:=FOUND;
 IF refund_exists THEN
  IF return_pin.effective_date IS DISTINCT FROM base_pin.effective_date
    OR (old_side AND (return_pin.captured_at<base_pin.captured_at OR return_pin.captured_at>r.confirmed_at))
    OR (NOT old_side AND return_pin.captured_at<base_pin.captured_at)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALES_REFUND_DATE_UNSUPPORTED'); END IF;
  obs:=private.fiscal_observe_selected_sale_event(p_org,p_branch,p_sale,'refund',return_pin.effective_date,old_side);
  IF obs->>'success' IS DISTINCT FROM 'true' OR obs->>'source_digest' IS DISTINCT FROM return_pin.source_digest
    OR obs->'source' IS DISTINCT FROM return_pin.source_payload
    OR (base_pin.source_payload->>'recorded_cogs_effect')::numeric IS DISTINCT FROM -(return_pin.source_payload->>'recorded_cogs_effect')::numeric
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALES_REFUND_EVENT_UNVERIFIED'); END IF;
  events:=events||jsonb_build_array(return_pin.source_payload);
 ELSIF EXISTS(SELECT 1 FROM public.shift_operations o WHERE o.reference_id=p_sale AND o.reference_type='refund'
    AND (NOT old_side OR o.created_at IS NULL OR o.created_at<=terminal_end))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALES_REFUND_EVENT_UNPINNED'); END IF;
 -- Old historical close intentionally ignores later refund activity, preserving
 -- the receipt's old snapshot. New correction or partial refund unsupported.
 IF NOT old_side AND EXISTS(SELECT 1 FROM private.fiscal_payment_correction_source WHERE sale_id=p_sale)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SALES_CORRECTION_UNSUPPORTED'); END IF;
 RETURN jsonb_build_object('success',true,'ready',false,'receipt_id',r.id,'period_side',CASE WHEN old_side THEN 'old' ELSE 'new' END,
 'selected_invoice_only',true,'complete_period_report',false,'historically_certified',false,'events',events,
 'recorded_net', (SELECT sum((e->>'gross_effect')::numeric) FROM jsonb_array_elements(events) e),
 'recorded_cash',(SELECT sum((e->>'cash_effect')::numeric) FROM jsonb_array_elements(events) e),
 'recorded_card',(SELECT sum((e->>'card_effect')::numeric) FROM jsonb_array_elements(events) e),
 'recorded_cogs',(SELECT sum((e->>'recorded_cogs_effect')::numeric) FROM jsonb_array_elements(events) e));
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_prospective_selected_sale_read(uuid,uuid,uuid,uuid,date,date) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
