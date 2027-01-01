-- Inert owner opening review: binds selected immutable sources, never certifies aggregate holdings.
BEGIN;
CREATE FUNCTION private.fiscal_preview_bound_opening_plan(p_org uuid,p_capture uuid,p_revisions jsonb,p_expected_digest text DEFAULT NULL,p_choices jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE cap private.fiscal_prospective_capture%ROWTYPE; pin private.fiscal_prospective_old_daily_close_pin%ROWTYPE;
 c public.daily_closes%ROWTYPE; v_scope uuid[]; v_branch uuid; revisions jsonb; cfg jsonb; cutoff timestamptz;
 packet jsonb:='{}'::jsonb; proposals jsonb:='{}'::jsonb; v_ob jsonb; v_tr jsonb; v_inv jsonb; v_open jsonb;
 v_category text; v_choice jsonb; v_mode text; v_known boolean; v_branch_choices jsonb; v_branch_plan jsonb; v_digest text;
BEGIN
 IF NOT private.fiscal_stage_owner(p_org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED'); END IF;
 IF jsonb_typeof(p_choices) IS DISTINCT FROM 'object' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_PLAN_INVALID'); END IF;
 PERFORM 1 FROM public.organizations WHERE id=p_org AND is_active FOR UPDATE;
 IF NOT FOUND OR NOT private.fiscal_stage_owner(p_org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OWNER_REQUIRED'); END IF;
 SELECT * INTO cap FROM private.fiscal_prospective_capture WHERE id=p_capture AND organization_id=p_org AND owner_id=auth.uid();
 SELECT array_agg(id ORDER BY id) INTO v_scope FROM public.branches WHERE organization_id=p_org;
 IF cap.id IS NULL OR v_scope IS NULL
 OR EXISTS(SELECT 1 FROM public.branches WHERE organization_id=p_org AND is_active IS DISTINCT FROM true)
 OR EXISTS(SELECT 1 FROM unnest(v_scope) b(id) WHERE NOT public.user_may_access_branch(b.id))
 OR (SELECT array_agg(key::uuid ORDER BY key::uuid) FROM jsonb_object_keys(cap.boundaries) t(key)) IS DISTINCT FROM v_scope
 OR EXISTS(SELECT 1 FROM jsonb_object_keys(p_choices) t(key) WHERE NOT key=ANY(ARRAY(SELECT id::text FROM unnest(v_scope) b(id))))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN'); END IF;
 revisions:=private.fiscal_scope_revisions(p_org,v_scope);
 IF revisions IS NULL OR revisions IS DISTINCT FROM p_revisions
 OR EXISTS(SELECT 1 FROM private.fiscal_period_registry WHERE organization_id=p_org AND sealed_through IS NOT NULL)
 OR EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=p_org)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_PLAN_STALE'); END IF;
 FOREACH v_branch IN ARRAY v_scope LOOP
  cutoff:=(cap.boundaries->v_branch::text->>'cutoff_at')::timestamptz;
  SELECT jsonb_build_object('mode',bs.business_day_mode,'start',bs.business_day_start,'end',bs.business_day_end) INTO cfg FROM public.branch_settings bs WHERE bs.branch_id=v_branch FOR SHARE;
  IF cfg IS DISTINCT FROM cap.boundaries->v_branch::text->'config' OR private.business_day_fixed_cutoff(v_branch,cap.through_date) IS DISTINCT FROM cutoff
   OR cutoff<=cap.captured_at OR statement_timestamp()<cutoff OR (revisions->>v_branch::text)::bigint<=(cap.branch_revisions->>v_branch::text)::bigint
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_PLAN_CUTOFF_REQUIRED'); END IF;
  SELECT * INTO pin FROM private.fiscal_prospective_old_daily_close_pin WHERE capture_id=p_capture AND branch_id=v_branch AND business_date=cap.through_date;
  IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_PLAN_FINAL_PIN_REQUIRED'); END IF;
  SELECT * INTO c FROM public.daily_closes WHERE id=pin.daily_close_id AND branch_id=v_branch AND business_date=cap.through_date AND status='closed' FOR SHARE;
  IF NOT FOUND OR pin.source_digest IS DISTINCT FROM md5(to_jsonb(c)::text) OR pin.report_snapshot IS DISTINCT FROM c.report_snapshot
   OR (c.report_snapshot->>'window_end')::timestamptz IS DISTINCT FROM cutoff
   OR NOT EXISTS(SELECT 1 FROM private.fiscal_manual_day_close_source src WHERE src.daily_close_id=c.id AND src.branch_id=v_branch AND src.effective_date=cap.through_date AND src.snapshot_digest=md5(c.report_snapshot::text) AND src.window_end=cutoff)
   OR NOT EXISTS(SELECT 1 FROM public.business_day_state WHERE branch_id=v_branch AND business_date=cap.through_date+1 AND started_at=cutoff)
   OR EXISTS(SELECT 1 FROM public.shifts WHERE branch_id=v_branch AND status='open')
   OR EXISTS(SELECT 1 FROM public.orders WHERE branch_id=v_branch AND status IN('open','held'))
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_PLAN_FINAL_PIN_CONFLICT'); END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('kind',m.kind,'source_id',m.source_id,'digest',md5(to_jsonb(m)::text),'evidence',m.source_manifest) ORDER BY m.kind,m.source_id),'[]'::jsonb) INTO v_ob
   FROM private.fiscal_selected_obligation_manifest m WHERE m.capture_id=p_capture AND m.branch_id=v_branch;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('account_id',m.account_id,'anchor_id',m.anchor_id,'digest',md5(to_jsonb(m)::text),'evidence',m.source_manifest) ORDER BY m.account_id),'[]'::jsonb) INTO v_tr
   FROM private.fiscal_recorded_treasury_cutoff_manifest m WHERE m.capture_id=p_capture AND m.branch_id=v_branch;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('kind',m.kind,'lot_id',m.lot_id,'digest',md5(to_jsonb(m)::text),'evidence',m.source_manifest) ORDER BY m.kind,m.lot_id),'[]'::jsonb) INTO v_inv
   FROM private.fiscal_selected_inventory_holding_manifest m WHERE m.capture_id=p_capture AND m.branch_id=v_branch;
  SELECT COALESCE(jsonb_agg(to_jsonb(e) ORDER BY to_jsonb(e)::text),'[]'::jsonb) INTO v_open FROM private.fiscal_prospective_opening_evidence e WHERE e.capture_id=p_capture AND e.branch_id=v_branch;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(v_ob||v_tr||v_inv) x WHERE x->'evidence'->>'cutoff_pin_id' IS DISTINCT FROM pin.daily_close_id::text OR x->'evidence'->>'cutoff_pin_digest' IS DISTINCT FROM pin.source_digest)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_PLAN_SOURCE_CONFLICT'); END IF;
  packet:=packet||jsonb_build_object(v_branch::text,jsonb_build_object('daily_close_id',pin.daily_close_id,'daily_close_digest',pin.source_digest,'cutoff_at',cutoff,'day_movements',jsonb_build_object('cash_after_outflows',c.report_snapshot->'cash_after_outflows','payment_methods',c.report_snapshot->'payment_methods'),'selected_obligations',v_ob,'selected_recorded_treasury',v_tr,'selected_inventory',v_inv,'opening_evidence',v_open));
 END LOOP;
 v_digest:=md5(jsonb_build_object('capture_id',p_capture,'revisions',revisions,'branches',packet)::text);
 IF (p_expected_digest IS NOT NULL AND p_expected_digest IS DISTINCT FROM v_digest) OR (p_choices<>'{}'::jsonb AND p_expected_digest IS NULL)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_PLAN_SOURCE_CHANGED'); END IF;
 FOREACH v_branch IN ARRAY v_scope LOOP
  v_ob:=packet->v_branch::text->'selected_obligations';v_tr:=packet->v_branch::text->'selected_recorded_treasury';
  v_inv:=packet->v_branch::text->'selected_inventory';v_open:=packet->v_branch::text->'opening_evidence';
  v_branch_choices:=COALESCE(p_choices->v_branch::text,'{}'::jsonb);
  IF jsonb_typeof(v_branch_choices) IS DISTINCT FROM 'object' OR EXISTS(SELECT 1 FROM jsonb_object_keys(v_branch_choices) t(key) WHERE key NOT IN('cash','bank','card','employee_receivable','supplier_payable','stock'))
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_PLAN_INVALID'); END IF;
  v_branch_plan:='{}';
  FOREACH v_category IN ARRAY ARRAY['cash','bank','card','employee_receivable','supplier_payable','stock']::text[] LOOP
   v_choice:=v_branch_choices->v_category;v_mode:=v_choice->>'mode';
   v_known:=CASE v_category WHEN 'cash' THEN true -- final close movement and drawer evidence is not an opening; never zero/revise to hide it.
    WHEN 'bank' THEN EXISTS(SELECT 1 FROM jsonb_array_elements(v_tr) x WHERE x->'evidence'->>'account_type'='bank')
    WHEN 'card' THEN true -- merchant settlement not materialized; movement alone may be known.
    WHEN 'employee_receivable' THEN EXISTS(SELECT 1 FROM jsonb_array_elements(v_ob) x WHERE x->>'kind'='employee_credit')
    WHEN 'supplier_payable' THEN EXISTS(SELECT 1 FROM jsonb_array_elements(v_ob) x WHERE x->>'kind'='supplier_credit')
    ELSE jsonb_array_length(v_inv)>0 END
    OR EXISTS(SELECT 1 FROM jsonb_array_elements(v_open) x WHERE x->>'category'=v_category);
   IF v_choice IS NOT NULL THEN
    IF jsonb_typeof(v_choice) IS DISTINCT FROM 'object' OR NULLIF(btrim(v_choice->>'reason'),'') IS NULL
     OR v_mode NOT IN('carry_known','owner_adjusted','default_zero_unverified') OR v_mode IS NULL
     OR (v_mode='carry_known' AND (NOT v_known OR (SELECT array_agg(key ORDER BY key) FROM jsonb_object_keys(v_choice) t(key)) IS DISTINCT FROM ARRAY['mode','reason']::text[]))
     OR (v_mode IN('owner_adjusted','default_zero_unverified') AND (v_known OR v_category NOT IN('cash','bank','card')
      OR (SELECT array_agg(key ORDER BY key) FROM jsonb_object_keys(v_choice) t(key)) IS DISTINCT FROM ARRAY['amount','mode','reason']::text[]
      OR jsonb_typeof(v_choice->'amount') IS DISTINCT FROM 'number'
      OR (v_choice->>'amount')::numeric<0 OR (v_mode='default_zero_unverified' AND (v_choice->>'amount')::numeric<>0)))
    THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_PLAN_CHOICE_CONFLICT','category',v_category); END IF;
   END IF;
   v_branch_plan:=v_branch_plan||jsonb_build_object(v_category,jsonb_build_object('historical_amount',NULL,'whole_category_assessed',false,'known_evidence_protected',v_known,'proposal',v_choice,'applied',false));
  END LOOP;
  proposals:=proposals||jsonb_build_object(v_branch::text,v_branch_plan);
 END LOOP;
 RETURN jsonb_build_object('success',true,'ready',false,'owner_confirmation_available',false,'historically_certified',false,'source_digest',v_digest,'source_packet',packet,'proposals',proposals,
 'whole_holdings_assessed',false,'physical_cash_verified',false,'bank_settlement_verified',false,'card_merchant_verified',false,'all_obligations_assessed',false,'physical_stock_verified',false,'archive_complete',false,'committed_fence_complete',false,'opening_applied',false,'receipt_created',false);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_preview_bound_opening_plan(uuid,uuid,jsonb,text,jsonb) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;