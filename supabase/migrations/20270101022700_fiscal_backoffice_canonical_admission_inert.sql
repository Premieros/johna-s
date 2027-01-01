-- Inert post-receipt admission for remaining unbound canonical backoffice
-- endpoints. Ordinary non-receipt behavior and existing authorization stay intact.
BEGIN;
CREATE FUNCTION private.fiscal_refuse_unbound_backoffice_branch(p_branch uuid,p_permission text)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid;
BEGIN
 IF p_branch IS NULL OR auth.uid() IS NULL OR NOT (CASE WHEN p_permission='__opening__' THEN (public.is_pos_admin() OR public.can_permission('accounts.manage')) ELSE public.can_permission(p_permission) END) OR NOT public.user_may_access_branch(p_branch) THEN RETURN; END IF;
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 PERFORM private.fiscal_refuse_unbound_stage_after_receipt(v_org,p_branch);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_refuse_unbound_backoffice_branch(uuid,text) FROM PUBLIC,anon,authenticated,service_role;

-- Preserve the approved receipt-bearing transfer dispatch. If neither exact
-- stage is enabled, do not allow canonical legacy approval for either scope.
DO $transfer$
DECLARE d text;anchor constant text:=$m$IF NOT ((private.fiscal_stage_ready(v_org) IS TRUE AND private.fiscal_any_transfer_approval_ready(v_org) IS TRUE)
 OR (private.fiscal_stage_ready(v_dest_org) IS TRUE AND private.fiscal_any_transfer_approval_ready(v_dest_org) IS TRUE)) THEN RETURN NULL; END IF;$m$;
 repl text;
BEGIN
 d:=pg_get_functiondef('private.fiscal_product_transfer_enter(uuid)'::regprocedure);
 IF cardinality(string_to_array(d,anchor))<>2 THEN RAISE EXCEPTION 'FISCAL_TRANSFER_ADMISSION_SOURCE_DRIFT'; END IF;
 repl:=replace(anchor,'RETURN NULL;', $m$
 IF auth.uid() IS NOT NULL AND (public.is_pos_admin() OR public.can_permission('inventory.transfer.approve'))
 AND public.user_may_access_branch(h.branch_id) AND public.user_may_access_branch(COALESCE(h.to_branch_id,h.branch_id))
 AND h.status='pending' THEN
  IF h.branch_id<=COALESCE(h.to_branch_id,h.branch_id) THEN
   PERFORM private.fiscal_refuse_unbound_stage_after_receipt(v_org,h.branch_id);
   IF h.branch_id IS DISTINCT FROM COALESCE(h.to_branch_id,h.branch_id) THEN
    PERFORM private.fiscal_refuse_unbound_stage_after_receipt(v_dest_org,h.to_branch_id);
   END IF;
  ELSE
   PERFORM private.fiscal_refuse_unbound_stage_after_receipt(v_dest_org,h.to_branch_id);
   PERFORM private.fiscal_refuse_unbound_stage_after_receipt(v_org,h.branch_id);
  END IF;
 END IF;
 RETURN NULL;$m$);
 EXECUTE replace(d,anchor,repl);
END $transfer$;

-- Offline replay can acknowledge an existing committed operation but new
-- checkout cannot promote an unbound originating event into a different date.
CREATE FUNCTION private.fiscal_refuse_offline_new_sale(p_branch uuid,p_invoice text)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid;
BEGIN
 IF p_invoice IS NULL OR p_invoice NOT LIKE 'INV-OFF-%' OR auth.uid() IS NULL OR
 NOT public.can_permission('pos.payment.take') OR NOT public.user_may_access_branch(p_branch) THEN RETURN; END IF;
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 IF v_org IS NULL THEN RETURN; END IF;
 -- Use the same registry serialization as the receipt-creating path.
 PERFORM 1 FROM private.fiscal_period_registry WHERE branch_id=p_branch AND organization_id=v_org FOR UPDATE;
 IF EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=v_org)
 THEN RAISE EXCEPTION 'FISCAL_OFFLINE_ORIGINAL_DATE_REQUIRED'; END IF;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_refuse_offline_new_sale(uuid,text) FROM PUBLIC,anon,authenticated,service_role;
DO $offline$
DECLARE d text;s text;marker text;
BEGIN
 FOR s,marker IN SELECT * FROM (VALUES
 ('public.process_sale(text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,numeric,text,text,jsonb,uuid,text,uuid,uuid,integer)',
 E'IF NOT public.user_may_access_branch(p_branch_id) THEN\n    RETURN jsonb_build_object(''success'', false, ''error'', ''BRANCH_MISMATCH'');\n  END IF;'),
 ('public.process_sale_split(text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,jsonb,text,jsonb,uuid,text,uuid,uuid,integer)',
 E'IF NOT public.user_may_access_branch(p_branch_id) THEN\n      RETURN jsonb_build_object(''success'',false,''error'',''BRANCH_MISMATCH'');\n    END IF;')
 ) a(s,m) LOOP
  d:=pg_get_functiondef(s::regprocedure);
  IF cardinality(string_to_array(d,marker))<>2 OR position('p_invoice_number' IN d)=0 THEN RAISE EXCEPTION 'FISCAL_OFFLINE_ADMISSION_SOURCE_DRIFT: %',s; END IF;
  EXECUTE replace(d,marker,marker||chr(10)||'  BEGIN PERFORM private.fiscal_refuse_offline_new_sale(p_branch_id,p_invoice_number); EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object(''success'',false,''error'',SQLERRM); END;');
 END LOOP;
END $offline$;

-- These exact canonical source paths lack complete opening/receipt provenance.
-- Before business-row locks, an authorized recorded receipt branch refuses
-- rather than accepting old/new ambiguous mutations. No permission widened.
DO $backoffice$
DECLARE i record;d text;body text;marker constant text:=E'\nBEGIN\n';code text;
BEGIN
 FOR i IN SELECT * FROM (VALUES
 ('public.adjust_raw_stock(uuid,uuid,numeric,text)','p_branch_id','inventory.adjust'),
 ('public.adjust_stock(uuid,numeric,text)','(SELECT branch_id FROM public.inventory WHERE id=p_inventory_id)','inventory.adjust'),
 ('public.create_waste_entry(uuid,uuid,text,numeric,numeric,text,uuid,uuid,uuid,uuid,uuid)','p_branch_id','waste.create'),
 ('public.approve_waste(uuid,boolean,text)','(SELECT branch_id FROM public.waste_entries WHERE id=p_waste_id)','waste.approve'),
 ('public.receive_purchase_order(uuid,jsonb)','(SELECT branch_id FROM public.purchases WHERE id=p_purchase_id)','purchases.manage'),
 ('public.create_purchase_order(uuid,uuid,uuid,text,text,jsonb,uuid)','p_branch_id','purchases.manage'),
 ('public.update_purchase_order_status(uuid,text)','(SELECT branch_id FROM public.purchases WHERE id=p_purchase_id)','purchases.manage'),
 ('public.delete_purchase_invoice(uuid)','(SELECT branch_id FROM public.purchases WHERE id=p_purchase_id)','purchases.delete'),
 ('public.add_inventory_batch(uuid,uuid,uuid,numeric,numeric,text,date,date,text,text)','p_branch_id','inventory.adjust'),
 ('public.post_manual_journal(uuid,text,jsonb)','p_branch_id','accounting.journal.post'),
 ('public.create_bank_reconciliation(uuid,uuid,date,numeric)','p_branch_id','accounting.reconciliation.manage'),
 ('public.add_statement_line(uuid,date,text,numeric,text)','(SELECT branch_id FROM public.bank_reconciliations WHERE id=p_reconciliation_id)','accounting.reconciliation.manage'),
 ('public.match_bank_line(uuid,uuid)','(SELECT r.branch_id FROM public.bank_statement_lines l JOIN public.bank_reconciliations r ON r.id=l.reconciliation_id WHERE l.id=p_line_id)','accounting.reconciliation.manage'),
 ('public.complete_bank_reconciliation(uuid)','(SELECT branch_id FROM public.bank_reconciliations WHERE id=p_reconciliation_id)','accounting.reconciliation.manage'),
 ('public.set_supplier_opening_balance(uuid,uuid,numeric,date,text)','p_branch_id','suppliers.opening_balance.manage'),
 ('public.seed_opening_balances(uuid)','p_branch_id','__opening__'),
 ('public.create_production_order(uuid,uuid,uuid,numeric,text,date,text)','p_branch_id','production.manage'),
 ('public.start_production_order(uuid)','(SELECT branch_id FROM public.production_orders WHERE id=p_order_id)','production.manage'),
 ('public.complete_production_order(uuid,jsonb)','(SELECT branch_id FROM public.production_orders WHERE id=p_order_id)','production.manage'),
 ('public.cancel_production_order(uuid,text)','(SELECT branch_id FROM public.production_orders WHERE id=p_order_id)','production.manage')
 ) a(sig,scope,permission) LOOP
  SELECT pg_get_functiondef(p.oid),p.prosrc INTO d,body FROM pg_proc p WHERE p.oid=i.sig::regprocedure AND p.prosecdef;
  IF NOT FOUND OR cardinality(string_to_array(body,marker))<>2 OR position((CASE WHEN i.permission='__opening__' THEN quote_literal('accounts.manage') ELSE quote_literal(i.permission) END) IN body)=0
  THEN RAISE EXCEPTION 'FISCAL_BACKOFFICE_SOURCE_DRIFT: %',i.sig; END IF;
  code:=' PERFORM private.fiscal_refuse_unbound_backoffice_branch('||i.scope||','||quote_literal(i.permission)||');'||chr(10);
  EXECUTE replace(d,marker,marker||code);
 END LOOP;
END $backoffice$;
COMMIT;
