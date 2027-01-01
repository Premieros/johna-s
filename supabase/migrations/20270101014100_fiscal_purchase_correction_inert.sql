-- Disabled actual canonical purchase correction binding. Uses original
-- persisted journal date and original document time, never a guessed date.
BEGIN;
CREATE FUNCTION private.fiscal_purchase_correction_ready(p_org uuid) RETURNS boolean
 LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$;
CREATE TABLE private.fiscal_purchase_correction_source(
 previous_purchase_id uuid PRIMARY KEY REFERENCES public.purchases(id),
 replacement_purchase_id uuid NOT NULL UNIQUE REFERENCES public.purchases(id),
 branch_id uuid NOT NULL REFERENCES public.branches(id),effective_date date NOT NULL,
 original_created_at timestamptz NOT NULL,original_journal_ids jsonb NOT NULL,
 replacement_journal_id uuid NOT NULL REFERENCES public.journal_entries(id),
 reversal_journal_id uuid NOT NULL REFERENCES public.journal_entries(id)
);
ALTER TABLE private.fiscal_purchase_correction_source ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_purchase_correction_source FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_purchase_correction_source_immutable BEFORE UPDATE OR DELETE ON private.fiscal_purchase_correction_source
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE FUNCTION private.fiscal_purchase_correction_enter(p_branch uuid)
 RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid; v_day date;
BEGIN
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 IF NOT FOUND OR private.fiscal_stage_ready(v_org) IS NOT TRUE OR private.fiscal_purchase_correction_ready(v_org) IS NOT TRUE THEN RETURN NULL; END IF;
 IF auth.uid() IS NULL OR NOT public.user_may_access_branch(p_branch) OR NOT public.can_permission('purchases.manage')
 THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 PERFORM 1 FROM private.fiscal_period_registry WHERE branch_id=p_branch AND organization_id=v_org FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 PERFORM 1 FROM public.branch_settings WHERE branch_id=p_branch FOR SHARE;
 PERFORM 1 FROM public.business_day_state WHERE branch_id=p_branch FOR SHARE;
 v_day:=private.fiscal_stage_current_fixed_date(v_org,p_branch);
 RETURN jsonb_build_object('organization_id',v_org,'branch_id',p_branch,'effective_date',v_day);
END; $$;
-- Actual canonical invoice lineage uses the branch and base invoice number
-- (including its -REV- audit rows). Require unambiguous persisted journal
-- date before the legacy fallback; preserve all original accounting rules.
CREATE FUNCTION private.fiscal_purchase_correction_validate(p_purchase uuid,p_branch uuid,p_invoice text,
 p_created timestamptz,p_entry date,p_scope jsonb)
 RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid; v_day date; v_start timestamptz; v_cutoff timestamptz; v_old_cutoff timestamptz;
 v_receipt private.fiscal_prospective_receipt%ROWTYPE; v_root timestamptz; v_entry date;
 v_journal_count bigint; v_date_count bigint; v_ids jsonb; v_prior_returns jsonb;
BEGIN
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 IF p_scope IS NULL THEN
  IF private.fiscal_stage_ready(v_org) IS TRUE AND private.fiscal_purchase_correction_ready(v_org) IS TRUE THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
  RETURN NULL;
 END IF;
 IF (p_scope->>'branch_id')::uuid IS DISTINCT FROM p_branch OR (p_scope->>'organization_id')::uuid IS DISTINCT FROM v_org
 THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 IF p_entry IS NULL OR p_created IS NULL OR NULLIF(p_invoice,'') IS NULL
 THEN RAISE EXCEPTION 'FISCAL_PURCHASE_CORRECTION_ORIGINAL_DATE_UNKNOWN'; END IF;
 SELECT min(p.created_at) INTO v_root FROM public.purchases p
 WHERE p.branch_id=p_branch AND (p.invoice_number=p_invoice OR left(p.invoice_number,length(p_invoice)+5)=p_invoice||'-REV-');
 SELECT count(*),count(DISTINCT je.entry_date),min(je.entry_date),jsonb_agg(je.id ORDER BY je.id)
 INTO v_journal_count,v_date_count,v_entry,v_ids FROM public.journal_entries je JOIN public.purchases p ON p.id=je.reference_id
 WHERE je.branch_id=p_branch AND p.branch_id=p_branch AND je.reference_type='purchase'
  AND (p.invoice_number=p_invoice OR left(p.invoice_number,length(p_invoice)+5)=p_invoice||'-REV-');
 IF v_journal_count=0 OR v_date_count<>1 OR v_entry IS DISTINCT FROM p_entry OR v_root IS DISTINCT FROM p_created
 OR NOT EXISTS(SELECT 1 FROM public.journal_entries WHERE branch_id=p_branch AND reference_type='purchase' AND reference_id=p_purchase AND entry_date=p_entry)
 THEN RAISE EXCEPTION 'FISCAL_PURCHASE_CORRECTION_ORIGINAL_DATE_UNKNOWN'; END IF;
 -- Guard the authoritative posting date first. The same writer also rewrites
 -- inventory/document timestamps, so the prospective window boundary must
 -- independently exclude original older timestamp even if journal date differs.
 PERFORM private.fiscal_assert_open_date(v_org,p_branch,p_entry);
 SELECT * INTO v_receipt FROM private.fiscal_prospective_receipt WHERE organization_id=v_org;
 IF FOUND THEN
  v_old_cutoff:=(v_receipt.final_boundaries->p_branch::text->>'window_end')::timestamptz;
  IF v_old_cutoff IS NULL THEN RAISE EXCEPTION 'FISCAL_PURCHASE_CORRECTION_ORIGINAL_DATE_UNKNOWN'; END IF;
  IF p_created<=v_old_cutoff THEN RAISE EXCEPTION 'FISCAL_PROSPECTIVE_PERIOD_FROZEN'; END IF;
 END IF;
 -- This bounded stage supports only exact same currently verified work day
 -- and original timestamp within that state, not an older or guessed source.
 v_day:=(p_scope->>'effective_date')::date;
 SELECT started_at INTO v_start FROM public.business_day_state WHERE branch_id=p_branch AND business_date=v_day;
 v_cutoff:=private.business_day_fixed_cutoff(p_branch,v_day);
 IF v_day IS NULL OR v_day IS DISTINCT FROM p_entry OR private.fiscal_stage_current_fixed_date(v_org,p_branch) IS DISTINCT FROM v_day
 OR v_start IS NULL OR v_cutoff IS NULL OR p_created<v_start OR p_created>=v_cutoff
 THEN RAISE EXCEPTION 'FISCAL_PURCHASE_CORRECTION_ORIGINAL_DATE_UNKNOWN'; END IF;
 SELECT COALESCE(jsonb_agg(id ORDER BY id),'[]'::jsonb) INTO v_prior_returns FROM public.journal_entries
 WHERE branch_id=p_branch AND reference_type='purchase_return' AND reference_number=p_invoice;
 RETURN p_scope||jsonb_build_object('entry_date',p_entry,'original_created_at',p_created,'original_journal_ids',v_ids,'prior_return_ids',v_prior_returns,'invoice',p_invoice);
END; $$;
CREATE FUNCTION private.fiscal_purchase_correction_touch(p_previous uuid,p_replacement uuid,p_branch uuid,p_context jsonb)
 RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid; v_entry date; v_created timestamptz; v_invoice text; v_new_journal uuid; v_return_journal uuid;
BEGIN
 IF p_context IS NULL THEN RETURN; END IF;
 v_org:=(p_context->>'organization_id')::uuid;v_entry:=(p_context->>'entry_date')::date;
 v_created:=(p_context->>'original_created_at')::timestamptz;v_invoice:=p_context->>'invoice';
 IF p_previous IS NULL OR p_replacement IS NULL OR p_previous=p_replacement OR (p_context->>'branch_id')::uuid IS DISTINCT FROM p_branch
 OR NOT EXISTS(SELECT 1 FROM public.purchases WHERE id=p_previous AND branch_id=p_branch AND status='returned'
 AND created_at=v_created AND left(invoice_number,length(v_invoice)+5)=v_invoice||'-REV-')
 OR NOT EXISTS(SELECT 1 FROM public.purchases WHERE id=p_replacement AND branch_id=p_branch AND status='completed'
 AND invoice_number=v_invoice AND created_at=v_created)
 THEN RAISE EXCEPTION 'FISCAL_PURCHASE_CORRECTION_SOURCE_UNKNOWN'; END IF;
 SELECT id INTO STRICT v_new_journal FROM public.journal_entries WHERE branch_id=p_branch AND reference_type='purchase'
 AND reference_id=p_replacement AND entry_date=v_entry AND created_at=v_created;
 SELECT id INTO STRICT v_return_journal FROM public.journal_entries WHERE branch_id=p_branch AND reference_type='purchase_return'
 AND reference_number=v_invoice AND entry_date=v_entry AND created_at=v_created AND NOT (p_context->'prior_return_ids' ? id::text);
 PERFORM private.fiscal_assert_open_date(v_org,p_branch,v_entry);
 INSERT INTO private.fiscal_purchase_correction_source(previous_purchase_id,replacement_purchase_id,branch_id,effective_date,
 original_created_at,original_journal_ids,replacement_journal_id,reversal_journal_id)
 VALUES(p_previous,p_replacement,p_branch,v_entry,v_created,p_context->'original_journal_ids',v_new_journal,v_return_journal);
 UPDATE private.fiscal_period_registry SET evidence_revision=evidence_revision+1 WHERE branch_id=p_branch AND organization_id=v_org;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_purchase_correction_ready(uuid),private.fiscal_purchase_correction_enter(uuid),
 private.fiscal_purchase_correction_validate(uuid,uuid,text,timestamptz,date,jsonb),private.fiscal_purchase_correction_touch(uuid,uuid,uuid,jsonb)
 FROM PUBLIC,anon,authenticated,service_role;
DO $bind$
DECLARE d text;
 decl constant text:='v_purchase public.purchases%ROWTYPE;';
 lock_marker constant text:=$m$SELECT *
  INTO v_purchase
  FROM public.purchases
  WHERE id = p_purchase_id
  FOR UPDATE;$m$;
 source_marker constant text:=$m$v_original_entry_date := COALESCE(
    v_original_entry_date,
    (v_original_created_at AT TIME ZONE 'Africa/Cairo')::date
  );$m$;
 success constant text:=$m$RETURN jsonb_build_object(
    'success', true,
    'purchase_id', v_replacement->>'purchase_id',$m$;
BEGIN
 d:=pg_get_functiondef('public.update_purchase_invoice(uuid,uuid,uuid,numeric,numeric,numeric,numeric,numeric,text,text,jsonb)'::regprocedure);
 IF (length(d)-length(replace(d,decl,'')))/length(decl)<>1
 OR (length(d)-length(replace(d,lock_marker,'')))/length(lock_marker)<>1
 OR (length(d)-length(replace(d,source_marker,'')))/length(source_marker)<>1
 OR (length(d)-length(replace(d,success,'')))/length(success)<>1
 THEN RAISE EXCEPTION 'fiscal purchase correction binding source drift'; END IF;
 d:=replace(d,decl,decl||chr(10)||'  v_fiscal_purchase_scope jsonb; v_fiscal_purchase_context jsonb;');
 d:=replace(d,lock_marker,'v_fiscal_purchase_scope:=private.fiscal_purchase_correction_enter(v_purchase.branch_id);'||chr(10)||'  '||lock_marker);
 d:=replace(d,source_marker,'v_fiscal_purchase_context:=private.fiscal_purchase_correction_validate(p_purchase_id,v_purchase.branch_id,v_purchase.invoice_number,v_original_created_at,v_original_entry_date,v_fiscal_purchase_scope);'||chr(10)||'  '||source_marker);
 d:=replace(d,success,'PERFORM private.fiscal_purchase_correction_touch(p_purchase_id,v_replacement_id,v_purchase.branch_id,v_fiscal_purchase_context);'||chr(10)||'  '||success);
 EXECUTE d;
END $bind$;
COMMIT;
