-- Inactive bound read projection for ordinary owner funds. No financial/runtime writes or grants.
BEGIN;
CREATE TABLE private.fiscal_prospective_owner_funds_evidence(
 receipt_id uuid NOT NULL REFERENCES private.fiscal_prospective_receipt(id),
 branch_id uuid NOT NULL REFERENCES public.branches(id),
 transaction_id uuid NOT NULL REFERENCES public.treasury_transactions(id),
 effective_date date NOT NULL,
 transaction_digest text NOT NULL,
 account_id uuid NOT NULL REFERENCES public.treasury_accounts(id),
 account_digest text NOT NULL,
 treasury_gl_id uuid NOT NULL REFERENCES public.chart_of_accounts(id),
 treasury_gl_digest text NOT NULL,
 capital_gl_id uuid NOT NULL REFERENCES public.chart_of_accounts(id),
 capital_gl_digest text NOT NULL,
 journal_id uuid NOT NULL REFERENCES public.journal_entries(id),
 journal_digest text NOT NULL,
 lines_digest text NOT NULL,
 CHECK(treasury_gl_id<>capital_gl_id),
 PRIMARY KEY(receipt_id,branch_id,transaction_id)
);
ALTER TABLE private.fiscal_prospective_owner_funds_evidence ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_prospective_owner_funds_evidence FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_prospective_owner_funds_immutable BEFORE UPDATE OR DELETE ON private.fiscal_prospective_owner_funds_evidence
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

CREATE FUNCTION private.fiscal_prospective_owner_funds_effect(p_receipt uuid,p_org uuid,p_branch uuid,p_tx uuid,p_windows jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE e private.fiscal_prospective_owner_funds_evidence%ROWTYPE; tx public.treasury_transactions%ROWTYPE;
 a public.treasury_accounts%ROWTYPE; ag public.chart_of_accounts%ROWTYPE; cg public.chart_of_accounts%ROWTYPE;
 j public.journal_entries%ROWTYPE; c public.daily_closes%ROWTYPE; deposit boolean; day date;
 line_count int; debit_count int; credit_count int; line_digest text; signed_amount numeric;
 endpoint uuid; ref text; expected_debit uuid; expected_credit uuid; snap jsonb;
BEGIN
 SELECT * INTO e FROM private.fiscal_prospective_owner_funds_evidence
 WHERE receipt_id=p_receipt AND branch_id=p_branch AND transaction_id=p_tx;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_FUNDS_EVIDENCE_ABSENT','transaction_id',p_tx); END IF;
 SELECT * INTO tx FROM public.treasury_transactions WHERE id=p_tx;
 IF NOT FOUND OR tx.branch_id IS DISTINCT FROM p_branch OR (tx.organization_id IS NOT NULL AND tx.organization_id<>p_org)
    OR tx.transaction_type NOT IN ('deposit','withdrawal') OR tx.amount IS NULL OR tx.amount<=0
    OR tx.amount<>round(tx.amount,2) OR e.transaction_digest IS DISTINCT FROM md5(to_jsonb(tx)::text)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_FUNDS_SOURCE_UNVERIFIED','transaction_id',p_tx); END IF;
 deposit:=tx.transaction_type='deposit';
 endpoint:=CASE WHEN deposit THEN tx.to_account_id ELSE tx.from_account_id END;
 ref:=CASE WHEN deposit THEN 'treasury_deposit' ELSE 'treasury_withdrawal' END;
 -- Original canonical RPC may omit endpoint-branch/org/reference metadata. Accept
 -- only absent or exact, never substitute another account or source.
 IF endpoint IS DISTINCT FROM e.account_id
    OR (deposit AND (tx.from_account_id IS NOT NULL OR tx.from_branch_id IS NOT NULL OR (tx.to_branch_id IS NOT NULL AND tx.to_branch_id<>p_branch)))
    OR (NOT deposit AND (tx.to_account_id IS NOT NULL OR tx.to_branch_id IS NOT NULL OR (tx.from_branch_id IS NOT NULL AND tx.from_branch_id<>p_branch)))
    OR (tx.reference_type IS NOT NULL AND tx.reference_type<>ref)
    OR (tx.reference_id IS NOT NULL AND tx.reference_id<>tx.id)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_FUNDS_SCOPE_UNSUPPORTED','transaction_id',p_tx); END IF;
 SELECT * INTO a FROM public.treasury_accounts WHERE id=endpoint AND branch_id=p_branch AND organization_id=p_org AND scope='branch'
 AND is_active AND account_id=e.treasury_gl_id
 AND ((account_type='cash' AND kind='branch_cash') OR (account_type='bank' AND kind='bank'));
 IF NOT FOUND OR md5(to_jsonb(a)::text) IS DISTINCT FROM e.account_digest
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_FUNDS_ACCOUNT_UNVERIFIED','transaction_id',p_tx); END IF;
 SELECT * INTO ag FROM public.chart_of_accounts WHERE id=e.treasury_gl_id AND branch_id=p_branch AND account_type='asset' AND is_active;
 IF NOT FOUND OR md5(to_jsonb(ag)::text) IS DISTINCT FROM e.treasury_gl_digest
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_FUNDS_ACCOUNT_UNVERIFIED','transaction_id',p_tx); END IF;
 SELECT * INTO cg FROM public.chart_of_accounts WHERE id=e.capital_gl_id AND branch_id=p_branch AND account_type='equity' AND code='3000' AND is_active
 AND EXISTS(SELECT 1 FROM public.account_mappings m WHERE m.branch_id=p_branch AND m.semantic_key='capital' AND m.account_id=e.capital_gl_id);
 IF NOT FOUND OR md5(to_jsonb(cg)::text) IS DISTINCT FROM e.capital_gl_digest
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_FUNDS_CAPITAL_UNVERIFIED','transaction_id',p_tx); END IF;
 day:=e.effective_date;
 IF NOT p_windows ? day::text OR (SELECT count(*) FROM jsonb_each(p_windows) w WHERE
 tx.created_at>=(w.value->>'window_start')::timestamptz AND tx.created_at<=(w.value->>'window_end')::timestamptz)<>1
 OR tx.created_at<(p_windows->day::text->>'window_start')::timestamptz OR tx.created_at>(p_windows->day::text->>'window_end')::timestamptz
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_FUNDS_WINDOW_CONFLICT','transaction_id',p_tx); END IF;
 SELECT * INTO j FROM public.journal_entries WHERE id=e.journal_id AND branch_id=p_branch AND reference_id=p_tx AND reference_type=ref AND entry_date=day;
 IF NOT FOUND OR md5(to_jsonb(j)::text) IS DISTINCT FROM e.journal_digest OR
 (SELECT count(*) FROM public.journal_entries WHERE reference_id=p_tx AND reference_type IN ('treasury_deposit','treasury_withdrawal'))<>1
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_FUNDS_JOURNAL_UNVERIFIED','transaction_id',p_tx); END IF;
 expected_debit:=CASE WHEN deposit THEN ag.id ELSE cg.id END;
 expected_credit:=CASE WHEN deposit THEN cg.id ELSE ag.id END;
 SELECT count(*)::int,count(*) FILTER(WHERE account_id=expected_debit AND debit=tx.amount AND credit=0)::int,
  count(*) FILTER(WHERE account_id=expected_credit AND credit=tx.amount AND debit=0)::int,
  md5(jsonb_agg(to_jsonb(l) ORDER BY l.id)::text) INTO line_count,debit_count,credit_count,line_digest
 FROM public.journal_entry_lines l WHERE journal_entry_id=j.id;
 IF line_count<>2 OR debit_count<>1 OR credit_count<>1 OR line_digest IS DISTINCT FROM e.lines_digest
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_FUNDS_LINES_UNVERIFIED','transaction_id',p_tx); END IF;
 SELECT * INTO c FROM public.daily_closes WHERE branch_id=p_branch AND business_date=day AND status='closed';
 snap:=c.report_snapshot;
 -- Source contract: saved net cash comprises ONLY sales minus cash expenses and cash purchases.
 -- Refuse when the saved components are absent or don't reconcile: do not double count.
 IF NOT FOUND OR jsonb_typeof(snap->'cash_sales') IS DISTINCT FROM 'number'
 OR jsonb_typeof(snap->'cash_expenses') IS DISTINCT FROM 'number' OR jsonb_typeof(snap->'cash_purchases') IS DISTINCT FROM 'number'
 OR jsonb_typeof(snap->'cash_after_outflows') IS DISTINCT FROM 'number'
 OR (snap->>'cash_sales')::numeric-(snap->>'cash_expenses')::numeric-(snap->>'cash_purchases')::numeric IS DISTINCT FROM (snap->>'cash_after_outflows')::numeric
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_FUNDS_CLOSE_BASIS_UNKNOWN','transaction_id',p_tx); END IF;
 signed_amount:=CASE WHEN deposit THEN tx.amount ELSE -tx.amount END;
 RETURN jsonb_build_object('success',true,'id',tx.id,'kind',tx.transaction_type,'business_date',day,'recorded_at',tx.created_at,
 'cash_effect',CASE WHEN a.account_type='cash' THEN signed_amount ELSE 0 END,
 'card_effect',0,'bank_effect',CASE WHEN a.account_type='bank' THEN signed_amount ELSE 0 END,'digest',e.transaction_digest,'journal_id',e.journal_id);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_prospective_owner_funds_effect(uuid,uuid,uuid,uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
CREATE OR REPLACE FUNCTION private.fiscal_prospective_treasury_projection(p_org uuid,p_branch uuid,p_end date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE; scope uuid[]; old public.daily_closes%ROWTYPE;
 c public.daily_closes%ROWTYPE; tx public.treasury_transactions%ROWTYPE;
 e private.fiscal_prospective_transfer_effect_evidence%ROWTYPE; f private.fiscal_transfer_source%ROWTYPE;
 j public.journal_entries%ROWTYPE; start_date date; day date; previous_end timestamptz;
 old_cutoff timestamptz; ws timestamptz; we timestamptz;
 openings jsonb; windows jsonb:='{}'::jsonb; events jsonb:='[]'::jsonb; ordered jsonb;
 cash_open numeric; card_open numeric; bank_open numeric; amount numeric; card numeric;
 cash_total numeric:=0; card_total numeric:=0; bank_total numeric:=0; cash_effect numeric; bank_effect numeric;
 funds jsonb; tx_count int:=0; line_count int; debit_count int; credit_count int; line_digest text;
BEGIN
 IF NOT private.fiscal_stage_owner(p_org) OR NOT public.can_permission('accounting.treasury.transfer')
 OR NOT public.user_may_access_branch(p_branch)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TREASURY_ACCESS_REQUIRED'); END IF;
 SELECT * INTO r FROM private.fiscal_prospective_receipt WHERE organization_id=p_org AND final_boundaries ? p_branch::text;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_RECEIPT_REQUIRED'); END IF;
 SELECT array_agg(id ORDER BY id) INTO scope FROM public.branches WHERE organization_id=p_org;
 IF scope IS NULL OR EXISTS(SELECT 1 FROM public.branches WHERE organization_id=p_org AND is_active IS DISTINCT FROM true)
   OR EXISTS(SELECT 1 FROM unnest(scope) s(id) WHERE NOT public.user_may_access_branch(s.id))
   OR (SELECT array_agg(key::uuid ORDER BY key::uuid) FROM jsonb_object_keys(r.final_boundaries) t(key)) IS DISTINCT FROM scope
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN'); END IF;
 start_date:=r.through_date+1;
 IF p_end IS NULL OR p_end<start_date OR p_end-start_date>30
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_RANGE_UNSUPPORTED'); END IF;
 SELECT * INTO old FROM public.daily_closes WHERE id=(r.final_boundaries->p_branch::text->>'daily_close_id')::uuid
   AND branch_id=p_branch AND business_date=r.through_date AND status='closed';
 IF NOT FOUND OR md5(to_jsonb(old)::text) IS DISTINCT FROM r.final_boundaries->p_branch::text->>'digest'
   OR NOT COALESCE(pg_input_is_valid(r.final_boundaries->p_branch::text->>'window_end','timestamp with time zone'),false)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ORIGINAL_BOUNDARY_CHANGED'); END IF;
 old_cutoff:=(r.final_boundaries->p_branch::text->>'window_end')::timestamptz;
 IF NOT COALESCE(pg_input_is_valid(old.report_snapshot->>'window_end','timestamp with time zone'),false)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ORIGINAL_BOUNDARY_CHANGED'); END IF;
 IF (old.report_snapshot->>'window_end')::timestamptz IS DISTINCT FROM old_cutoff
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_ORIGINAL_BOUNDARY_CHANGED'); END IF;
 previous_end:=old_cutoff;
 openings:=r.reporting_openings->p_branch::text;
 IF jsonb_typeof(openings->'cash'->'new_reporting_opening') IS DISTINCT FROM 'number'
   OR jsonb_typeof(openings->'card'->'new_reporting_opening') IS DISTINCT FROM 'number'
   OR jsonb_typeof(openings->'bank'->'new_reporting_opening') IS DISTINCT FROM 'number'
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_OPENING_UNKNOWN'); END IF;
 cash_open:=(openings->'cash'->>'new_reporting_opening')::numeric;
 card_open:=(openings->'card'->>'new_reporting_opening')::numeric;
 bank_open:=(openings->'bank'->>'new_reporting_opening')::numeric;
 day:=start_date;
 WHILE day<=p_end LOOP
   SELECT * INTO c FROM public.daily_closes WHERE branch_id=p_branch AND business_date=day AND status='closed';
   IF NOT FOUND OR (SELECT count(*) FROM public.daily_closes WHERE branch_id=p_branch AND business_date=day)<>1
     OR c.closed_at IS NULL OR c.report_snapshot->>'business_day_mode' IS DISTINCT FROM 'fixed_time'
     OR NOT COALESCE((c.report_snapshot->>'window_start') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$',false)
     OR NOT COALESCE((c.report_snapshot->>'window_end') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$',false)
     OR NOT COALESCE(pg_input_is_valid(c.report_snapshot->>'window_start','timestamp with time zone'),false)
     OR NOT COALESCE(pg_input_is_valid(c.report_snapshot->>'window_end','timestamp with time zone'),false)
   THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_CLOSE_REQUIRED','business_date',day); END IF;
   ws:=(c.report_snapshot->>'window_start')::timestamptz;we:=(c.report_snapshot->>'window_end')::timestamptz;
   IF ws<previous_end OR we<=ws OR (ws AT TIME ZONE 'Africa/Cairo')::date<>day
     OR (we AT TIME ZONE 'Africa/Cairo')::date>day+1 OR c.closed_at<we OR c.created_at<we
     OR c.closed_at>statement_timestamp() OR we>statement_timestamp()
   THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_CLOSE_WINDOW_CONFLICT','business_date',day); END IF;
   IF jsonb_typeof(c.report_snapshot->'cash_after_outflows') IS DISTINCT FROM 'number'
     OR jsonb_typeof(c.report_snapshot->'payment_methods') IS DISTINCT FROM 'array'
   THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_CLOSE_AMOUNTS_UNKNOWN','business_date',day); END IF;
   SELECT (m->>'sales_total')::numeric INTO card FROM jsonb_array_elements(c.report_snapshot->'payment_methods') m
   WHERE m->>'method'='card' AND jsonb_typeof(m->'sales_total')='number';
   IF NOT FOUND OR (SELECT count(*) FROM jsonb_array_elements(c.report_snapshot->'payment_methods') m WHERE m->>'method'='card')<>1
   THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_CARD_UNKNOWN','business_date',day); END IF;
   amount:=(c.report_snapshot->>'cash_after_outflows')::numeric;
   cash_total:=cash_total+amount;card_total:=card_total+card;
   windows:=windows||jsonb_build_object(day::text,jsonb_build_object('window_start',ws,'window_end',we));
   events:=events||jsonb_build_array(jsonb_build_object('id',c.id,'kind','close','business_date',day,'recorded_at',c.closed_at,
    'cash_effect',amount,'card_effect',card,'bank_effect',0,'digest',md5(to_jsonb(c)::text)));
   previous_end:=we;day:=day+1;
 END LOOP;
 -- Date/time selects candidate source only. Any boundary-ambiguous, unsupported
 -- or unproved movement causes refusal; no current account classification or
 -- unaudited transaction becomes an effect. Source at final cutoff must match
 -- exactly one authoritative saved window; old cutoff equality is ambiguous.
 FOR tx IN SELECT q.* FROM public.treasury_transactions q
   WHERE q.created_at>=old_cutoff AND q.created_at<=previous_end
    AND (q.branch_id=p_branch OR q.from_branch_id=p_branch OR q.to_branch_id=p_branch
      OR EXISTS(SELECT 1 FROM public.treasury_accounts a WHERE a.branch_id=p_branch AND a.id IN(q.from_account_id,q.to_account_id))
      OR EXISTS(SELECT 1 FROM private.fiscal_transfer_source a WHERE a.transfer_id=q.id AND (a.from_branch_id=p_branch OR a.to_branch_id=p_branch)))
   ORDER BY q.created_at,q.id LIMIT 1001
 LOOP
  tx_count:=tx_count+1;
  IF tx_count>1000 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_MOVEMENTS_TRUNCATED'); END IF;
  IF tx.transaction_type IN ('deposit','withdrawal') AND tx.created_at<>old_cutoff THEN
    funds:=private.fiscal_prospective_owner_funds_effect(r.id,p_org,p_branch,tx.id,windows);
    IF funds->>'success'='true' THEN
      cash_total:=cash_total+(funds->>'cash_effect')::numeric;
      bank_total:=bank_total+(funds->>'bank_effect')::numeric;
      events:=events||jsonb_build_array(funds-'success'); CONTINUE;
    ELSIF funds->>'error' IS DISTINCT FROM 'FISCAL_PROSPECTIVE_FUNDS_EVIDENCE_ABSENT' THEN
      RETURN funds;
    END IF;
  END IF;
  IF tx.created_at=old_cutoff OR tx.transaction_type IS DISTINCT FROM 'transfer'
   OR tx.organization_id IS DISTINCT FROM p_org OR tx.branch_id IS DISTINCT FROM p_branch
   OR tx.from_branch_id IS DISTINCT FROM p_branch OR tx.to_branch_id IS DISTINCT FROM p_branch
   OR tx.from_account_id=tx.to_account_id OR tx.amount IS NULL OR tx.amount<=0
   OR tx.reference_type IS DISTINCT FROM 'treasury_transfer' OR tx.reference_id IS DISTINCT FROM tx.id
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_MOVEMENT_UNSUPPORTED','transaction_id',tx.id); END IF;
  SELECT * INTO f FROM private.fiscal_transfer_source WHERE transfer_id=tx.id AND organization_id=p_org
   AND from_branch_id=p_branch AND to_branch_id=p_branch AND from_account_id=tx.from_account_id AND to_account_id=tx.to_account_id;
  IF NOT FOUND OR NOT COALESCE(pg_input_is_valid(f.branch_dates->>p_branch::text,'date'),false)
   OR (SELECT count(*) FROM jsonb_object_keys(f.branch_dates))<>1
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_MOVEMENT_DATE_UNKNOWN','transaction_id',tx.id); END IF;
  day:=(f.branch_dates->>p_branch::text)::date;
  IF NOT windows ? day::text OR (SELECT count(*) FROM jsonb_each(windows) w WHERE
    tx.created_at>=(w.value->>'window_start')::timestamptz AND tx.created_at<=(w.value->>'window_end')::timestamptz)<>1
   OR tx.created_at<(windows->day::text->>'window_start')::timestamptz OR tx.created_at>(windows->day::text->>'window_end')::timestamptz
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_MOVEMENT_WINDOW_CONFLICT','transaction_id',tx.id); END IF;
  SELECT * INTO e FROM private.fiscal_prospective_transfer_effect_evidence
    WHERE receipt_id=r.id AND branch_id=p_branch AND transaction_id=tx.id AND effective_date=day;
  IF NOT FOUND OR e.transaction_digest IS DISTINCT FROM md5(to_jsonb(tx)::text)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_MOVEMENT_EFFECT_UNVERIFIED','transaction_id',tx.id); END IF;
  SELECT * INTO j FROM public.journal_entries WHERE id=e.journal_id AND branch_id=p_branch
    AND reference_id=tx.id AND reference_type='treasury_transfer';
  IF NOT FOUND OR e.journal_digest IS DISTINCT FROM md5(to_jsonb(j)::text)
   OR (SELECT count(*) FROM public.journal_entries WHERE reference_id=tx.id
       AND reference_type IN ('treasury_transfer','treasury_transfer_in','treasury_transfer_out'))<>1
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_JOURNAL_UNVERIFIED','transaction_id',tx.id); END IF;
  SELECT count(*)::int,(count(*) FILTER(WHERE account_id=e.to_gl_id AND debit=tx.amount AND credit=0))::int,
   (count(*) FILTER(WHERE account_id=e.from_gl_id AND credit=tx.amount AND debit=0))::int,
   md5(jsonb_agg(to_jsonb(l) ORDER BY l.id)::text)
    INTO line_count,debit_count,credit_count,line_digest FROM public.journal_entry_lines l WHERE journal_entry_id=j.id;
  IF line_count<>2 OR debit_count<>1 OR credit_count<>1 OR line_digest IS DISTINCT FROM e.lines_digest
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_JOURNAL_LINES_UNVERIFIED','transaction_id',tx.id); END IF;
  cash_effect:=CASE e.from_kind WHEN 'cash' THEN -tx.amount ELSE tx.amount END;
  bank_effect:=-cash_effect;
  cash_total:=cash_total+cash_effect;bank_total:=bank_total+bank_effect;
  events:=events||jsonb_build_array(jsonb_build_object('id',tx.id,'kind','transfer','business_date',day,'recorded_at',tx.created_at,
   'cash_effect',cash_effect,'card_effect',0,'bank_effect',bank_effect,'digest',e.transaction_digest,'journal_id',e.journal_id));
 END LOOP;
 SELECT jsonb_agg(x ORDER BY x->>'business_date',CASE x->>'kind' WHEN 'close' THEN 0 ELSE 1 END,x->>'recorded_at',x->>'id')
 INTO ordered FROM jsonb_array_elements(events) x;
 RETURN jsonb_build_object('success',true,'ready',false,'reporting_projection_only',true,'physical_balance_verified',false,
  'historically_certified',false,'receipt_id',r.id,'original_boundary_digest',r.final_boundaries->p_branch::text->>'digest',
  'period_start',start_date,'period_end',p_end,'opening',openings,'rows',ordered,
  'movement_totals',jsonb_build_object('cash',cash_total,'card',card_total,'bank',bank_total),
  'reporting_ending',jsonb_build_object('cash',cash_open+cash_total,'card',card_open+card_total,'bank',bank_open+bank_total));
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_prospective_treasury_projection(uuid,uuid,date) FROM PUBLIC,anon,authenticated,service_role;

COMMIT;
