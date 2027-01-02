-- Reconcile existing treasury and drawer effects to exact native journal
-- and tender sources; never replay a movement or rewrite a declared date.
BEGIN;
CREATE TABLE private.fiscal_late_cash_reconciliation(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),observation_id uuid NOT NULL REFERENCES private.fiscal_late_existing_event_observation(id),
 owner_id uuid NOT NULL,organization_id uuid NOT NULL,request_id uuid NOT NULL,observation_digest text NOT NULL,
 reconciliation_digest text NOT NULL CHECK(reconciliation_digest~'^[0-9a-f]{32}$'),source_count integer NOT NULL,
 verified_count integer NOT NULL,unresolved_count integer NOT NULL,created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 CHECK(source_count=verified_count+unresolved_count),UNIQUE(observation_id,request_id)
);
CREATE TABLE private.fiscal_late_cash_reconciliation_pin(
 reconciliation_id uuid NOT NULL REFERENCES private.fiscal_late_cash_reconciliation(id),
 family text NOT NULL CHECK(family IN('treasury','drawer','expense','orphan_journal')),source_key text NOT NULL,
 status text NOT NULL CHECK(status IN('verified','unresolved')),reason text,
 source_digest text NOT NULL,payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='object'),pin_digest text NOT NULL,
 CHECK((status='unresolved')=(reason IS NOT NULL)),PRIMARY KEY(reconciliation_id,family,source_key)
);
ALTER TABLE private.fiscal_late_cash_reconciliation ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.fiscal_late_cash_reconciliation_pin ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_late_cash_reconciliation,private.fiscal_late_cash_reconciliation_pin FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_late_cash_reconciliation_immutable BEFORE UPDATE OR DELETE ON private.fiscal_late_cash_reconciliation FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE TRIGGER fiscal_late_cash_pin_immutable BEFORE UPDATE OR DELETE ON private.fiscal_late_cash_reconciliation_pin FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

CREATE FUNCTION private.fiscal_late_cash_window(o private.fiscal_late_existing_event_observation,p_branch uuid,p_event timestamptz)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT CASE WHEN count(*)=1 THEN (jsonb_agg(x)->0) ELSE NULL END
 FROM jsonb_array_elements(o.window_manifest)b CROSS JOIN LATERAL jsonb_array_elements(b->'windows')x
 WHERE b->>'branch'=p_branch::text AND b->>'terminal_valid'='true' AND p_event>=(b->>'cutoff')::timestamptz
 AND p_event>=(x->>'start')::timestamptz AND p_event<(x->>'end')::timestamptz AND p_event<=o.observed_at
$$;
REVOKE ALL ON FUNCTION private.fiscal_late_cash_window(private.fiscal_late_existing_event_observation,uuid,timestamptz) FROM PUBLIC,anon,authenticated,service_role;
-- Uniform journal source fact for known exact canonical reference types.
-- CURRENT_DATE in the native writer is a calendar label, not a work-day
-- certificate. A different declared date is retained, and is only resolved
-- if original source identity, transaction timestamp, window, and GL proof
-- all agree; unrelated manual effective dates remain conflicts.
CREATE FUNCTION private.fiscal_late_cash_linked_journal(o private.fiscal_late_existing_event_observation,p_branch uuid,p_kind text,p_ref uuid,p_number text,p_event timestamptz)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE j public.journal_entries%ROWTYPE;e private.fiscal_late_existing_event%ROWTYPE;win jsonb;lines jsonb;n int;dr numeric;cr numeric;bad boolean;digest text;work date;resolution text;
BEGIN
 IF p_kind NOT IN('treasury_deposit','treasury_withdrawal','treasury_transfer','treasury_transfer_out','treasury_transfer_in','sale','refund','expense','expense_reversal')
 OR p_event IS NULL OR (p_kind='refund' AND p_number IS NULL) OR (p_kind<>'refund' AND p_ref IS NULL) THEN RETURN NULL; END IF;
 win:=private.fiscal_late_cash_window(o,p_branch,p_event);
 IF win IS NULL THEN RETURN NULL; END IF;
 work:=(win->>'date')::date;
 IF (SELECT count(*) FROM public.journal_entries je WHERE je.branch_id=p_branch AND je.reference_type=p_kind AND je.created_at=p_event
 AND ((p_kind='refund' AND je.reference_number=p_number) OR (p_kind<>'refund' AND je.reference_id=p_ref AND (p_number IS NULL OR je.reference_number=p_number))))<>1 THEN RETURN NULL; END IF;
 SELECT * INTO j FROM public.journal_entries je WHERE je.branch_id=p_branch AND je.reference_type=p_kind AND je.created_at=p_event
 AND ((p_kind='refund' AND je.reference_number=p_number) OR (p_kind<>'refund' AND je.reference_id=p_ref AND (p_number IS NULL OR je.reference_number=p_number)));
 SELECT * INTO e FROM private.fiscal_late_existing_event WHERE observation_id=o.id AND branch_id=p_branch AND source_kind='journal' AND source_id=j.id::text AND source_role='entry';
 IF NOT FOUND OR e.event_at IS DISTINCT FROM j.created_at OR e.declared_date IS DISTINCT FROM j.entry_date THEN RETURN NULL; END IF;
 IF e.recognition_status='recognized_new' AND e.effective_date=work THEN resolution:='recorded_work_date';
 ELSIF e.recognition_status IN('date_conflict','late_old_effective_date') AND j.entry_date<>work
  AND j.entry_date IN((j.created_at AT TIME ZONE 'UTC')::date,(j.created_at AT TIME ZONE 'Africa/Cairo')::date)
 THEN resolution:='linked_native_calendar_date_not_work_date';
 ELSE RETURN NULL; END IF;
 SELECT md5(jsonb_build_array(to_jsonb(j),coalesce(jsonb_agg(to_jsonb(l) ORDER BY l.id),'[]'::jsonb))::text),
  count(*)::int,sum(l.debit),sum(l.credit),
  bool_or(l.debit IS NULL OR l.credit IS NULL OR l.debit<0 OR l.credit<0 OR (l.debit>0 AND l.credit>0) OR (l.debit=0 AND l.credit=0)
   OR l.created_at IS DISTINCT FROM p_event OR coa.id IS NULL OR coa.branch_id IS DISTINCT FROM p_branch
   OR (l.customer_id IS NOT NULL AND (cu.id IS NULL OR cu.branch_id IS DISTINCT FROM p_branch))
   OR (l.supplier_id IS NOT NULL AND (su.id IS NULL OR su.branch_id IS DISTINCT FROM p_branch))),
  coalesce(jsonb_agg(jsonb_build_object('id',l.id,'account_id',l.account_id,'debit',l.debit,'credit',l.credit) ORDER BY l.id),'[]'::jsonb)
 INTO digest,n,dr,cr,bad,lines FROM public.journal_entry_lines l
 LEFT JOIN public.chart_of_accounts coa ON coa.id=l.account_id LEFT JOIN public.customers cu ON cu.id=l.customer_id LEFT JOIN public.suppliers su ON su.id=l.supplier_id
 WHERE l.journal_entry_id=j.id;
 IF digest IS DISTINCT FROM e.source_digest OR n<2 OR bad IS DISTINCT FROM false OR dr IS NULL OR dr<=0 OR dr IS DISTINCT FROM cr THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('journal_id',j.id,'source_digest',e.source_digest,'reference_type',j.reference_type,'declared_entry_date',j.entry_date,'work_date',work,
  'date_resolution',resolution,'window_digest',win->>'digest','lines',lines,'debit',dr,'credit',cr);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_cash_linked_journal(private.fiscal_late_existing_event_observation,uuid,text,uuid,text,timestamptz) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.fiscal_late_cash_gl_effect(p_journal jsonb,p_account uuid)
RETURNS numeric LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
 SELECT coalesce(sum((x->>'debit')::numeric-(x->>'credit')::numeric),0) FROM jsonb_array_elements(p_journal->'lines')x WHERE x->>'account_id'=p_account::text
$$;
REVOKE ALL ON FUNCTION private.fiscal_late_cash_gl_effect(jsonb,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Actual linked ordinary deposit/withdrawal and each transfer side. Legacy
-- deposit/withdrawal omits org/side branch fields by canonical design; only
-- exact same-branch account and matching capital journal makes this eligible.
CREATE FUNCTION private.fiscal_late_treasury_fact(o private.fiscal_late_existing_event_observation,e private.fiscal_late_existing_event)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE t public.treasury_transactions%ROWTYPE;fa public.treasury_accounts%ROWTYPE;ta public.treasury_accounts%ROWTYPE;
 a private.fiscal_late_observed_archive%ROWTYPE;jf jsonb;jt jsonb;effects jsonb:='[]';journals jsonb:='[]';cap uuid;cf uuid;ct uuid;digest text;amount numeric;
BEGIN
 IF e.observation_id IS DISTINCT FROM o.id OR e.source_kind<>'treasury' OR e.source_role<>'record' THEN RETURN NULL; END IF;
 SELECT * INTO a FROM private.fiscal_late_observed_archive WHERE id=o.archive_id;
 SELECT * INTO t FROM public.treasury_transactions WHERE id=e.source_id::uuid AND branch_id=e.branch_id;
 IF NOT FOUND OR t.created_at IS DISTINCT FROM e.event_at OR t.amount<=0 OR t.amount<>round(t.amount,2)
 OR NOT t.branch_id=ANY(a.branch_scope) THEN RETURN NULL; END IF;
 amount:=t.amount;
 SELECT * INTO fa FROM public.treasury_accounts WHERE id=t.from_account_id;
 SELECT * INTO ta FROM public.treasury_accounts WHERE id=t.to_account_id;
 -- Preserve the exact recognition hash including null joined account shape.
 SELECT md5(jsonb_build_array(to_jsonb(tx),to_jsonb(f),to_jsonb(z))::text) INTO digest
 FROM public.treasury_transactions tx LEFT JOIN public.treasury_accounts f ON f.id=tx.from_account_id LEFT JOIN public.treasury_accounts z ON z.id=tx.to_account_id WHERE tx.id=t.id;
 IF digest IS DISTINCT FROM e.source_digest THEN RETURN NULL; END IF;
 IF t.transaction_type='deposit' THEN
  IF t.from_account_id IS NOT NULL OR ta.id IS NULL OR ta.branch_id IS DISTINCT FROM t.branch_id OR ta.organization_id IS DISTINCT FROM o.organization_id OR ta.scope IS DISTINCT FROM 'branch'
  OR NOT COALESCE((ta.kind='branch_cash' AND ta.account_type='cash') OR (ta.kind='bank' AND ta.account_type='bank'),false) OR (t.organization_id IS NOT NULL AND t.organization_id<>o.organization_id)
  OR t.from_branch_id IS NOT NULL OR (t.to_branch_id IS NOT NULL AND t.to_branch_id<>t.branch_id)
  OR (t.reference_type IS NOT NULL AND t.reference_type<>'treasury_deposit') OR (t.reference_id IS NOT NULL AND t.reference_id<>t.id)
  THEN RETURN NULL; END IF;
  jt:=private.fiscal_late_cash_linked_journal(o,t.branch_id,'treasury_deposit',t.id,t.reference_number,t.created_at);
  SELECT account_id INTO cap FROM public.account_mappings WHERE branch_id=t.branch_id AND semantic_key='capital';
  IF jt IS NULL OR cap IS NULL OR cap=ta.account_id OR jsonb_array_length(jt->'lines')<>2 OR private.fiscal_late_cash_gl_effect(jt,ta.account_id)<>amount OR private.fiscal_late_cash_gl_effect(jt,cap)<>-amount THEN RETURN NULL; END IF;
  journals:=jsonb_build_array(jt);effects:=jsonb_build_array(jsonb_build_object('branch_id',ta.branch_id,'treasury_account_id',ta.id,'account_kind',ta.kind,'work_date',jt->>'work_date','direction','in','amount',amount));
 ELSIF t.transaction_type='withdrawal' THEN
  IF t.to_account_id IS NOT NULL OR fa.id IS NULL OR fa.branch_id IS DISTINCT FROM t.branch_id OR fa.organization_id IS DISTINCT FROM o.organization_id OR fa.scope IS DISTINCT FROM 'branch'
  OR NOT COALESCE((fa.kind='branch_cash' AND fa.account_type='cash') OR (fa.kind='bank' AND fa.account_type='bank'),false) OR (t.organization_id IS NOT NULL AND t.organization_id<>o.organization_id)
  OR t.to_branch_id IS NOT NULL OR (t.from_branch_id IS NOT NULL AND t.from_branch_id<>t.branch_id)
  OR (t.reference_type IS NOT NULL AND t.reference_type<>'treasury_withdrawal') OR (t.reference_id IS NOT NULL AND t.reference_id<>t.id)
  THEN RETURN NULL; END IF;
  jf:=private.fiscal_late_cash_linked_journal(o,t.branch_id,'treasury_withdrawal',t.id,t.reference_number,t.created_at);
  SELECT account_id INTO cap FROM public.account_mappings WHERE branch_id=t.branch_id AND semantic_key='capital';
  IF jf IS NULL OR cap IS NULL OR cap=fa.account_id OR jsonb_array_length(jf->'lines')<>2 OR private.fiscal_late_cash_gl_effect(jf,fa.account_id)<>-amount OR private.fiscal_late_cash_gl_effect(jf,cap)<>amount THEN RETURN NULL; END IF;
  journals:=jsonb_build_array(jf);effects:=jsonb_build_array(jsonb_build_object('branch_id',fa.branch_id,'treasury_account_id',fa.id,'account_kind',fa.kind,'work_date',jf->>'work_date','direction','out','amount',-amount));
 ELSIF t.transaction_type='transfer' THEN
  IF fa.id IS NULL OR ta.id IS NULL OR fa.id=ta.id OR fa.account_id=ta.account_id OR t.organization_id IS DISTINCT FROM o.organization_id
   OR fa.organization_id IS DISTINCT FROM o.organization_id OR ta.organization_id IS DISTINCT FROM o.organization_id
   OR t.branch_id IS DISTINCT FROM fa.branch_id OR t.from_branch_id IS DISTINCT FROM fa.branch_id OR t.to_branch_id IS DISTINCT FROM ta.branch_id
   OR NOT fa.branch_id=ANY(a.branch_scope) OR NOT ta.branch_id=ANY(a.branch_scope)
   OR NOT COALESCE((fa.kind IN('branch_cash','main_cash') AND fa.account_type='cash') OR (fa.kind='bank' AND fa.account_type='bank'),false)
   OR NOT COALESCE((ta.kind IN('branch_cash','main_cash') AND ta.account_type='cash') OR (ta.kind='bank' AND ta.account_type='bank'),false)
   OR t.reference_type IS DISTINCT FROM 'treasury_transfer' OR t.reference_id IS DISTINCT FROM t.id
  THEN RETURN NULL; END IF;
  IF NOT EXISTS(SELECT 1 FROM private.fiscal_late_existing_event ev WHERE ev.observation_id=o.id AND ev.source_kind='treasury' AND ev.source_id=t.id::text AND ev.branch_id=fa.branch_id AND ev.source_role='out' AND ev.source_digest=e.source_digest)
   OR NOT EXISTS(SELECT 1 FROM private.fiscal_late_existing_event ev WHERE ev.observation_id=o.id AND ev.source_kind='treasury' AND ev.source_id=t.id::text AND ev.branch_id=ta.branch_id AND ev.source_role='in' AND ev.source_digest=e.source_digest) THEN RETURN NULL; END IF;
  IF fa.branch_id=ta.branch_id THEN
   jf:=private.fiscal_late_cash_linked_journal(o,fa.branch_id,'treasury_transfer',t.id,t.reference_number,t.created_at);jt:=jf;
   IF jf IS NULL OR jsonb_array_length(jf->'lines')<>2 OR private.fiscal_late_cash_gl_effect(jf,fa.account_id)<>-amount OR private.fiscal_late_cash_gl_effect(jf,ta.account_id)<>amount THEN RETURN NULL; END IF;
   journals:=jsonb_build_array(jf);
  ELSE
   jf:=private.fiscal_late_cash_linked_journal(o,fa.branch_id,'treasury_transfer_out',t.id,t.reference_number,t.created_at);
   jt:=private.fiscal_late_cash_linked_journal(o,ta.branch_id,'treasury_transfer_in',t.id,t.reference_number,t.created_at);
   SELECT account_id INTO cf FROM public.account_mappings WHERE branch_id=fa.branch_id AND semantic_key='treasury_clearing';
   SELECT account_id INTO ct FROM public.account_mappings WHERE branch_id=ta.branch_id AND semantic_key='treasury_clearing';
   IF jf IS NULL OR jt IS NULL OR cf IS NULL OR ct IS NULL OR cf=fa.account_id OR ct=ta.account_id OR jsonb_array_length(jf->'lines')<>2 OR jsonb_array_length(jt->'lines')<>2
    OR private.fiscal_late_cash_gl_effect(jf,fa.account_id)<>-amount OR private.fiscal_late_cash_gl_effect(jf,cf)<>amount
    OR private.fiscal_late_cash_gl_effect(jt,ta.account_id)<>amount OR private.fiscal_late_cash_gl_effect(jt,ct)<>-amount THEN RETURN NULL; END IF;
   journals:=jsonb_build_array(jf,jt);
  END IF;
  effects:=jsonb_build_array(jsonb_build_object('branch_id',fa.branch_id,'treasury_account_id',fa.id,'account_kind',fa.kind,'work_date',jf->>'work_date','direction','out','amount',-amount),
   jsonb_build_object('branch_id',ta.branch_id,'treasury_account_id',ta.id,'account_kind',ta.kind,'work_date',jt->>'work_date','direction','in','amount',amount));
 ELSE RETURN NULL; END IF;
 RETURN jsonb_build_object('transaction_id',t.id,'transaction_type',t.transaction_type,'journals',journals,'effects',effects,'recorded_movement_only',true,'settled_card_balance',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_treasury_fact(private.fiscal_late_existing_event_observation,private.fiscal_late_existing_event) FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION private.fiscal_late_drawer_method(p_method text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
 SELECT CASE lower(btrim(p_method)) WHEN 'cash' THEN 'cash' WHEN 'card' THEN 'card' WHEN 'transfer' THEN 'transfer'
  WHEN 'bank' THEN 'transfer' WHEN 'bank_transfer' THEN 'transfer' WHEN 'instapay' THEN 'transfer' WHEN 'wallet' THEN 'transfer' ELSE NULL END
$$;
REVOKE ALL ON FUNCTION private.fiscal_late_drawer_method(text) FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION private.fiscal_late_drawer_fact(o private.fiscal_late_existing_event_observation,p_ids uuid[])
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE op public.shift_operations%ROWTYPE;v public.shift_operations%ROWTYPE;sh public.shifts%ROWTYPE;e private.fiscal_late_existing_event%ROWTYPE;
 s public.sales%ROWTYPE;expense public.expenses%ROWTYPE;t public.treasury_accounts%ROWTYPE;win jsonb;j jsonb;methods jsonb;effects jsonb;original jsonb;
 expected_ids uuid[];actual_ids uuid[];work date;direction numeric;cash numeric;bank numeric;cash_gl uuid;bank_gl uuid;count_rows int;total numeric;kind text;digest text;
BEGIN
 IF p_ids IS NULL OR cardinality(p_ids) NOT BETWEEN 1 AND 1000 THEN RETURN NULL; END IF;
 SELECT * INTO op FROM public.shift_operations WHERE id=p_ids[1];
 IF NOT FOUND THEN RETURN NULL; END IF;
 SELECT * INTO sh FROM public.shifts WHERE id=op.shift_id;
 IF NOT FOUND OR sh.opened_at IS NULL OR op.created_at<sh.opened_at OR (sh.closed_at IS NOT NULL AND op.created_at>sh.closed_at) THEN RETURN NULL; END IF;
 win:=private.fiscal_late_cash_window(o,sh.branch_id,op.created_at); IF win IS NULL THEN RETURN NULL; END IF;
 work:=(win->>'date')::date;
 SELECT array_agg(x ORDER BY x) INTO actual_ids FROM unnest(p_ids)x;
 IF op.operation_type IN('sale','refund','expense') OR (op.operation_type='cash_in' AND op.reference_type='expense_reversal') THEN
  IF op.reference_id IS NULL THEN RETURN NULL; END IF;
  SELECT array_agg(id ORDER BY id) INTO expected_ids FROM public.shift_operations WHERE shift_id=op.shift_id AND operation_type=op.operation_type
   AND reference_type IS NOT DISTINCT FROM op.reference_type AND reference_id=op.reference_id AND created_at=op.created_at;
 ELSE expected_ids:=ARRAY[op.id]; END IF;
 IF expected_ids IS DISTINCT FROM actual_ids THEN RETURN NULL; END IF;
 FOR v IN SELECT * FROM public.shift_operations WHERE id=ANY(p_ids) ORDER BY id LOOP
  SELECT * INTO e FROM private.fiscal_late_existing_event WHERE observation_id=o.id AND branch_id=sh.branch_id AND source_kind='drawer' AND source_id=v.id::text AND source_role='operation';
  IF NOT FOUND OR e.recognition_status<>'recognized_new' OR e.effective_date IS DISTINCT FROM work OR e.window_digest IS DISTINCT FROM win->>'digest'
   OR md5(to_jsonb(v)::text) IS DISTINCT FROM e.source_digest OR v.created_at IS DISTINCT FROM op.created_at OR v.amount IS NULL OR v.amount<0
  THEN RETURN NULL; END IF;
 END LOOP;
 IF op.operation_type IN('opening','closing') THEN
  IF cardinality(p_ids)<>1 OR private.fiscal_late_drawer_method(op.payment_method) IS DISTINCT FROM 'cash'
   OR (op.operation_type='opening' AND op.amount IS DISTINCT FROM sh.opening_amount)
   OR (op.operation_type='closing' AND (sh.actual_amount IS NULL OR op.amount IS DISTINCT FROM sh.actual_amount))
  THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('branch_id',sh.branch_id,'work_date',work,'shift_id',sh.id,'operation_type',op.operation_type,'source_ids',p_ids,
   'classification','drawer_boundary_only','effects','[]'::jsonb,'journals','[]'::jsonb);
 END IF;
 IF EXISTS(SELECT 1 FROM public.shift_operations WHERE id=ANY(p_ids) AND (amount<=0 OR private.fiscal_late_drawer_method(payment_method) IS NULL)) THEN RETURN NULL; END IF;
 SELECT jsonb_object_agg(method,amount) INTO methods FROM(
  SELECT private.fiscal_late_drawer_method(payment_method) method,sum(amount) amount FROM public.shift_operations WHERE id=ANY(p_ids) GROUP BY 1)q;
 cash:=coalesce((methods->>'cash')::numeric,0);bank:=coalesce((methods->>'card')::numeric,0)+coalesce((methods->>'transfer')::numeric,0);
 total:=cash+bank;
 IF op.operation_type IN('sale','refund') THEN
  IF op.reference_type IS DISTINCT FROM op.operation_type THEN RETURN NULL; END IF;
  SELECT * INTO s FROM public.sales WHERE id=op.reference_id AND branch_id=sh.branch_id;
  IF NOT FOUND OR COALESCE(s.is_archived,false) OR s.invoice_number IS NULL OR s.created_at>op.created_at OR (op.operation_type='sale' AND s.created_at IS DISTINCT FROM op.created_at)
   OR EXISTS(SELECT 1 FROM public.audit_log a WHERE a.branch_id=sh.branch_id AND a.entity='sale' AND a.entity_id=s.id AND a.action='change_payment_method')
  THEN RETURN NULL; END IF;
  SELECT * INTO e FROM private.fiscal_late_existing_event WHERE observation_id=o.id AND branch_id=sh.branch_id AND source_kind='sale' AND source_id=s.id::text;
  SELECT md5(jsonb_build_array(to_jsonb(s),coalesce(jsonb_agg(to_jsonb(i) ORDER BY i.id),'[]'::jsonb))::text) INTO digest FROM public.sale_items i WHERE i.sale_id=s.id;
  -- Cross-period original sale and missing/changed documents are not
  -- reconstructed here. Refunds with missing prior drawer rows remain orphaned.
  IF e.source_id IS NULL OR e.recognition_status<>'recognized_lifecycle' OR digest IS DISTINCT FROM e.source_digest THEN RETURN NULL; END IF;
  IF EXISTS(SELECT 1 FROM public.sale_payments p WHERE p.sale_id=s.id) THEN
   IF EXISTS(SELECT 1 FROM public.sale_payments p WHERE p.sale_id=s.id AND (p.branch_id IS DISTINCT FROM sh.branch_id OR p.amount<=0
    OR private.fiscal_late_drawer_method(p.payment_method) IS NULL OR p.created_at IS DISTINCT FROM s.created_at OR NOT EXISTS(
      SELECT 1 FROM private.fiscal_late_existing_event ev WHERE ev.observation_id=o.id AND ev.branch_id=sh.branch_id AND ev.source_kind='sale_payment'
      AND ev.source_id=p.id::text AND ev.source_digest=md5(to_jsonb(p)::text) AND ev.recognition_status='recognized_lifecycle')))
   THEN RETURN NULL; END IF;
   SELECT jsonb_object_agg(method,amount) INTO original FROM(
    SELECT private.fiscal_late_drawer_method(payment_method) method,sum(amount) amount FROM public.sale_payments WHERE sale_id=s.id GROUP BY 1)q;
   IF op.operation_type='sale' AND original IS DISTINCT FROM methods THEN RETURN NULL; END IF;
   IF op.operation_type='refund' AND EXISTS(SELECT 1 FROM jsonb_each_text(methods)m WHERE original->>m.key IS NULL OR m.value::numeric>(original->>m.key)::numeric) THEN RETURN NULL; END IF;
  ELSE
   IF private.fiscal_late_drawer_method(s.payment_method) IS NULL OR (SELECT count(*) FROM jsonb_object_keys(methods))<>1
    OR methods->>private.fiscal_late_drawer_method(s.payment_method) IS NULL THEN RETURN NULL; END IF;
  END IF;
  direction:=CASE WHEN op.operation_type='sale' THEN 1 ELSE -1 END;
  j:=private.fiscal_late_cash_linked_journal(o,sh.branch_id,op.operation_type,s.id,s.invoice_number,op.created_at);
  SELECT account_id INTO cash_gl FROM public.account_mappings WHERE branch_id=sh.branch_id AND semantic_key='cash';
  SELECT account_id INTO bank_gl FROM public.account_mappings WHERE branch_id=sh.branch_id AND semantic_key='bank';
  IF j IS NULL OR cash_gl IS NULL OR bank_gl IS NULL OR cash_gl=bank_gl OR private.fiscal_late_cash_gl_effect(j,cash_gl)<>direction*cash
   OR private.fiscal_late_cash_gl_effect(j,bank_gl)<>direction*bank THEN RETURN NULL; END IF;
  kind:='linked_sale_or_refund';
 ELSIF op.operation_type='expense' OR (op.operation_type='cash_in' AND op.reference_type='expense_reversal') THEN
  IF op.reference_type IS DISTINCT FROM (CASE WHEN op.operation_type='expense' THEN 'expense' ELSE 'expense_reversal' END) THEN RETURN NULL; END IF;
  SELECT * INTO expense FROM public.expenses WHERE id=op.reference_id AND branch_id=sh.branch_id AND shift_id=sh.id;
  IF NOT FOUND OR expense.amount IS DISTINCT FROM total OR cardinality(p_ids)<>1 OR private.fiscal_late_drawer_method(expense.payment_method) IS DISTINCT FROM private.fiscal_late_drawer_method(op.payment_method)
  THEN RETURN NULL; END IF;
  SELECT * INTO e FROM private.fiscal_late_existing_event WHERE observation_id=o.id AND branch_id=sh.branch_id AND source_kind='expense' AND source_id=expense.id::text;
  IF NOT FOUND OR e.recognition_status<>'recognized_lifecycle' OR e.source_digest IS DISTINCT FROM md5(to_jsonb(expense)::text) THEN RETURN NULL; END IF;
  SELECT * INTO t FROM public.treasury_accounts WHERE id=expense.treasury_account_id AND branch_id=sh.branch_id AND organization_id=o.organization_id AND scope='branch';
  IF NOT FOUND OR NOT COALESCE((cash=total AND t.kind='branch_cash' AND t.account_type='cash') OR (bank=total AND t.kind='bank' AND t.account_type='bank'),false) THEN RETURN NULL; END IF;
  direction:=CASE WHEN op.operation_type='expense' THEN -1 ELSE 1 END;
  j:=private.fiscal_late_cash_linked_journal(o,sh.branch_id,op.reference_type,expense.id,NULL,op.created_at);
  IF j IS NULL OR expense.account_id IS NULL OR expense.account_id=t.account_id OR jsonb_array_length(j->'lines')<>2 OR private.fiscal_late_cash_gl_effect(j,t.account_id)<>direction*total OR private.fiscal_late_cash_gl_effect(j,expense.account_id)<>-direction*total THEN RETURN NULL; END IF;
  kind:='linked_expense_or_reversal';
 ELSIF op.operation_type IN('cash_in','cash_out') AND op.reference_id IS NULL AND op.reference_type IS NULL AND cash=total THEN
  direction:=CASE WHEN op.operation_type='cash_in' THEN 1 ELSE -1 END;
  kind:='recorded_drawer_only';j:=NULL;
 ELSE RETURN NULL; END IF;
 SELECT jsonb_agg(jsonb_build_object('method',m.key,'amount',direction*m.value::numeric) ORDER BY m.key) INTO effects FROM jsonb_each_text(methods)m;
 RETURN jsonb_build_object('branch_id',sh.branch_id,'work_date',work,'shift_id',sh.id,'operation_type',op.operation_type,'reference_id',op.reference_id,'source_ids',p_ids,
  'classification',kind,'effects',effects,'journals',CASE WHEN j IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(j) END,
  'recorded_drawer_only',kind='recorded_drawer_only','card_settlement_certified',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_drawer_fact(private.fiscal_late_existing_event_observation,uuid[]) FROM PUBLIC,anon,authenticated,service_role;
-- Exact direct legacy expense source (no drawer operation); the native
-- function posts amount+tax against the branch cash/bank GL mapping.
CREATE FUNCTION private.fiscal_late_direct_expense_fact(o private.fiscal_late_existing_event_observation,e private.fiscal_late_existing_event)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE x public.expenses%ROWTYPE;t public.treasury_accounts%ROWTYPE;j jsonb;mapping uuid;vat uuid;method text;amount numeric;
BEGIN
 IF e.observation_id IS DISTINCT FROM o.id OR e.source_kind<>'expense' OR e.recognition_status<>'recognized_lifecycle' THEN RETURN NULL; END IF;
 SELECT * INTO x FROM public.expenses WHERE id=e.source_id::uuid AND branch_id=e.branch_id;
 IF NOT FOUND OR x.shift_id IS NOT NULL OR x.treasury_account_id IS NOT NULL OR x.account_id IS NULL OR x.created_at IS DISTINCT FROM e.event_at
  OR x.expense_date IS DISTINCT FROM e.effective_date OR x.amount<=0 OR coalesce(x.tax_amount,0)<0 OR md5(to_jsonb(x)::text) IS DISTINCT FROM e.source_digest
 THEN RETURN NULL; END IF;
 method:=private.fiscal_late_drawer_method(x.payment_method);IF method IS NULL THEN RETURN NULL; END IF;
 amount:=round(x.amount+coalesce(x.tax_amount,0),2);
 SELECT account_id INTO mapping FROM public.account_mappings WHERE branch_id=x.branch_id AND semantic_key=CASE WHEN method='cash' THEN 'cash' ELSE 'bank' END;
 IF mapping IS NULL OR (SELECT count(*) FROM public.treasury_accounts WHERE branch_id=x.branch_id AND organization_id=o.organization_id AND account_id=mapping AND scope='branch')<>1 THEN RETURN NULL; END IF;
 SELECT * INTO t FROM public.treasury_accounts WHERE branch_id=x.branch_id AND organization_id=o.organization_id AND account_id=mapping AND scope='branch';
 j:=private.fiscal_late_cash_linked_journal(o,x.branch_id,'expense',x.id,NULL,x.created_at);
 IF j IS NULL OR x.account_id=mapping OR private.fiscal_late_cash_gl_effect(j,x.account_id)<>round(x.amount,2) OR private.fiscal_late_cash_gl_effect(j,mapping)<>-amount OR NOT COALESCE((method='cash' AND t.kind='branch_cash' AND t.account_type='cash') OR (method<>'cash' AND t.kind='bank' AND t.account_type='bank'),false) THEN RETURN NULL; END IF;
 IF coalesce(x.tax_amount,0)>0 THEN
  SELECT account_id INTO vat FROM public.account_mappings WHERE branch_id=x.branch_id AND semantic_key='vat_receivable';
  IF vat IS NULL OR vat=x.account_id OR vat=mapping OR jsonb_array_length(j->'lines')<>3 OR private.fiscal_late_cash_gl_effect(j,vat)<>x.tax_amount THEN RETURN NULL; END IF;
 ELSIF jsonb_array_length(j->'lines')<>2 THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('expense_id',x.id,'journals',jsonb_build_array(j),'effects',jsonb_build_array(jsonb_build_object('branch_id',x.branch_id,'treasury_account_id',t.id,'account_kind',t.kind,'work_date',j->>'work_date','direction','out','amount',-amount)),
  'recorded_movement_only',true,'drawer_effect',false,'card_settlement_certified',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_direct_expense_fact(private.fiscal_late_existing_event_observation,private.fiscal_late_existing_event) FROM PUBLIC,anon,authenticated,service_role;

-- One grouping, not one financial effect per child row. Every source group
-- remains visible, including missing actual rows and canonical orphan journals.
CREATE FUNCTION private.fiscal_late_cash_reconciliation_materialize(o private.fiscal_late_existing_event_observation)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
 WITH treasury_sources AS MATERIALIZED (
  SELECT e.source_id,md5(jsonb_agg(jsonb_build_array(e.branch_id,e.source_role,e.source_digest) ORDER BY e.branch_id,e.source_role)::text) digest
  FROM private.fiscal_late_existing_event e WHERE e.observation_id=o.id AND e.source_kind='treasury' GROUP BY e.source_id
 ), treasury AS MATERIALIZED (
  SELECT 'treasury' family,t.source_id source_key,t.digest source_digest,
   private.fiscal_late_treasury_fact(o,(SELECT e FROM private.fiscal_late_existing_event e WHERE e.observation_id=o.id AND e.source_kind='treasury' AND e.source_id=t.source_id AND e.source_role='record' LIMIT 1)) proof,
   'TREASURY_SCOPE_OR_LINKED_JOURNAL_UNVERIFIED' reason FROM treasury_sources t
 ), drawer_sources AS MATERIALIZED (
  SELECT e.source_id,e.source_digest,
   CASE WHEN op.id IS NULL THEN 'missing:'||e.source_id
    WHEN op.operation_type IN('sale','refund','expense') OR (op.operation_type='cash_in' AND op.reference_type='expense_reversal')
    THEN md5(jsonb_build_array(op.shift_id,op.operation_type,op.reference_type,op.reference_id,op.created_at)::text)
    ELSE e.source_id END source_key,
   CASE WHEN op.reference_type='sale' AND EXISTS(SELECT 1 FROM public.audit_log a WHERE a.branch_id=e.branch_id AND a.entity='sale' AND a.entity_id=op.reference_id AND a.action='change_payment_method') THEN true ELSE false END corrected
  FROM private.fiscal_late_existing_event e LEFT JOIN public.shift_operations op ON op.id=e.source_id::uuid
  WHERE e.observation_id=o.id AND e.source_kind='drawer'
 ), drawer_groups AS MATERIALIZED (
  SELECT source_key,array_agg(source_id::uuid ORDER BY source_id::uuid) ids,md5(jsonb_agg(jsonb_build_array(source_id,source_digest) ORDER BY source_id)::text) digest,bool_or(corrected) corrected
  FROM drawer_sources GROUP BY source_key
 ), drawer AS MATERIALIZED (
  SELECT 'drawer' family,g.source_key,g.digest source_digest,private.fiscal_late_drawer_fact(o,g.ids) proof,
   CASE WHEN corrected THEN 'PAYMENT_CORRECTION_HISTORY_REQUIRED' ELSE 'DRAWER_OR_LINKED_PAYMENT_SOURCE_UNVERIFIED' END reason FROM drawer_groups g
 ), expense AS MATERIALIZED (
  SELECT 'expense' family,e.source_id source_key,e.source_digest,private.fiscal_late_direct_expense_fact(o,e) proof,'DIRECT_EXPENSE_LINKED_SOURCE_UNVERIFIED' reason
  FROM private.fiscal_late_existing_event e LEFT JOIN public.expenses x ON x.id=e.source_id::uuid
  WHERE e.observation_id=o.id AND e.source_kind='expense' AND (x.id IS NULL OR x.shift_id IS NULL)
 ), raw_proofs AS MATERIALIZED (
  SELECT * FROM treasury UNION ALL SELECT * FROM drawer UNION ALL SELECT * FROM expense
 ), duplicate_journals AS MATERIALIZED (
  SELECT j->>'journal_id' id FROM raw_proofs p CROSS JOIN LATERAL jsonb_array_elements(p.proof->'journals')j WHERE p.proof IS NOT NULL
  GROUP BY j->>'journal_id' HAVING count(*)>1
 ), deduplicated AS MATERIALIZED (
  SELECT p.family,p.source_key,p.source_digest,CASE WHEN d.duplicated THEN NULL ELSE p.proof END proof,
   CASE WHEN d.duplicated THEN 'DUPLICATE_JOURNAL_LINK' ELSE p.reason END reason
  FROM raw_proofs p CROSS JOIN LATERAL(SELECT EXISTS(SELECT 1 FROM jsonb_array_elements(p.proof->'journals')j JOIN duplicate_journals x ON x.id=j->>'journal_id') duplicated)d
 ), refund_totals AS MATERIALIZED (
  SELECT p.proof->>'reference_id' sale_id,x->>'method' method,sum(-(x->>'amount')::numeric) refunded
  FROM deduplicated p CROSS JOIN LATERAL jsonb_array_elements(p.proof->'effects')x
  WHERE p.family='drawer' AND p.proof->>'operation_type'='refund' GROUP BY p.proof->>'reference_id',x->>'method'
 ), refund_capacity AS MATERIALIZED (
  SELECT t.*,
   CASE WHEN EXISTS(SELECT 1 FROM public.sale_payments sp WHERE sp.sale_id=t.sale_id::uuid)
    THEN (SELECT sum(sp.amount) FROM public.sale_payments sp WHERE sp.sale_id=t.sale_id::uuid AND private.fiscal_late_drawer_method(sp.payment_method)=t.method)
    ELSE (SELECT sum((x->>'amount')::numeric) FROM deduplicated p CROSS JOIN LATERAL jsonb_array_elements(p.proof->'effects')x
      WHERE p.family='drawer' AND p.proof->>'operation_type'='sale' AND p.proof->>'reference_id'=t.sale_id AND x->>'method'=t.method)
   END original_amount FROM refund_totals t
 ), invalid_refunds AS MATERIALIZED (
  SELECT sale_id,method FROM refund_capacity WHERE original_amount IS NULL OR refunded>original_amount
 ), proofs AS MATERIALIZED (
  SELECT p.family,p.source_key,p.source_digest,CASE WHEN d.invalid THEN NULL ELSE p.proof END proof,
   CASE WHEN d.invalid THEN 'REFUND_HISTORY_OR_ORIGINAL_TENDER_INCOMPLETE' ELSE p.reason END reason
  FROM deduplicated p CROSS JOIN LATERAL(SELECT EXISTS(SELECT 1 FROM jsonb_array_elements(p.proof->'effects')x JOIN invalid_refunds t ON t.sale_id=p.proof->>'reference_id' AND t.method=x->>'method'
   WHERE p.family='drawer' AND p.proof->>'operation_type'='refund') invalid)d
 ), matched_journals AS MATERIALIZED (
  SELECT DISTINCT j->>'journal_id' id FROM proofs p CROSS JOIN LATERAL jsonb_array_elements(p.proof->'journals')j WHERE p.proof IS NOT NULL
 ), orphan AS MATERIALIZED (
  SELECT 'orphan_journal' family,e.source_id source_key,e.source_digest,NULL::jsonb proof,
   CASE WHEN j.reference_type='refund' THEN 'MISSING_OR_AMBIGUOUS_ORIGINAL_REFUND_DRAWER'
    ELSE 'UNMATCHED_NATIVE_CASH_JOURNAL' END reason
  FROM private.fiscal_late_existing_event e JOIN public.journal_entries j ON j.id=e.source_id::uuid AND j.branch_id=e.branch_id
  WHERE e.observation_id=o.id AND e.source_kind='journal' AND NOT EXISTS(SELECT 1 FROM matched_journals m WHERE m.id=e.source_id)
   AND (j.reference_type IN('treasury_deposit','treasury_withdrawal','treasury_transfer','treasury_transfer_out','treasury_transfer_in','expense','expense_reversal')
    OR (j.reference_type IN('sale','refund') AND (EXISTS(SELECT 1 FROM public.journal_entry_lines l JOIN public.account_mappings m ON m.account_id=l.account_id AND m.branch_id=j.branch_id
      WHERE l.journal_entry_id=j.id AND m.semantic_key IN('cash','bank') AND l.debit<>l.credit)
     OR NOT EXISTS(SELECT 1 FROM public.account_mappings m WHERE m.branch_id=j.branch_id AND m.semantic_key='cash')
     OR NOT EXISTS(SELECT 1 FROM public.account_mappings m WHERE m.branch_id=j.branch_id AND m.semantic_key='bank'))))
 ), all_proofs AS MATERIALIZED (SELECT * FROM proofs UNION ALL SELECT * FROM orphan),
 pins AS MATERIALIZED (
  SELECT jsonb_build_object('family',family,'source_key',source_key,'source_digest',source_digest,'status',CASE WHEN proof IS NULL THEN 'unresolved' ELSE 'verified' END,
   'reason',CASE WHEN proof IS NULL THEN reason END,'payload',coalesce(proof,'{}'::jsonb)) p FROM all_proofs
 ), aggregated AS (
  SELECT coalesce(jsonb_agg(p||jsonb_build_object('pin_digest',md5(p::text)) ORDER BY p->>'family',p->>'source_key'),'[]'::jsonb) rows,
   count(*)::int n,count(*) FILTER(WHERE p->>'status'='verified')::int v,count(*) FILTER(WHERE p->>'status'='unresolved')::int u FROM pins
 )
 SELECT jsonb_build_object('rows',rows,'source_count',n,'verified_count',v,'unresolved_count',u,
 'reconciliation_digest',md5(jsonb_build_object('observation',o.id,'manifest_digest',o.manifest_digest,'rows',rows)::text)) FROM aggregated
$$;
REVOKE ALL ON FUNCTION private.fiscal_late_cash_reconciliation_materialize(private.fiscal_late_existing_event_observation) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.fiscal_prepare_late_cash_reconciliation(p_branch uuid,p_observation uuid,p_request uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE o private.fiscal_late_existing_event_observation%ROWTYPE;a private.fiscal_late_observed_archive%ROWTYPE;r private.fiscal_late_cash_reconciliation%ROWTYPE;m jsonb;summary jsonb;
BEGIN
 SELECT * INTO o FROM private.fiscal_late_existing_event_observation WHERE id=p_observation AND owner_id=auth.uid();
 IF NOT FOUND OR p_request IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_CASH_ACCESS_REQUIRED'); END IF;
 a:=private.fiscal_late_archive_for_owner(p_branch,o.archive_id,o.archive_digest);
 IF a.id IS NULL OR NOT private.fiscal_late_coordinate_permissions() THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_CASH_ACCESS_REQUIRED'); END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(o.id::text||':'||p_request::text,0));
 m:=private.fiscal_late_cash_reconciliation_materialize(o);
 SELECT * INTO r FROM private.fiscal_late_cash_reconciliation WHERE observation_id=o.id AND request_id=p_request;
 IF FOUND THEN
  IF r.owner_id IS DISTINCT FROM auth.uid() OR r.observation_digest IS DISTINCT FROM o.manifest_digest OR r.reconciliation_digest IS DISTINCT FROM m->>'reconciliation_digest'
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_CASH_SOURCE_CHANGED'); END IF;
 ELSE
  INSERT INTO private.fiscal_late_cash_reconciliation(observation_id,owner_id,organization_id,request_id,observation_digest,reconciliation_digest,source_count,verified_count,unresolved_count)
  VALUES(o.id,auth.uid(),o.organization_id,p_request,o.manifest_digest,m->>'reconciliation_digest',(m->>'source_count')::int,(m->>'verified_count')::int,(m->>'unresolved_count')::int) RETURNING * INTO r;
  INSERT INTO private.fiscal_late_cash_reconciliation_pin(reconciliation_id,family,source_key,status,reason,source_digest,payload,pin_digest)
  SELECT r.id,x->>'family',x->>'source_key',x->>'status',x->>'reason',x->>'source_digest',x->'payload',x->>'pin_digest'
  FROM jsonb_array_elements(m->'rows')x;
 END IF;
 SELECT coalesce(jsonb_object_agg(family,stats),'{}'::jsonb) INTO summary FROM(
  SELECT p.family,jsonb_build_object('total',count(*),'verified',count(*) FILTER(WHERE status='verified'),'unresolved',count(*) FILTER(WHERE status='unresolved')) stats
  FROM private.fiscal_late_cash_reconciliation_pin p WHERE reconciliation_id=r.id GROUP BY p.family)g;
 RETURN jsonb_build_object('success',true,'reconciliation_reference',r.id,'observation_reference',o.id,'reconciliation_digest',r.reconciliation_digest,
  'source_count',r.source_count,'verified_count',r.verified_count,'unresolved_count',r.unresolved_count,'source_summary',summary,
  'recorded_movements_only',true,'full_balance',false,'card_settlement_certified',false,'source_financial_complete',false,'receipt_created',false,'ready',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_prepare_late_cash_reconciliation(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.fiscal_late_cash_reconciliation_report(p_branch uuid,p_reconciliation uuid,p_from date,p_to date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_late_cash_reconciliation%ROWTYPE;o private.fiscal_late_existing_event_observation%ROWTYPE;a private.fiscal_late_observed_archive%ROWTYPE;
 treasury jsonb;drawer jsonb;
BEGIN
 SELECT * INTO r FROM private.fiscal_late_cash_reconciliation WHERE id=p_reconciliation AND owner_id=auth.uid();
 IF NOT FOUND OR NOT public.can_review_fiscal_period(p_branch) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_CASH_ACCESS_REQUIRED'); END IF;
 SELECT * INTO o FROM private.fiscal_late_existing_event_observation WHERE id=r.observation_id AND owner_id=auth.uid() AND manifest_digest=r.observation_digest;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_CASH_SOURCE_CHANGED'); END IF;
 a:=private.fiscal_late_archive_for_owner(p_branch,o.archive_id,o.archive_digest);
 IF a.id IS NULL OR p_from IS NULL OR p_to IS NULL OR p_from<=a.through_date OR p_to<p_from THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_CASH_RANGE_UNSUPPORTED'); END IF;
 SELECT coalesce(jsonb_agg(jsonb_build_object('treasury_account_id',account,'account_kind',kind,'recorded_linked_treasury_movement',amount) ORDER BY account),'[]'::jsonb) INTO treasury
 FROM(SELECT x->>'treasury_account_id' account,x->>'account_kind' kind,sum((x->>'amount')::numeric) amount
  FROM private.fiscal_late_cash_reconciliation_pin p CROSS JOIN LATERAL jsonb_array_elements(p.payload->'effects')x
  WHERE p.reconciliation_id=r.id AND p.status='verified' AND p.family IN('treasury','expense') AND x->>'branch_id'=p_branch::text
   AND (x->>'work_date')::date BETWEEN p_from AND p_to GROUP BY x->>'treasury_account_id',x->>'account_kind')g;
 SELECT coalesce(jsonb_agg(jsonb_build_object('method',method,'operation_type',kind,'recorded_drawer_movement',amount) ORDER BY method,kind),'[]'::jsonb) INTO drawer
 FROM(SELECT x->>'method' method,p.payload->>'operation_type' kind,sum((x->>'amount')::numeric) amount
  FROM private.fiscal_late_cash_reconciliation_pin p CROSS JOIN LATERAL jsonb_array_elements(p.payload->'effects')x
  WHERE p.reconciliation_id=r.id AND p.status='verified' AND p.family='drawer' AND p.payload->>'branch_id'=p_branch::text
   AND (p.payload->>'work_date')::date BETWEEN p_from AND p_to GROUP BY x->>'method',p.payload->>'operation_type')g;
 -- These sets overlap their journal evidence, so no combined sum is returned.
 RETURN jsonb_build_object('success',true,'linked_treasury_movements',treasury,'drawer_movements_by_method',drawer,'unresolved_source_groups_all_branches',r.unresolved_count,
  'do_not_sum_with_journal',true,'recorded_movements_only',true,'full_balance',false,'opening_assessed',false,'card_settlement_certified',false,'receipt_created',false,'complete',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_cash_reconciliation_report(uuid,uuid,date,date) FROM PUBLIC,anon,authenticated,service_role;
ALTER TABLE private.fiscal_prospective_receipt ADD COLUMN late_cash_reconciliation_id uuid REFERENCES private.fiscal_late_cash_reconciliation(id);
CREATE OR REPLACE FUNCTION private.fiscal_late_owner_plan_final_gate(p_branch uuid,p_plan uuid,p_digest text)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE p private.fiscal_owner_reporting_opening_plan%ROWTYPE;d private.fiscal_owner_atomic_dry_run%ROWTYPE;h private.fiscal_owner_holdings_evidence_scope%ROWTYPE;rechecked jsonb;revisions jsonb;adoption_observation uuid;core_projection uuid;cash_reconciliation uuid;
BEGIN
 SELECT * INTO p FROM private.fiscal_owner_reporting_opening_plan WHERE id=p_plan AND owner_id=auth.uid() AND line_manifest_digest=p_digest;
 IF NOT FOUND OR NOT private.fiscal_stage_owner(p.organization_id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_OWNER_PLAN_UNKNOWN'); END IF;
 SELECT * INTO d FROM private.fiscal_owner_atomic_dry_run WHERE id=p.dry_run_id AND owner_id=auth.uid() AND organization_id=p.organization_id AND manifest_digest=p.dry_run_digest;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_OWNER_PLAN_UNKNOWN'); END IF;
 h:=private.fiscal_owner_holdings_scope_for_owner(p_branch,d.scope_id,d.scope_digest);
 IF h.id IS NULL OR h.source_class<>'late_coordinate_review' OR h.branch_scope IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_OWNER_PLAN_UNKNOWN'); END IF;
 rechecked:=public.prepare_fiscal_owner_reporting_openings(p_branch,d.id,d.manifest_digest,p.request_id);
 IF rechecked->>'success' IS DISTINCT FROM 'true' OR rechecked->>'replay' IS DISTINCT FROM 'true' OR rechecked->>'plan_reference' IS DISTINCT FROM p.id::text
  OR rechecked->>'line_manifest_digest' IS DISTINCT FROM p.line_manifest_digest
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_OWNER_PLAN_STALE'); END IF;
 revisions:=private.fiscal_scope_revisions(p.organization_id,h.branch_scope);
 SELECT o.id INTO adoption_observation FROM private.fiscal_late_coordinate_review r JOIN private.fiscal_late_existing_event_observation o ON o.archive_id=r.archive_id
 WHERE r.id=p.source_review_id AND r.owner_id=auth.uid() AND o.owner_id=auth.uid() AND o.organization_id=p.organization_id
 AND o.source_financial_complete AND o.unresolved_count=0 ORDER BY o.observed_at DESC,o.id DESC LIMIT 1;
 -- Distinct true prerequisites: a late observation is not historical
 -- certification, but preserved archive sources and proven future date fences
 -- are still required. No synthetic document count confers readiness.
 SELECT c.id INTO core_projection FROM private.fiscal_late_existing_core_projection c WHERE c.observation_id=adoption_observation AND c.owner_id=auth.uid() AND c.organization_id=p.organization_id
  AND c.unresolved_count=0 AND c.quantity_only_count=0 AND c.verified_journal_count+c.verified_inventory_count=c.source_count
 ORDER BY c.created_at DESC,c.id DESC LIMIT 1;
 SELECT c.id INTO cash_reconciliation FROM private.fiscal_late_cash_reconciliation c WHERE c.observation_id=adoption_observation AND c.owner_id=auth.uid() AND c.organization_id=p.organization_id
  AND c.unresolved_count=0 AND c.verified_count=c.source_count ORDER BY c.created_at DESC,c.id DESC LIMIT 1;
 IF cash_reconciliation IS NULL OR core_projection IS NULL OR adoption_observation IS NULL OR private.fiscal_late_existing_event_admission_ready(p.organization_id,p.source_review_id) IS NOT TRUE OR revisions IS NULL OR revisions IS DISTINCT FROM p.revisions
 OR d.summary->>'registry_revision_scope_complete' IS DISTINCT FROM 'true'
 OR d.summary->>'whole_holdings_assessed' IS DISTINCT FROM 'true'
 OR d.summary->>'archive_complete' IS DISTINCT FROM 'true'
 OR d.summary->>'writer_fence_complete' IS DISTINCT FROM 'true'
 OR p.unresolved_count<>0
 OR private.fiscal_stage_ready(p.organization_id) IS NOT TRUE
 OR private.fiscal_prospective_ready(p.organization_id) IS NOT TRUE
 OR private.fiscal_late_receipt_ready(p.organization_id) IS NOT TRUE
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_COMPREHENSIVE_EVIDENCE_REQUIRED','ready',false,'receipt_created',false,'opening_applied',false,'known_obligations_preserved',true); END IF;
 RETURN jsonb_build_object('success',true,'ready',true,'plan_reference',p.id,'scope_reference',h.id,'revisions',revisions,'event_observation_reference',adoption_observation,'core_projection_reference',core_projection,'cash_reconciliation_reference',cash_reconciliation);
END; $$;
CREATE OR REPLACE FUNCTION private.fiscal_confirm_late_owner_reporting_plan(p_branch uuid,p_plan uuid,p_digest text,p_request uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE gate jsonb;p private.fiscal_owner_reporting_opening_plan%ROWTYPE;h private.fiscal_owner_holdings_evidence_scope%ROWTYPE;
 d private.fiscal_owner_atomic_dry_run%ROWTYPE;late private.fiscal_late_coordinate_review%ROWTYPE;
 a private.fiscal_late_observed_archive%ROWTYPE;proposal private.fiscal_late_coordinate_proposal%ROWTYPE;
 prior private.fiscal_prospective_receipt%ROWTYPE;existing private.fiscal_prospective_receipt%ROWTYPE;c private.fiscal_late_observed_close%ROWTYPE;
 b uuid;boundaries jsonb:='{}';receipt_id uuid;changed integer;
BEGIN
 IF p_request IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_REQUEST_REQUIRED'); END IF;
 -- Exact committed replay is allowed after later source activity only with
 -- current real owner and historical receipt scope still authorized.
 SELECT * INTO p FROM private.fiscal_owner_reporting_opening_plan WHERE id=p_plan AND owner_id=auth.uid() AND line_manifest_digest=p_digest;
 IF NOT FOUND OR NOT private.fiscal_stage_owner(p.organization_id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_OWNER_PLAN_UNKNOWN'); END IF;
 SELECT * INTO existing FROM private.fiscal_prospective_receipt WHERE organization_id=p.organization_id AND request_id=p_request;
 IF FOUND THEN
  IF existing.owner_reporting_opening_plan_id IS DISTINCT FROM p.id OR existing.owner_id IS DISTINCT FROM auth.uid()
   OR NOT public.can_review_fiscal_period(p_branch) OR NOT private.fiscal_receipt_history_scope_valid(p_branch,existing.id)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_REQUEST_CONFLICT'); END IF;
  RETURN jsonb_build_object('success',true,'receipt_id',existing.id,'replay',true,'historically_certified',false);
 END IF;
 gate:=private.fiscal_late_owner_plan_final_gate(p_branch,p_plan,p_digest);
 IF gate->>'success' IS DISTINCT FROM 'true' OR gate->>'ready' IS DISTINCT FROM 'true' THEN RETURN gate; END IF;
 SELECT * INTO STRICT p FROM private.fiscal_owner_reporting_opening_plan WHERE id=p_plan AND owner_id=auth.uid() AND line_manifest_digest=p_digest;
 SELECT * INTO STRICT d FROM private.fiscal_owner_atomic_dry_run WHERE id=p.dry_run_id AND owner_id=auth.uid() AND organization_id=p.organization_id;
 h:=private.fiscal_owner_holdings_scope_for_owner(p_branch,d.scope_id,d.scope_digest);
 IF h.id IS NULL OR NOT private.fiscal_stage_owner(p.organization_id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_OWNER_PLAN_UNKNOWN'); END IF;
 SELECT * INTO STRICT late FROM private.fiscal_late_coordinate_review WHERE id=p.source_review_id AND owner_id=auth.uid() AND manifest_digest=h.source_digest;
 SELECT * INTO STRICT a FROM private.fiscal_late_observed_archive WHERE id=late.archive_id AND organization_id=p.organization_id AND owner_id=auth.uid() AND source_digest=late.archive_digest AND branch_scope=h.branch_scope;
 SELECT * INTO STRICT proposal FROM private.fiscal_late_coordinate_proposal WHERE id=p.proposal_id AND review_id=late.id AND owner_id=auth.uid() AND proposal_digest=p.proposal_digest;
 SELECT * INTO prior FROM private.fiscal_period_current_receipt(p.organization_id);
 IF prior.id IS NOT NULL AND (private.fiscal_multi_period_model_ready(p.organization_id) IS NOT TRUE OR prior.period_start IS NULL OR prior.through_date+1<>p.period_start)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_PREDECESSOR_REQUIRED'); END IF;
 -- Late receipt is deliberately not a reconstructed pre-cutoff capture.
 -- Preserve exact terminal archived statuses and original immutable identities.
 FOREACH b IN ARRAY h.branch_scope LOOP
  SELECT * INTO c FROM private.fiscal_late_observed_close WHERE archive_id=a.id AND branch_id=b AND business_date=a.through_date;
  IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_TERMINAL_SOURCE_UNKNOWN'); END IF;
  boundaries:=boundaries||jsonb_build_object(b::text,jsonb_build_object('confirmed_new_start',a.through_date+1,'late_archive_id',a.id,'late_archive_digest',a.source_digest,
   'terminal_status',c.source_status,'terminal_source_id',c.source_id,'terminal_source_digest',c.source_digest));
 END LOOP;
 -- Same locked transaction as final gate. No cash, debt, inventory or GL
 -- movements are written here; new reporting openings are the separate plan.
 INSERT INTO private.fiscal_prospective_receipt(organization_id,capture_id,request_id,owner_id,through_date,final_revisions,final_boundaries,choices,reporting_openings,
  receipt_class,period_start,receipt_scope,previous_receipt_id,late_archive_id,late_coordinate_review_id,late_coordinate_proposal_id,late_archive_digest,late_manifest_digest,owner_reporting_opening_plan_id,late_existing_event_observation_id,late_existing_core_projection_id,late_cash_reconciliation_id)
 VALUES(p.organization_id,NULL,p_request,auth.uid(),p.through_date,p.revisions,boundaries,proposal.choices,'{}'::jsonb,
  'late_observed_incomplete',p.period_start,h.branch_scope,prior.id,a.id,late.id,proposal.id,a.source_digest,late.manifest_digest,p.id,(gate->>'event_observation_reference')::uuid,(gate->>'core_projection_reference')::uuid,(gate->>'cash_reconciliation_reference')::uuid) RETURNING id INTO receipt_id;
 UPDATE private.fiscal_period_registry r SET evidence_revision=evidence_revision+1 WHERE r.organization_id=p.organization_id AND r.branch_id=ANY(h.branch_scope)
 AND r.evidence_revision=(p.revisions->>r.branch_id::text)::bigint;
 GET DIAGNOSTICS changed=ROW_COUNT;
 IF changed<>cardinality(h.branch_scope) THEN RAISE EXCEPTION 'FISCAL_FINAL_REVISION_CHANGED'; END IF;
 RETURN jsonb_build_object('success',true,'receipt_id',receipt_id,'replay',false,'historically_certified',false,'operational_balance_changed',false);
EXCEPTION WHEN OTHERS THEN RAISE LOG 'late owner reporting confirmation SQLSTATE %',SQLSTATE;RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_OWNER_CONFIRM_FAILED');
END; $$;



CREATE FUNCTION private.fiscal_late_cash_receipt_binding_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF NEW.owner_reporting_opening_plan_id IS NULL AND NEW.late_cash_reconciliation_id IS NULL THEN RETURN NEW; END IF;
 IF NEW.owner_reporting_opening_plan_id IS NULL OR NEW.late_cash_reconciliation_id IS NULL OR NOT EXISTS(
 SELECT 1 FROM private.fiscal_late_cash_reconciliation p WHERE p.id=NEW.late_cash_reconciliation_id AND p.organization_id=NEW.organization_id
 AND p.owner_id=NEW.owner_id AND p.observation_id=NEW.late_existing_event_observation_id AND p.unresolved_count=0 AND p.verified_count=p.source_count)
 THEN RAISE EXCEPTION 'FISCAL_LATE_CASH_RECEIPT_BINDING_REQUIRED'; END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_cash_receipt_binding_guard() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_late_cash_receipt_binding_guard BEFORE INSERT ON private.fiscal_prospective_receipt FOR EACH ROW EXECUTE FUNCTION private.fiscal_late_cash_receipt_binding_guard();
CREATE FUNCTION private.fiscal_late_cash_reconciliation_receipt_report(p_branch uuid,p_receipt uuid,p_from date,p_to date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE;
BEGIN
 SELECT * INTO r FROM private.fiscal_prospective_receipt WHERE id=p_receipt AND late_cash_reconciliation_id IS NOT NULL;
 IF NOT FOUND OR NOT private.fiscal_receipt_history_scope_valid(p_branch,r.id) OR NOT private.fiscal_stage_owner(r.organization_id)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_CASH_RECEIPT_REQUIRED'); END IF;
 RETURN private.fiscal_late_cash_reconciliation_report(p_branch,r.late_cash_reconciliation_id,p_from,p_to);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_cash_reconciliation_receipt_report(uuid,uuid,date,date) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
