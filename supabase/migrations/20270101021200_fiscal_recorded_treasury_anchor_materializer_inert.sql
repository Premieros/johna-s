-- Inert selected recorded treasury-account anchor and native movement manifest.
-- An observed empty accounting account is NOT an actual cash or bank opening.
BEGIN;
CREATE TABLE private.fiscal_recorded_treasury_anchor(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL REFERENCES public.organizations(id),
 branch_id uuid NOT NULL REFERENCES public.branches(id),owner_id uuid NOT NULL,request_id uuid NOT NULL,
 account_id uuid NOT NULL REFERENCES public.treasury_accounts(id),gl_id uuid NOT NULL REFERENCES public.chart_of_accounts(id),
 account_snapshot jsonb NOT NULL CHECK(jsonb_typeof(account_snapshot)='object'),
 gl_snapshot jsonb NOT NULL CHECK(jsonb_typeof(gl_snapshot)='object'),
 observed_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 UNIQUE(organization_id,branch_id,account_id),UNIQUE(organization_id,request_id,account_id)
);
CREATE TABLE private.fiscal_recorded_treasury_cutoff_manifest(
 capture_id uuid NOT NULL REFERENCES private.fiscal_prospective_capture(id),
 branch_id uuid NOT NULL REFERENCES public.branches(id),account_id uuid NOT NULL REFERENCES public.treasury_accounts(id),
 anchor_id uuid NOT NULL REFERENCES private.fiscal_recorded_treasury_anchor(id),
 source_manifest jsonb NOT NULL CHECK(jsonb_typeof(source_manifest)='object'),
 created_at timestamptz NOT NULL DEFAULT statement_timestamp(),PRIMARY KEY(capture_id,branch_id,account_id)
);
ALTER TABLE private.fiscal_recorded_treasury_anchor ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.fiscal_recorded_treasury_cutoff_manifest ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_recorded_treasury_anchor,private.fiscal_recorded_treasury_cutoff_manifest FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_recorded_treasury_anchor_immutable BEFORE UPDATE OR DELETE ON private.fiscal_recorded_treasury_anchor
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE TRIGGER fiscal_recorded_treasury_cutoff_manifest_immutable BEFORE UPDATE OR DELETE ON private.fiscal_recorded_treasury_cutoff_manifest
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

-- Only a deliberately observed, unposted accounting coordinate with a zero
-- stored field can anchor the recorded statement prospectively. No legacy
-- opening provenance is inferred; no physical amount or fiscal opening is set.
CREATE FUNCTION private.fiscal_observe_empty_recorded_treasury_anchor(p_org uuid,p_branch uuid,p_request uuid,p_accounts uuid[])
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE a public.treasury_accounts%ROWTYPE; g public.chart_of_accounts%ROWTYPE; v_id uuid;
 found_anchor private.fiscal_recorded_treasury_anchor%ROWTYPE; payload jsonb; result jsonb:='[]'::jsonb;
 v_scope uuid[];
BEGIN
 IF NOT private.fiscal_stage_owner(p_org) OR NOT public.user_may_access_branch(p_branch)
 OR NOT COALESCE(public.can_permission('accounting.treasury.transfer'),false)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RECORDED_TREASURY_OWNER_REQUIRED'); END IF;
 IF p_request IS NULL OR p_accounts IS NULL OR cardinality(p_accounts) NOT BETWEEN 1 AND 4
 OR array_position(p_accounts,NULL::uuid) IS NOT NULL
 OR (SELECT count(DISTINCT v) FROM unnest(p_accounts) v)<>cardinality(p_accounts)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RECORDED_TREASURY_SCOPE_INVALID'); END IF;
 PERFORM 1 FROM public.organizations WHERE id=p_org AND is_active FOR UPDATE;
 IF NOT FOUND OR NOT private.fiscal_stage_owner(p_org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RECORDED_TREASURY_OWNER_REQUIRED'); END IF;
 SELECT array_agg(id ORDER BY id) INTO v_scope FROM public.branches WHERE organization_id=p_org;
 IF v_scope IS NULL OR NOT p_branch=ANY(v_scope)
 OR EXISTS(SELECT 1 FROM public.branches WHERE organization_id=p_org AND is_active IS DISTINCT FROM true)
 OR EXISTS(SELECT 1 FROM unnest(v_scope) b(id) WHERE NOT public.user_may_access_branch(b.id))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RECORDED_TREASURY_SCOPE_UNKNOWN'); END IF;
 PERFORM 1 FROM public.treasury_accounts WHERE id=ANY(p_accounts) ORDER BY id FOR UPDATE;
 FOREACH v_id IN ARRAY p_accounts LOOP
  SELECT * INTO a FROM public.treasury_accounts WHERE id=v_id AND organization_id=p_org AND branch_id=p_branch AND scope='branch' AND is_active
   AND ((account_type='cash' AND kind='branch_cash') OR (account_type='bank' AND kind='bank'));
  IF NOT FOUND OR a.opening_balance IS DISTINCT FROM 0
  OR EXISTS(SELECT 1 FROM public.treasury_transactions t WHERE t.from_account_id=v_id OR t.to_account_id=v_id)
  OR EXISTS(SELECT 1 FROM public.journal_entry_lines l WHERE l.account_id=a.account_id)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RECORDED_TREASURY_UNASSESSED_OPENING','account_id',v_id); END IF;
  SELECT * INTO g FROM public.chart_of_accounts WHERE id=a.account_id AND branch_id=p_branch AND account_type='asset' AND is_active FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RECORDED_TREASURY_ACCOUNT_UNKNOWN'); END IF;
  SELECT * INTO found_anchor FROM private.fiscal_recorded_treasury_anchor WHERE organization_id=p_org AND branch_id=p_branch AND account_id=v_id;
  IF FOUND AND (found_anchor.owner_id IS DISTINCT FROM auth.uid() OR found_anchor.request_id IS DISTINCT FROM p_request
  OR found_anchor.account_snapshot IS DISTINCT FROM to_jsonb(a) OR found_anchor.gl_snapshot IS DISTINCT FROM to_jsonb(g))
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RECORDED_TREASURY_ANCHOR_CONFLICT'); END IF;
  payload:=jsonb_build_object('account_id',v_id,'gl_id',g.id,'account_snapshot',to_jsonb(a),'gl_snapshot',to_jsonb(g));
  result:=result||jsonb_build_array(payload);
 END LOOP;
 -- All selected rows validated before insertion.
 result:=(SELECT jsonb_agg(value ORDER BY value->>'account_id') FROM jsonb_array_elements(result));
 FOR payload IN SELECT value FROM jsonb_array_elements(result) LOOP
  INSERT INTO private.fiscal_recorded_treasury_anchor(organization_id,branch_id,owner_id,request_id,account_id,gl_id,account_snapshot,gl_snapshot)
  VALUES(p_org,p_branch,auth.uid(),p_request,(payload->>'account_id')::uuid,(payload->>'gl_id')::uuid,payload->'account_snapshot',payload->'gl_snapshot')
  ON CONFLICT(organization_id,branch_id,account_id) DO NOTHING;
 END LOOP;
 RETURN jsonb_build_object('success',true,'ready',false,'historically_certified',false,'recorded_only',true,'physical_holdings_verified',false,
  'anchors',(SELECT jsonb_agg(jsonb_build_object('anchor_id',ar.id,'account_id',ar.account_id,'gl_id',ar.gl_id,
   'account_digest',md5(ar.account_snapshot::text),'gl_digest',md5(ar.gl_snapshot::text),'observed_at',ar.observed_at,
   'observed_empty_recorded_amount',0,'historical_physical_opening',NULL) ORDER BY ar.account_id)
   FROM private.fiscal_recorded_treasury_anchor ar WHERE ar.organization_id=p_org AND ar.branch_id=p_branch AND ar.account_id=ANY(p_accounts)),
  'opening_assessments_created',false);
END; $$;

CREATE FUNCTION private.fiscal_materialize_recorded_treasury_cutoff_manifest(p_org uuid,p_capture uuid,p_branch uuid,p_revisions jsonb,p_anchors uuid[])
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE cap private.fiscal_prospective_capture%ROWTYPE; pin private.fiscal_prospective_old_daily_close_pin%ROWTYPE;
 c public.daily_closes%ROWTYPE; anchor private.fiscal_recorded_treasury_anchor%ROWTYPE;
 counter_anchor private.fiscal_recorded_treasury_anchor%ROWTYPE; a public.treasury_accounts%ROWTYPE;
 g public.chart_of_accounts%ROWTYPE; tx public.treasury_transactions%ROWTYPE; j public.journal_entries%ROWTYPE;
 v_scope uuid[]; selected_accounts uuid[]; revisions jsonb; cfg jsonb; cutoff timestamptz; anchor_id uuid; v_capital uuid;
 refs uuid[]; v_from_gl uuid; v_to_gl uuid; v_expected_debit uuid; v_expected_credit uuid; v_line_count int; v_dcount int; v_ccount int;
 v_lines_digest text; ref text; effect numeric; total numeric; movements jsonb; payload jsonb; manifests jsonb:='[]'::jsonb; existing jsonb; n integer:=0;
BEGIN
 IF NOT private.fiscal_stage_owner(p_org) OR NOT public.user_may_access_branch(p_branch)
 OR NOT COALESCE(public.can_permission('accounting.treasury.transfer'),false)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RECORDED_TREASURY_OWNER_REQUIRED'); END IF;
 IF p_anchors IS NULL OR cardinality(p_anchors) NOT BETWEEN 1 AND 4 OR array_position(p_anchors,NULL::uuid) IS NOT NULL
 OR (SELECT count(DISTINCT v) FROM unnest(p_anchors) v)<>cardinality(p_anchors)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RECORDED_TREASURY_SCOPE_INVALID'); END IF;
 PERFORM 1 FROM public.organizations WHERE id=p_org AND is_active FOR UPDATE;
 IF NOT FOUND OR NOT private.fiscal_stage_owner(p_org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RECORDED_TREASURY_OWNER_REQUIRED'); END IF;
 SELECT * INTO cap FROM private.fiscal_prospective_capture WHERE id=p_capture AND organization_id=p_org AND owner_id=auth.uid();
 SELECT array_agg(id ORDER BY id) INTO v_scope FROM public.branches WHERE organization_id=p_org;
 IF cap.id IS NULL OR v_scope IS NULL OR NOT p_branch=ANY(v_scope)
 OR EXISTS(SELECT 1 FROM public.branches WHERE organization_id=p_org AND is_active IS DISTINCT FROM true)
 OR EXISTS(SELECT 1 FROM unnest(v_scope) b(id) WHERE NOT public.user_may_access_branch(b.id))
 OR (SELECT array_agg(key::uuid ORDER BY key::uuid) FROM jsonb_object_keys(cap.boundaries) t(key)) IS DISTINCT FROM v_scope
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RECORDED_TREASURY_SCOPE_UNKNOWN'); END IF;
 revisions:=private.fiscal_scope_revisions(p_org,v_scope);
 IF revisions IS NULL OR revisions IS DISTINCT FROM p_revisions
 OR EXISTS(SELECT 1 FROM private.fiscal_period_registry WHERE organization_id=p_org AND sealed_through IS NOT NULL)
 OR EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=p_org)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RECORDED_TREASURY_STALE'); END IF;
 cutoff:=(cap.boundaries->p_branch::text->>'cutoff_at')::timestamptz;
 SELECT jsonb_build_object('mode',bs.business_day_mode,'start',bs.business_day_start,'end',bs.business_day_end) INTO cfg
 FROM public.branch_settings bs WHERE bs.branch_id=p_branch FOR SHARE;
 IF cfg IS DISTINCT FROM cap.boundaries->p_branch::text->'config' OR private.business_day_fixed_cutoff(p_branch,cap.through_date) IS DISTINCT FROM cutoff
 OR cutoff<=cap.captured_at OR statement_timestamp()<cutoff OR (revisions->>p_branch::text)::bigint<=(cap.branch_revisions->>p_branch::text)::bigint
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RECORDED_TREASURY_FINAL_CUTOFF_REQUIRED'); END IF;
 SELECT * INTO pin FROM private.fiscal_prospective_old_daily_close_pin WHERE capture_id=p_capture AND branch_id=p_branch AND business_date=cap.through_date;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RECORDED_TREASURY_FINAL_PIN_REQUIRED'); END IF;
 SELECT * INTO c FROM public.daily_closes WHERE id=pin.daily_close_id AND branch_id=p_branch AND business_date=cap.through_date AND status='closed' FOR SHARE;
 IF NOT FOUND OR pin.source_digest IS DISTINCT FROM md5(to_jsonb(c)::text) OR pin.report_snapshot IS DISTINCT FROM c.report_snapshot
 OR (c.report_snapshot->>'window_end')::timestamptz IS DISTINCT FROM cutoff
 OR NOT EXISTS(SELECT 1 FROM private.fiscal_manual_day_close_source src WHERE src.daily_close_id=c.id AND src.branch_id=p_branch
  AND src.effective_date=cap.through_date AND src.snapshot_digest=md5(c.report_snapshot::text) AND src.window_end=cutoff)
 OR NOT EXISTS(SELECT 1 FROM public.business_day_state WHERE branch_id=p_branch AND business_date=cap.through_date+1 AND started_at=cutoff)
 OR EXISTS(SELECT 1 FROM public.shifts WHERE branch_id=p_branch AND status='open')
 OR EXISTS(SELECT 1 FROM public.orders WHERE branch_id=p_branch AND status IN('open','held'))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RECORDED_TREASURY_FINAL_PIN_CONFLICT'); END IF;
 SELECT array_agg(x.account_id ORDER BY x.account_id) INTO selected_accounts FROM private.fiscal_recorded_treasury_anchor x
 WHERE x.id=ANY(p_anchors) AND x.organization_id=p_org AND x.branch_id=p_branch AND x.owner_id=auth.uid() AND x.observed_at<cap.captured_at;
 IF selected_accounts IS NULL OR cardinality(selected_accounts)<>cardinality(p_anchors)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RECORDED_TREASURY_ANCHOR_REQUIRED'); END IF;
 PERFORM 1 FROM public.treasury_accounts WHERE id=ANY(selected_accounts) ORDER BY id FOR UPDATE;
 v_capital:=public.resolve_account_key(p_branch,'capital');
 IF v_capital IS NULL OR NOT EXISTS(SELECT 1 FROM public.chart_of_accounts WHERE id=v_capital AND branch_id=p_branch AND account_type='equity' AND code='3000' AND is_active)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RECORDED_TREASURY_CAPITAL_UNKNOWN'); END IF;
 FOREACH anchor_id IN ARRAY p_anchors LOOP
  SELECT * INTO STRICT anchor FROM private.fiscal_recorded_treasury_anchor WHERE id=anchor_id;
  SELECT * INTO a FROM public.treasury_accounts WHERE id=anchor.account_id AND organization_id=p_org AND branch_id=p_branch AND scope='branch' AND is_active;
  SELECT * INTO g FROM public.chart_of_accounts WHERE id=anchor.gl_id AND branch_id=p_branch AND account_type='asset' AND is_active FOR SHARE;
  IF a.id IS NULL OR g.id IS NULL OR a.account_id IS DISTINCT FROM g.id OR a.opening_balance IS DISTINCT FROM 0
  OR to_jsonb(a) IS DISTINCT FROM anchor.account_snapshot OR to_jsonb(g) IS DISTINCT FROM anchor.gl_snapshot
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RECORDED_TREASURY_ANCHOR_CHANGED'); END IF;
  IF (SELECT count(*) FROM public.treasury_transactions q WHERE q.from_account_id=a.id OR q.to_account_id=a.id)>100
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RECORDED_TREASURY_SOURCE_LIMIT'); END IF;
  total:=0;refs:=ARRAY[]::uuid[];movements:='[]'::jsonb;
  FOR tx IN SELECT * FROM public.treasury_transactions q WHERE q.from_account_id=a.id OR q.to_account_id=a.id ORDER BY q.created_at,q.id LOOP
   IF tx.created_at<=anchor.observed_at OR tx.created_at>=cutoff OR tx.amount IS NULL OR tx.amount<=0 OR tx.amount<>round(tx.amount,2)
    OR tx.branch_id IS DISTINCT FROM p_branch OR (tx.organization_id IS NOT NULL AND tx.organization_id<>p_org)
   THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RECORDED_TREASURY_MOVEMENT_DATE_OR_SCOPE_UNKNOWN','transaction_id',tx.id); END IF;
   IF tx.transaction_type IN('deposit','withdrawal') THEN
    ref:=CASE WHEN tx.transaction_type='deposit' THEN 'treasury_deposit' ELSE 'treasury_withdrawal' END;
    IF (tx.reference_type IS NOT NULL AND tx.reference_type<>ref) OR (tx.reference_id IS NOT NULL AND tx.reference_id<>tx.id)
     OR (tx.transaction_type='deposit' AND (tx.to_account_id IS DISTINCT FROM a.id OR tx.from_account_id IS NOT NULL OR tx.from_branch_id IS NOT NULL OR (tx.to_branch_id IS NOT NULL AND tx.to_branch_id<>p_branch)))
     OR (tx.transaction_type='withdrawal' AND (tx.from_account_id IS DISTINCT FROM a.id OR tx.to_account_id IS NOT NULL OR tx.to_branch_id IS NOT NULL OR (tx.from_branch_id IS NOT NULL AND tx.from_branch_id<>p_branch)))
    THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RECORDED_TREASURY_MOVEMENT_SCOPE_UNKNOWN','transaction_id',tx.id); END IF;
    v_expected_debit:=CASE WHEN tx.transaction_type='deposit' THEN g.id ELSE v_capital END;
    v_expected_credit:=CASE WHEN tx.transaction_type='deposit' THEN v_capital ELSE g.id END;
    effect:=CASE WHEN tx.transaction_type='deposit' THEN tx.amount ELSE -tx.amount END;
   ELSIF tx.transaction_type='transfer' THEN
    ref:='treasury_transfer';
    IF tx.organization_id IS DISTINCT FROM p_org OR tx.from_branch_id IS DISTINCT FROM p_branch OR tx.to_branch_id IS DISTINCT FROM p_branch
     OR tx.reference_type IS DISTINCT FROM ref OR tx.reference_id IS DISTINCT FROM tx.id OR tx.from_account_id=tx.to_account_id
     OR NOT tx.from_account_id=ANY(selected_accounts) OR NOT tx.to_account_id=ANY(selected_accounts)
    THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RECORDED_TREASURY_TRANSFER_PAIR_REQUIRED','transaction_id',tx.id); END IF;
    SELECT * INTO counter_anchor FROM private.fiscal_recorded_treasury_anchor x WHERE x.id=ANY(p_anchors)
      AND x.account_id=CASE WHEN tx.from_account_id=a.id THEN tx.to_account_id ELSE tx.from_account_id END;
    IF NOT FOUND OR tx.created_at<=counter_anchor.observed_at OR counter_anchor.gl_id=g.id
    THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RECORDED_TREASURY_TRANSFER_PAIR_REQUIRED','transaction_id',tx.id); END IF;
    v_from_gl:=CASE WHEN tx.from_account_id=a.id THEN g.id ELSE counter_anchor.gl_id END;
    v_to_gl:=CASE WHEN tx.to_account_id=a.id THEN g.id ELSE counter_anchor.gl_id END;
    v_expected_debit:=v_to_gl;v_expected_credit:=v_from_gl;
    effect:=CASE WHEN tx.to_account_id=a.id THEN tx.amount ELSE -tx.amount END;
   ELSE RETURN jsonb_build_object('success',false,'error','FISCAL_RECORDED_TREASURY_MOVEMENT_UNSUPPORTED','transaction_id',tx.id); END IF;
   SELECT * INTO j FROM public.journal_entries WHERE reference_type=ref AND reference_id=tx.id AND branch_id=p_branch;
   IF NOT FOUND OR j.created_at<=anchor.observed_at OR j.created_at<tx.created_at OR j.created_at>=cutoff OR j.entry_date>cap.through_date
   OR j.entry_date IS DISTINCT FROM (tx.created_at AT TIME ZONE 'Africa/Cairo')::date
   OR j.entry_date IS DISTINCT FROM (j.created_at AT TIME ZONE 'Africa/Cairo')::date
   OR (SELECT count(*) FROM public.journal_entries WHERE reference_type=ref AND reference_id=tx.id)<>1
   THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RECORDED_TREASURY_JOURNAL_UNKNOWN','transaction_id',tx.id); END IF;
   SELECT count(*)::int,count(*) FILTER(WHERE account_id=v_expected_debit AND debit=tx.amount AND credit=0)::int,
    count(*) FILTER(WHERE account_id=v_expected_credit AND credit=tx.amount AND debit=0)::int,md5(jsonb_agg(to_jsonb(l) ORDER BY l.id)::text)
   INTO v_line_count,v_dcount,v_ccount,v_lines_digest FROM public.journal_entry_lines l WHERE journal_entry_id=j.id;
   IF v_line_count<>2 OR v_dcount<>1 OR v_ccount<>1 OR v_lines_digest IS NULL OR j.id=ANY(refs)
   THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RECORDED_TREASURY_JOURNAL_UNKNOWN','transaction_id',tx.id); END IF;
   refs:=array_append(refs,j.id);total:=total+effect;
   movements:=movements||jsonb_build_array(jsonb_build_object('transaction_id',tx.id,'transaction_digest',md5(to_jsonb(tx)::text),'kind',tx.transaction_type,
    'from_account_id',tx.from_account_id,'to_account_id',tx.to_account_id,'recorded_at',tx.created_at,'signed_effect',effect,
    'journal_id',j.id,'journal_digest',md5(to_jsonb(j)::text),'entry_date',j.entry_date,'lines_digest',v_lines_digest));
  END LOOP;
  IF cardinality(refs)=0 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RECORDED_TREASURY_MOVEMENT_SOURCE_REQUIRED','account_id',a.id); END IF;
  -- Every actual account journal line must be from exactly one verified source;
  -- never use only a matching aggregate to conceal an unlinked ledger movement.
  IF EXISTS(SELECT 1 FROM public.journal_entry_lines l WHERE l.account_id=g.id AND NOT l.journal_entry_id=ANY(refs))
  OR (SELECT count(*) FROM public.journal_entry_lines l WHERE l.account_id=g.id)<>cardinality(refs)
  OR COALESCE((SELECT sum(l.debit-l.credit) FROM public.journal_entry_lines l WHERE l.account_id=g.id),0) IS DISTINCT FROM total
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RECORDED_TREASURY_UNLINKED_LEDGER','account_id',a.id); END IF;
  manifests:=manifests||jsonb_build_array(jsonb_build_object('account_id',a.id,'gl_id',g.id,'account_type',a.account_type,
   'anchor_id',anchor.id,'anchor_digest',md5(to_jsonb(anchor)::text),'anchor_account_digest',md5(anchor.account_snapshot::text),
   'anchor_gl_digest',md5(anchor.gl_snapshot::text),'anchor_observed_at',anchor.observed_at,'observed_empty_recorded_amount',0,
   'recorded_movements',movements,'known_recorded_balance_at_cutoff',total,'cutoff_pin_id',pin.daily_close_id,
   'cutoff_pin_digest',pin.source_digest,'cutoff_at',cutoff,'historical_physical_opening',NULL,'card_merchant_receivable',NULL,
   'bank_settlement_verified',false,'physical_cash_verified',false,'new_reporting_opening_applied',false));
 END LOOP;
 FOR payload IN SELECT value FROM jsonb_array_elements(manifests) LOOP
  SELECT source_manifest INTO existing FROM private.fiscal_recorded_treasury_cutoff_manifest WHERE capture_id=p_capture AND branch_id=p_branch AND account_id=(payload->>'account_id')::uuid;
  IF FOUND AND existing IS DISTINCT FROM payload THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RECORDED_TREASURY_MANIFEST_CONFLICT'); END IF;
 END LOOP;
 IF NOT private.fiscal_stage_owner(p_org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RECORDED_TREASURY_OWNER_REQUIRED'); END IF;
 FOR payload IN SELECT value FROM jsonb_array_elements(manifests) LOOP
  INSERT INTO private.fiscal_recorded_treasury_cutoff_manifest(capture_id,branch_id,account_id,anchor_id,source_manifest)
  VALUES(p_capture,p_branch,(payload->>'account_id')::uuid,(payload->>'anchor_id')::uuid,payload)
  ON CONFLICT(capture_id,branch_id,account_id) DO NOTHING;
  IF FOUND THEN n:=n+1; END IF;
 END LOOP;
 RETURN jsonb_build_object('success',true,'ready',false,'historically_certified',false,'recorded_only',true,'selected_accounts_only',true,
  'new_sources',n,'accounts',manifests,'whole_holdings_assessed',false,'opening_assessments_created',false,'receipt_created',false,
  'physical_cash_verified',false,'bank_settlement_verified',false,'card_merchant_receivable',NULL,'operational_holdings_changed',false);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_observe_empty_recorded_treasury_anchor(uuid,uuid,uuid,uuid[]),
 private.fiscal_materialize_recorded_treasury_cutoff_manifest(uuid,uuid,uuid,jsonb,uuid[]) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
