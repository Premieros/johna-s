-- A later exact targeted supplier settlement does not replace the original
-- credit purchase AP funding. No allocation replay, unapply or managed guess.
BEGIN;
CREATE FUNCTION private.fiscal_late_targeted_supplier_settlement(b private.fiscal_owner_program_balance_bundle,e private.fiscal_late_existing_event)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE p public.purchases%ROWTYPE;a public.supplier_payment_allocations%ROWTYPE;s public.supplier_payments%ROWTYPE;k private.fiscal_late_party_obligation_pin%ROWTYPE;ae private.fiscal_late_existing_event%ROWTYPE;se private.fiscal_late_existing_event%ROWTYPE;j private.fiscal_late_existing_core_pin%ROWTYPE;ap uuid;line_id bigint;total numeric:=0;refs jsonb:='[]';payments uuid[]:=ARRAY[]::uuid[];
BEGIN
 IF b.owner_id IS DISTINCT FROM auth.uid() OR NOT private.fiscal_stage_owner(b.organization_id) OR e.observation_id IS DISTINCT FROM b.observation_id OR e.source_kind<>'purchase' OR e.source_role<>'document' OR e.recognition_status<>'recognized_lifecycle' OR e.effective_date IS NULL THEN RETURN NULL;END IF;
 SELECT * INTO p FROM public.purchases WHERE id::text=e.source_id AND branch_id=e.branch_id;
 IF NOT FOUND OR md5(to_jsonb(p)::text) IS DISTINCT FROM e.source_digest OR p.status<>'completed' OR p.payment_method<>'credit' OR p.total<=0 OR p.total IS DISTINCT FROM p.subtotal OR COALESCE(p.tax_amount,0)<>0 OR COALESCE(p.discount_amount,0)<>0 OR COALESCE(p.returned_amount,0)<>0 OR p.paid_amount IS NULL OR p.paid_amount<=0 OR p.paid_amount>p.total OR EXISTS(SELECT 1 FROM public.purchase_receipts x WHERE x.purchase_id=p.id) THEN RETURN NULL;END IF;
 SELECT * INTO k FROM private.fiscal_late_party_obligation_pin WHERE projection_id=b.party_id AND branch_id=p.branch_id AND party_kind='supplier' AND party_id=p.supplier_id AND status='recorded_book_reconciled';
 IF NOT FOUND OR k.recorded_current_document_debt IS DISTINCT FROM k.recorded_current_gl OR (SELECT count(*) FROM jsonb_array_elements(k.source_manifest->'document_sources')x WHERE x->>0='purchase' AND x->>1=p.id::text AND x->>2=e.source_digest)<>1 THEN RETURN NULL;END IF;
 SELECT account_id INTO ap FROM public.account_mappings WHERE branch_id=p.branch_id AND semantic_key='ap';IF ap IS NULL THEN RETURN NULL;END IF;
 FOR a IN SELECT * FROM public.supplier_payment_allocations WHERE purchase_id=p.id ORDER BY id LOOP
  IF a.branch_id IS DISTINCT FROM p.branch_id OR a.supplier_id IS DISTINCT FROM p.supplier_id OR a.target_type<>'purchase' OR a.opening_balance_id IS NOT NULL OR a.event_type<>'apply' OR a.reverses_allocation_id IS NOT NULL OR a.amount<=0 OR a.created_at<p.created_at OR a.created_by IS NULL OR EXISTS(SELECT 1 FROM public.supplier_payment_allocations x WHERE x.reverses_allocation_id=a.id) OR (SELECT count(*) FROM public.supplier_payment_allocations x WHERE x.supplier_payment_id=a.supplier_payment_id)<>1 THEN RETURN NULL;END IF;
  SELECT * INTO s FROM public.supplier_payments WHERE id=a.supplier_payment_id AND branch_id=p.branch_id AND supplier_id=p.supplier_id;
  IF NOT FOUND OR s.purchase_id IS DISTINCT FROM p.id OR s.amount IS DISTINCT FROM a.amount OR s.payment_method<>'cash' OR s.created_at IS DISTINCT FROM a.created_at OR s.created_by IS DISTINCT FROM a.created_by OR s.treasury_transaction_id IS NULL THEN RETURN NULL;END IF;
  SELECT * INTO ae FROM private.fiscal_late_existing_event WHERE observation_id=b.observation_id AND branch_id=p.branch_id AND source_kind='supplier_payment_allocation' AND source_role='apply' AND source_id=a.id::text;
  SELECT * INTO se FROM private.fiscal_late_existing_event WHERE observation_id=b.observation_id AND branch_id=p.branch_id AND source_kind='supplier_payment' AND source_role='document' AND source_id=s.id::text;
  IF ae.recognition_status IS DISTINCT FROM 'recognized_lifecycle' OR se.recognition_status IS DISTINCT FROM 'recognized_lifecycle' OR ae.effective_date IS NULL OR ae.effective_date IS DISTINCT FROM se.effective_date OR ae.effective_date<e.effective_date OR ae.event_at IS DISTINCT FROM a.created_at OR se.event_at IS DISTINCT FROM s.created_at OR ae.source_digest IS DISTINCT FROM md5(to_jsonb(a)::text) OR se.source_digest IS DISTINCT FROM md5(to_jsonb(s)::text) THEN RETURN NULL;END IF;
  IF (SELECT count(*) FROM jsonb_array_elements(k.source_manifest->'allocation_sources')x WHERE x->>0=a.id::text AND x->>1=ae.source_digest)<>1 OR (SELECT count(*) FROM jsonb_array_elements(k.source_manifest->'payment_sources')x WHERE x->>0=s.id::text AND x->>1=se.source_digest)<>1 THEN RETURN NULL;END IF;
  SELECT pin.* INTO j FROM private.fiscal_late_existing_core_pin pin JOIN public.journal_entries q ON q.id::text=pin.source_id WHERE pin.projection_id=b.core_id AND pin.branch_id=p.branch_id AND pin.source_kind='journal' AND pin.effective_date=se.effective_date AND pin.proof_status='verified_journal' AND q.reference_type='supplier_payment' AND q.reference_id=s.id AND q.branch_id=p.branch_id;
  IF NOT FOUND OR (SELECT count(*) FROM public.journal_entries q WHERE q.reference_type='supplier_payment' AND q.reference_id=s.id)<>1 OR NOT EXISTS(SELECT 1 FROM public.journal_entries q WHERE q.id::text=j.source_id AND md5(jsonb_build_array(to_jsonb(q),(SELECT coalesce(jsonb_agg(to_jsonb(lx) ORDER BY lx.id),'[]'::jsonb) FROM public.journal_entry_lines lx WHERE lx.journal_entry_id=q.id))::text)=j.source_digest) THEN RETURN NULL;END IF;
  SELECT l.id INTO line_id FROM public.journal_entry_lines l WHERE l.journal_entry_id::text=j.source_id AND l.account_id=ap AND l.supplier_id=s.supplier_id AND l.debit=s.amount AND l.credit=0;
  IF NOT FOUND OR (SELECT count(*) FROM public.journal_entry_lines l WHERE l.journal_entry_id::text=j.source_id AND l.account_id=ap)<>1 OR (SELECT count(*) FROM jsonb_array_elements(k.source_manifest->'journal_sources')x WHERE x->>0=j.source_id AND x->>1=line_id::text AND x->>2=j.source_digest AND x->>3='new_verified_movement')<>1 THEN RETURN NULL;END IF;
  payments:=array_append(payments,s.id);total:=total+a.amount;refs:=refs||jsonb_build_array(jsonb_build_array(a.id,ae.source_digest,s.id,se.source_digest,j.pin_digest));
 END LOOP;
 IF jsonb_array_length(refs)=0 OR total IS DISTINCT FROM p.paid_amount OR EXISTS(SELECT 1 FROM public.supplier_payments x WHERE x.purchase_id=p.id AND NOT(x.id=ANY(payments))) THEN RETURN NULL;END IF;
 RETURN jsonb_build_object('targeted_ap_settlement_only',true,'original_ap_funding_total',p.total,'recorded_targeted_later_settlements',total,'recorded_document_outstanding',p.total-total,'party_pin',k.pin_digest,'settlement_group_digest',md5(refs::text),'original_purchase_digest',e.source_digest,'cash_funding_reclassified',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_targeted_supplier_settlement(private.fiscal_owner_program_balance_bundle,private.fiscal_late_existing_event) FROM PUBLIC,anon,authenticated,service_role;
DO $patch$
DECLARE f regprocedure:='private.fiscal_late_direct_purchase_effect(private.fiscal_owner_program_balance_bundle,private.fiscal_late_existing_event)'::regprocedure;d text;src text;before text;after text;
BEGIN
 SELECT prosrc,pg_get_functiondef(oid) INTO src,d FROM pg_proc WHERE oid=f;
 IF md5(src)<>'b31343f07667ca734a42bddf717967e4' THEN RAISE EXCEPTION 'Original direct purchase source changed';END IF;
 before:='source_n int;';after:='source_n int;settlement_proof jsonb;';
 IF (length(d)-length(replace(d,before,'')))/length(before)<>1 THEN RAISE EXCEPTION 'Declaration marker mismatch';END IF;d:=replace(d,before,after);
 before:=$a$p.paid_amount IS DISTINCT FROM (CASE WHEN p.payment_method='cash' THEN p.total ELSE 0 END)$a$;
 after:=$a$(p.paid_amount IS NULL OR p.paid_amount<0 OR p.paid_amount>p.total OR (p.payment_method='cash' AND p.paid_amount IS DISTINCT FROM p.total))$a$;
 IF (length(d)-length(replace(d,before,'')))/length(before)<>1 THEN RAISE EXCEPTION 'Funding marker mismatch';END IF;d:=replace(d,before,after);
 before:=$a$OR EXISTS(SELECT 1 FROM public.supplier_payment_allocations x WHERE x.purchase_id=p.id)$a$;
 after:=$a$OR ((p.payment_method='cash' OR p.paid_amount=0) AND EXISTS(SELECT 1 FROM public.supplier_payment_allocations x WHERE x.purchase_id=p.id))$a$;
 IF (length(d)-length(replace(d,before,'')))/length(before)<>1 THEN RAISE EXCEPTION 'Allocation marker mismatch';END IF;d:=replace(d,before,after);
 before:=' FOR i IN SELECT * FROM public.purchase_items WHERE purchase_id=p.id ORDER BY id LOOP';
 after:=$a$ IF p.payment_method='credit' AND p.paid_amount>0 THEN settlement_proof:=private.fiscal_late_targeted_supplier_settlement(b,e);IF settlement_proof IS NULL THEN RETURN NULL;END IF;END IF;
 FOR i IN SELECT * FROM public.purchase_items WHERE purchase_id=p.id ORDER BY id LOOP$a$;
 IF (length(d)-length(replace(d,before,'')))/length(before)<>1 THEN RAISE EXCEPTION 'Item marker mismatch';END IF;d:=replace(d,before,after);
 before:=$a$'recorded_funding_total',p.total,'recorded_effects_only',true);$a$;
 after:=$a$'recorded_funding_total',p.total,'recorded_effects_only',true)||CASE WHEN settlement_proof IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('targeted_settlement_proof',settlement_proof,'recorded_targeted_later_settlements',p.paid_amount,'recorded_document_outstanding',p.total-p.paid_amount,'original_ap_funding_total',p.total,'cash_funding_reclassified',false) END;$a$;
 IF (length(d)-length(replace(d,before,'')))/length(before)<>1 THEN RAISE EXCEPTION 'Proof marker mismatch';END IF;d:=replace(d,before,after);
 EXECUTE d;
END $patch$;
COMMIT;
