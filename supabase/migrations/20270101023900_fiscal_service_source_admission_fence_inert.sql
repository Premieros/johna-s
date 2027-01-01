-- Receipt-era service-role direct/source-write fence. This deliberately does
-- not pretend that an unbound background RPC is a dated admitted writer.
-- Existing no-receipt service operations remain unchanged. The trusted
-- database migration owner and independently committed private scheduler
-- are not converted into application identities by this guard.
BEGIN;
CREATE FUNCTION private.fiscal_service_source_coordinates(p_kind text,p_row jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE b uuid;d uuid;o uuid;parent uuid;f uuid;t uuid;v_branches uuid[]:=ARRAY[]::uuid[];v_orgs uuid[]:=ARRAY[]::uuid[];unknown boolean:=false;
BEGIN
 IF p_row IS NULL THEN RETURN jsonb_build_object('branches','[]'::jsonb,'organizations','[]'::jsonb,'unknown',false); END IF;
 IF p_kind IN('branch','treasury_account','treasury','transfer_header') THEN
  b:=NULLIF(p_row->>'branch_id','')::uuid;
  o:=NULLIF(p_row->>'organization_id','')::uuid;
  IF b IS NOT NULL THEN v_branches:=array_append(v_branches,b); END IF;
  IF o IS NOT NULL THEN v_orgs:=array_append(v_orgs,o); END IF;
  IF p_kind='transfer_header' THEN
   d:=NULLIF(p_row->>'to_branch_id','')::uuid;
   IF d IS NOT NULL THEN v_branches:=array_append(v_branches,d); END IF;
  END IF;
 ELSE
  CASE p_kind
   WHEN 'sale' THEN parent:=NULLIF(p_row->>'sale_id','')::uuid;SELECT branch_id INTO b FROM public.sales WHERE id=parent;
   WHEN 'purchase' THEN parent:=NULLIF(p_row->>'purchase_id','')::uuid;SELECT branch_id INTO b FROM public.purchases WHERE id=parent;
   WHEN 'shift' THEN parent:=NULLIF(p_row->>'shift_id','')::uuid;SELECT branch_id INTO b FROM public.shifts WHERE id=parent;
   WHEN 'order' THEN parent:=NULLIF(p_row->>'order_id','')::uuid;SELECT branch_id INTO b FROM public.orders WHERE id=parent;
   WHEN 'transfer' THEN parent:=NULLIF(p_row->>'transfer_id','')::uuid;SELECT branch_id,COALESCE(to_branch_id,branch_id),from_warehouse_id,to_warehouse_id INTO b,d,f,t FROM public.warehouse_transfers WHERE id=parent;
   WHEN 'stock_count' THEN parent:=NULLIF(p_row->>'stock_count_id','')::uuid;SELECT branch_id INTO b FROM public.stock_counts WHERE id=parent;
   WHEN 'journal' THEN parent:=NULLIF(p_row->>'journal_entry_id','')::uuid;SELECT branch_id INTO b FROM public.journal_entries WHERE id=parent;
   WHEN 'bank_reconciliation' THEN parent:=NULLIF(p_row->>'reconciliation_id','')::uuid;SELECT branch_id INTO b FROM public.bank_reconciliations WHERE id=parent;
   WHEN 'purchase_request' THEN parent:=NULLIF(p_row->>'request_id','')::uuid;SELECT branch_id INTO b FROM public.purchase_requests WHERE id=parent;
   WHEN 'purchase_receipt' THEN parent:=NULLIF(p_row->>'receipt_id','')::uuid;SELECT branch_id INTO b FROM public.purchase_receipts WHERE id=parent;
   WHEN 'rfq' THEN parent:=NULLIF(p_row->>'rfq_id','')::uuid;SELECT branch_id INTO b FROM public.rfqs WHERE id=parent;
   WHEN 'quotation' THEN parent:=NULLIF(p_row->>'quotation_id','')::uuid;SELECT branch_id INTO b FROM public.supplier_quotations WHERE id=parent;
   ELSE unknown:=true;
  END CASE;
  IF b IS NOT NULL THEN v_branches:=array_append(v_branches,b); END IF;
  IF d IS NOT NULL THEN v_branches:=array_append(v_branches,d); END IF;
 END IF;
 IF p_kind IN('transfer_header','transfer') THEN
  IF p_kind='transfer_header' THEN f:=NULLIF(p_row->>'from_warehouse_id','')::uuid;t:=NULLIF(p_row->>'to_warehouse_id','')::uuid; END IF;
  v_branches:=v_branches||ARRAY(SELECT DISTINCT w.branch_id FROM public.warehouses w WHERE w.id=ANY(ARRAY[f,t]) AND w.branch_id IS NOT NULL);
  IF f IS NULL OR t IS NULL OR (SELECT count(*) FROM public.warehouses WHERE id=ANY(ARRAY[f,t]))<>2 THEN unknown:=true; END IF;
 END IF;
 IF p_kind='treasury' THEN
  f:=NULLIF(p_row->>'from_account_id','')::uuid;t:=NULLIF(p_row->>'to_account_id','')::uuid;
  v_branches:=v_branches||ARRAY(SELECT DISTINCT x FROM (
   SELECT NULLIF(p_row->>'from_branch_id','')::uuid x UNION SELECT NULLIF(p_row->>'to_branch_id','')::uuid
   UNION SELECT branch_id FROM public.treasury_accounts WHERE id=ANY(ARRAY[f,t])) q WHERE x IS NOT NULL);
  v_orgs:=v_orgs||ARRAY(SELECT DISTINCT organization_id FROM public.treasury_accounts WHERE id=ANY(ARRAY[f,t]) AND organization_id IS NOT NULL);
  IF f IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.treasury_accounts WHERE id=f)
  OR t IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.treasury_accounts WHERE id=t) THEN unknown:=true; END IF;
 END IF;
 IF EXISTS(SELECT 1 FROM unnest(v_branches) x WHERE NOT EXISTS(SELECT 1 FROM public.branches b2 WHERE b2.id=x)) THEN unknown:=true; END IF;
 v_orgs:=v_orgs||ARRAY(SELECT DISTINCT organization_id FROM public.branches WHERE id=ANY(v_branches) AND organization_id IS NOT NULL);
 IF cardinality(v_orgs)=0 THEN unknown:=true; END IF;
 RETURN jsonb_build_object('branches',to_jsonb(v_branches),'organizations',to_jsonb(v_orgs),'unknown',unknown);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_service_source_coordinates(text,jsonb) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.fiscal_service_source_write_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE before_scope jsonb;after_scope jsonb;v_org uuid;v_role text:=COALESCE(current_setting('role',true),'');
BEGIN
 -- SECURITY DEFINER cannot disguise the original SET ROLE API identity.
 IF v_role<>'service_role' AND session_user::text<>'service_role' THEN
  IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
 END IF;
 before_scope:=private.fiscal_service_source_coordinates(TG_ARGV[0],CASE WHEN TG_OP='INSERT' THEN NULL ELSE to_jsonb(OLD) END);
 after_scope:=private.fiscal_service_source_coordinates(TG_ARGV[0],CASE WHEN TG_OP='DELETE' THEN NULL ELSE to_jsonb(NEW) END);
 IF (COALESCE((before_scope->>'unknown')::boolean,false) OR COALESCE((after_scope->>'unknown')::boolean,false))
 AND EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt)
 THEN RAISE EXCEPTION 'FISCAL_SERVICE_SOURCE_SCOPE_UNVERIFIED'; END IF;
 FOR v_org IN SELECT DISTINCT x::uuid FROM jsonb_array_elements_text((before_scope->'organizations')||(after_scope->'organizations')) x ORDER BY x::uuid LOOP
  PERFORM 1 FROM public.organizations WHERE id=v_org FOR KEY SHARE NOWAIT;
  IF EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=v_org)
  THEN RAISE EXCEPTION 'FISCAL_SERVICE_WRITE_REQUIRES_DATED_RPC'; END IF;
 END LOOP;
 IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
EXCEPTION WHEN lock_not_available THEN RAISE EXCEPTION 'FISCAL_SERVICE_SOURCE_SCOPE_BUSY';
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_service_source_write_guard() FROM PUBLIC,anon,authenticated,service_role;
DO $guard$
DECLARE x record;
BEGIN
 FOR x IN SELECT * FROM private.fiscal_direct_rls_coverage ORDER BY table_name LOOP
  EXECUTE format('CREATE TRIGGER fiscal_service_source_write_guard BEFORE INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION private.fiscal_service_source_write_guard(%L)',x.table_name,x.scope_kind);
 END LOOP;
END $guard$;
COMMIT;
