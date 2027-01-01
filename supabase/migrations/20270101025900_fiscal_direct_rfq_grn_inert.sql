-- Bounded direct RFQ (no historical request), ready products, credit PO,
-- partial/full same-business-date canonical GRNs. Independent hard-false gate.
BEGIN;
DO $prior$
BEGIN
 IF NOT private.procurement_quote_order_sources_current() THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_PRIOR_SOURCE_DRIFT'; END IF;
END $prior$;
CREATE FUNCTION private.fiscal_procurement_rfq_ready(p_org uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$;
CREATE TABLE private.fiscal_procurement_rfq_admission(
 operation_id uuid PRIMARY KEY,backend_pid integer NOT NULL,transaction_id text NOT NULL,actor_id uuid NOT NULL,
 branch_id uuid NOT NULL,document_id uuid,action text NOT NULL);
CREATE TABLE private.fiscal_procurement_rfq_operation(
 operation_id uuid PRIMARY KEY,receipt_id uuid NOT NULL REFERENCES private.fiscal_prospective_receipt(id),
 organization_id uuid NOT NULL REFERENCES public.organizations(id),branch_id uuid NOT NULL REFERENCES public.branches(id),
 rfq_id uuid NOT NULL REFERENCES public.rfqs(id),document_id uuid,actor_id uuid NOT NULL REFERENCES public.users(id),
 work_date date NOT NULL,window_start timestamptz NOT NULL,window_end timestamptz NOT NULL,
 action text NOT NULL,request jsonb NOT NULL,before_digest text,after_digest text NOT NULL,result jsonb NOT NULL,
 committed_revision bigint NOT NULL,
 CHECK(window_start<window_end),CHECK((action='create_rfq')=(before_digest IS NULL)),UNIQUE(rfq_id,committed_revision)
);
CREATE TABLE private.fiscal_procurement_grn_proof(
 operation_id uuid PRIMARY KEY REFERENCES private.fiscal_procurement_rfq_operation(operation_id),
 receipt_id uuid NOT NULL REFERENCES private.fiscal_prospective_receipt(id),
 grn_id uuid NOT NULL UNIQUE REFERENCES public.purchase_receipts(id),purchase_id uuid NOT NULL REFERENCES public.purchases(id),
 branch_id uuid NOT NULL REFERENCES public.branches(id),warehouse_id uuid NOT NULL REFERENCES public.warehouses(id),
 work_date date NOT NULL,window_start timestamptz NOT NULL,window_end timestamptz NOT NULL,
 receipt_digest text NOT NULL,receipt_lines_digest text NOT NULL,stock_proof jsonb NOT NULL,
 fully_received boolean NOT NULL,invoice_total numeric NOT NULL,receipt_total numeric NOT NULL,
 journal_id uuid UNIQUE REFERENCES public.journal_entries(id),journal_digest text,journal_lines_digest text,
 CHECK(window_start<window_end),CHECK(receipt_total>0 AND invoice_total>=receipt_total),
 CHECK((fully_received AND journal_id IS NOT NULL AND journal_digest IS NOT NULL AND journal_lines_digest IS NOT NULL) OR
 (NOT fully_received AND journal_id IS NULL AND journal_digest IS NULL AND journal_lines_digest IS NULL))
);
ALTER TABLE private.fiscal_procurement_rfq_admission ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.fiscal_procurement_rfq_operation ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.fiscal_procurement_grn_proof ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_procurement_rfq_admission,private.fiscal_procurement_rfq_operation,private.fiscal_procurement_grn_proof FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_procurement_rfq_operation_immutable BEFORE UPDATE OR DELETE ON private.fiscal_procurement_rfq_operation FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE TRIGGER fiscal_procurement_grn_proof_immutable BEFORE UPDATE OR DELETE ON private.fiscal_procurement_grn_proof FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

CREATE FUNCTION private.fiscal_procurement_rfq_permission(p_action text)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT auth.uid() IS NOT NULL AND CASE WHEN p_action='receive_po' THEN public.can_permission('procurement.receive') OR public.can_permission('purchases.manage')
 WHEN p_action='create_request' THEN public.can_permission('procurement.request.create')
 WHEN p_action IN('create_rfq','send_rfq','cancel_rfq','record_quote','select_quote','create_po','submit_po','approve_po','cancel_po','update_request','unbound_rfq','unbound_po') THEN public.can_permission('purchases.manage')
 ELSE false END
$$;
CREATE FUNCTION private.fiscal_procurement_rfq_marker(p_action text,p_branch uuid,p_doc uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT EXISTS(SELECT 1 FROM private.fiscal_procurement_rfq_admission a WHERE a.backend_pid=pg_backend_pid() AND a.transaction_id=pg_current_xact_id()::text
 AND a.actor_id=auth.uid() AND a.branch_id=p_branch AND a.document_id IS NOT DISTINCT FROM p_doc AND a.action=p_action)
$$;
CREATE FUNCTION private.fiscal_procurement_rfq_guard(p_action text,p_branch uuid,p_doc uuid)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE org uuid;
BEGIN
 IF p_branch IS NULL OR NOT private.fiscal_procurement_rfq_permission(p_action) OR NOT public.user_may_access_branch(p_branch) THEN RETURN; END IF;
 SELECT organization_id INTO org FROM public.branches WHERE id=p_branch AND is_active;
 IF private.fiscal_procurement_rfq_marker(p_action,p_branch,p_doc) THEN RETURN; END IF;
 PERFORM private.fiscal_refuse_unbound_stage_after_receipt(org,p_branch);
END; $$;
CREATE FUNCTION private.fiscal_procurement_rfq_scope(p_action text,p_branch uuid,p_doc uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE b uuid;root uuid;
BEGIN
 CASE WHEN p_action='create_rfq' THEN b:=p_branch;
 WHEN p_action IN('send_rfq','cancel_rfq','record_quote') THEN SELECT branch_id,id INTO b,root FROM public.rfqs WHERE id=p_doc;
 WHEN p_action IN('select_quote','create_po') THEN SELECT branch_id,rfq_id INTO b,root FROM public.supplier_quotations WHERE id=p_doc;
 WHEN p_action IN('submit_po','approve_po','cancel_po','receive_po') THEN
 SELECT p.branch_id,q.rfq_id INTO b,root FROM public.purchases p LEFT JOIN private.procurement_quote_order_link l ON l.purchase_id=p.id AND l.branch_id=p.branch_id
 LEFT JOIN public.supplier_quotations q ON q.id=l.quotation_id AND q.branch_id=p.branch_id WHERE p.id=p_doc;
 ELSE RETURN NULL; END CASE;
 IF b IS NULL THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('branch',b,'rfq',root);
END; $$;
-- Whole linked direct-RFQ graph includes all quote and PO/GRN siblings.
-- Historical documents are not treated as a new intent.
CREATE FUNCTION private.fiscal_procurement_rfq_digest(p_branch uuid,p_rfq uuid)
RETURNS text LANGUAGE sql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
 SELECT md5(jsonb_build_object(
 'rfq',to_jsonb(r),
 'items',(SELECT COALESCE(jsonb_agg(to_jsonb(i) ORDER BY i.id),'[]') FROM public.rfq_items i WHERE i.rfq_id=r.id),
 'quotes',(SELECT COALESCE(jsonb_agg(jsonb_build_object('header',to_jsonb(q),'items',(SELECT COALESCE(jsonb_agg(to_jsonb(qi) ORDER BY qi.id),'[]') FROM public.supplier_quotation_items qi WHERE qi.quotation_id=q.id),
 'selection',(SELECT to_jsonb(s) FROM private.procurement_quote_selection_source s WHERE s.quotation_id=q.id),
 'order_link',(SELECT to_jsonb(l) FROM private.procurement_quote_order_link l WHERE l.quotation_id=q.id)) ORDER BY q.id),'[]') FROM public.supplier_quotations q WHERE q.rfq_id=r.id),
 'orders',(SELECT COALESCE(jsonb_agg(jsonb_build_object('header',to_jsonb(p),'items',(SELECT COALESCE(jsonb_agg(to_jsonb(pi) ORDER BY pi.id),'[]') FROM public.purchase_items pi WHERE pi.purchase_id=p.id),
 'receipts',(SELECT COALESCE(jsonb_agg(jsonb_build_object('header',to_jsonb(g),'items',(SELECT COALESCE(jsonb_agg(to_jsonb(gi) ORDER BY gi.id),'[]') FROM public.purchase_receipt_items gi WHERE gi.receipt_id=g.id)) ORDER BY g.id),'[]') FROM public.purchase_receipts g WHERE g.purchase_id=p.id)) ORDER BY p.id),'[]')
 FROM public.purchases p JOIN private.procurement_quote_order_link l ON l.purchase_id=p.id JOIN public.supplier_quotations q ON q.id=l.quotation_id WHERE q.rfq_id=r.id)
 )::text) FROM public.rfqs r WHERE r.id=p_rfq AND r.branch_id=p_branch AND r.request_id IS NULL
$$;
CREATE FUNCTION private.fiscal_procurement_rfq_chain_digest(p_receipt uuid,p_org uuid,p_branch uuid,p_rfq uuid,p_day date)
RETURNS text LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE v_op private.fiscal_procurement_rfq_operation%ROWTYPE;digest text;rev bigint:=0;n integer:=0;
BEGIN
 IF p_rfq IS NULL OR NOT EXISTS(SELECT 1 FROM public.rfqs r WHERE r.id=p_rfq AND r.branch_id=p_branch AND r.request_id IS NULL) THEN RETURN NULL; END IF;
 FOR v_op IN SELECT * FROM private.fiscal_procurement_rfq_operation x WHERE x.rfq_id=p_rfq ORDER BY x.committed_revision LOOP
  n:=n+1;IF n>500 OR v_op.receipt_id<>p_receipt OR v_op.organization_id<>p_org OR v_op.branch_id<>p_branch OR v_op.work_date<>p_day
  OR v_op.committed_revision<=rev OR v_op.before_digest IS DISTINCT FROM digest OR (n=1 AND v_op.action<>'create_rfq') OR (n>1 AND v_op.action='create_rfq')
  THEN RETURN NULL; END IF;
  digest:=v_op.after_digest;rev:=v_op.committed_revision;
 END LOOP;
 IF n=0 OR digest IS DISTINCT FROM private.fiscal_procurement_rfq_digest(p_branch,p_rfq) THEN RETURN NULL; END IF;
 RETURN digest;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_procurement_rfq_ready(uuid),private.fiscal_procurement_rfq_permission(text),private.fiscal_procurement_rfq_marker(text,uuid,uuid),
 private.fiscal_procurement_rfq_guard(text,uuid,uuid),private.fiscal_procurement_rfq_scope(text,uuid,uuid),
 private.fiscal_procurement_rfq_digest(uuid,uuid),private.fiscal_procurement_rfq_chain_digest(uuid,uuid,uuid,uuid,date) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.get_fiscal_procurement_rfq_state(p_action text,p_branch_id uuid,p_document_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE scope jsonb;b uuid;root uuid;r private.fiscal_prospective_receipt%ROWTYPE;day date;digest text;
BEGIN
 IF NOT private.fiscal_procurement_rfq_permission(p_action) THEN RETURN jsonb_build_object('success',false,'error','NOT_ALLOWED'); END IF;
 scope:=private.fiscal_procurement_rfq_scope(p_action,p_branch_id,p_document_id);b:=(scope->>'branch')::uuid;root:=(scope->>'rfq')::uuid;
 IF b IS NULL OR NOT public.user_may_access_branch(b) OR (p_branch_id IS NOT NULL AND p_branch_id<>b) THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
 SELECT * INTO r FROM private.fiscal_report_receipt_for_branch(b);
 IF r.id IS NULL THEN RETURN jsonb_build_object('success',true,'mode','legacy'); END IF;
 IF NOT private.fiscal_report_receipt_scope_valid(b,r.id) OR NOT private.fiscal_stage_ready(r.organization_id) OR NOT private.fiscal_procurement_rfq_ready(r.organization_id) THEN
 RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_PROCUREMENT_RFQ_NOT_READY'); END IF;
 day:=private.fiscal_stage_current_fixed_date(r.organization_id,b);
 IF day IS NULL OR day<=r.through_date OR day IS DISTINCT FROM CURRENT_DATE THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_PROCUREMENT_RFQ_DATE_UNVERIFIED'); END IF;
 IF p_action='create_rfq' THEN
  IF p_document_id IS NOT NULL THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_PROCUREMENT_RFQ_SCOPE_UNSUPPORTED'); END IF;
 ELSE
  digest:=private.fiscal_procurement_rfq_chain_digest(r.id,r.organization_id,b,root,day);
  IF digest IS NULL THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_PROCUREMENT_RFQ_SOURCE_UNVERIFIED'); END IF;
 END IF;
 RETURN jsonb_build_object('success',true,'mode','fiscal','ready',true,'branch_id',b,'business_date',day,'source_digest',digest);
END; $$;
REVOKE ALL ON FUNCTION public.get_fiscal_procurement_rfq_state(text,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_fiscal_procurement_rfq_state(text,uuid,uuid) TO authenticated;

-- Native direct ready-product RFQ lines, exact base UOM, no zero/guess.
CREATE FUNCTION private.fiscal_procurement_rfq_lines_valid(p_branch uuid,p_items jsonb,p_quote boolean)
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE x jsonb;v_product uuid;qty numeric;cost numeric;uname text;n integer;allowed text[];
BEGIN
 IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' THEN RETURN false; END IF;
 n:=jsonb_array_length(p_items); IF n NOT BETWEEN 1 AND 50 THEN RETURN false; END IF;
 allowed:=CASE WHEN p_quote THEN ARRAY['product_id','quantity','unit_cost'] ELSE ARRAY['product_id','quantity','unit_name','notes'] END;
 FOR x IN SELECT value FROM jsonb_array_elements(p_items) LOOP
  IF jsonb_typeof(x) IS DISTINCT FROM 'object' OR EXISTS(SELECT 1 FROM jsonb_object_keys(x) z(k) WHERE NOT z.k=ANY(allowed))
  OR NOT COALESCE(pg_input_is_valid(x->>'product_id','uuid'),false) OR jsonb_typeof(x->'quantity') IS DISTINCT FROM 'number' THEN RETURN false; END IF;
  v_product:=(x->>'product_id')::uuid;qty:=(x->>'quantity')::numeric;
  IF qty<=0 OR qty>1000000 OR qty<>round(qty,4) THEN RETURN false; END IF;
  SELECT u.unit_name INTO uname FROM public.products p JOIN public.product_units u ON u.product_id=p.id AND u.is_base AND u.conversion_factor=1
  WHERE p.id=v_product AND p.branch_id=p_branch AND p.is_active AND p.product_type='ready';
  IF NOT FOUND OR uname IS DISTINCT FROM 'piece' OR (SELECT count(*) FROM public.product_units WHERE product_id=v_product AND is_base)<>1 THEN RETURN false; END IF;
  IF p_quote THEN
   IF jsonb_typeof(x->'unit_cost') IS DISTINCT FROM 'number' THEN RETURN false; END IF;
   cost:=(x->>'unit_cost')::numeric;
   IF cost<=0 OR cost>1000000 OR cost<>round(cost,2) OR qty*cost<>round(qty*cost,2) THEN RETURN false; END IF;
  ELSIF x->>'unit_name' IS DISTINCT FROM uname OR length(COALESCE(x->>'notes',''))>500 THEN RETURN false; END IF;
 END LOOP;
 RETURN (SELECT count(DISTINCT (z->>'product_id')::uuid) FROM jsonb_array_elements(p_items)z)=n;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_procurement_rfq_lines_valid(uuid,jsonb,boolean) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.fiscal_procurement_product_batches_digest(p_product uuid,p_excluded jsonb DEFAULT '[]'::jsonb)
RETURNS text LANGUAGE sql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
 SELECT md5(COALESCE(jsonb_agg(to_jsonb(b) ORDER BY b.id)::text,'[]')) FROM public.inventory_batches b WHERE b.product_id=p_product AND NOT p_excluded ? b.id::text
$$;
CREATE FUNCTION private.fiscal_procurement_grn_hashes(p_grn uuid,p_journal uuid,p_ledger bigint,p_batch uuid,p_stock uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
 SELECT jsonb_build_object('receipt',(SELECT md5(to_jsonb(r)::text) FROM public.purchase_receipts r WHERE r.id=p_grn),
 'receipt_lines',(SELECT md5(jsonb_agg(to_jsonb(i) ORDER BY i.id)::text) FROM public.purchase_receipt_items i WHERE i.receipt_id=p_grn),
 'journal',(SELECT md5(to_jsonb(j)::text) FROM public.journal_entries j WHERE j.id=p_journal),
 'journal_lines',(SELECT md5(jsonb_agg(to_jsonb(l) ORDER BY l.id)::text) FROM public.journal_entry_lines l WHERE l.journal_entry_id=p_journal),
 'ledger',(SELECT md5(to_jsonb(l)::text) FROM public.inventory_ledger l WHERE l.id=p_ledger),
 -- A consumed lot is expected to change quantity; bind its native creation
 -- evidence at receipt and report the immutable movement, not live quantity.
 'batch',(SELECT md5(to_jsonb(b)::text) FROM public.inventory_batches b WHERE b.id=p_batch),
 'transaction',(SELECT md5(to_jsonb(t)::text) FROM public.stock_transactions t WHERE t.id=p_stock))
$$;
REVOKE ALL ON FUNCTION private.fiscal_procurement_product_batches_digest(uuid,jsonb),private.fiscal_procurement_grn_hashes(uuid,uuid,bigint,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.fiscal_procurement_grn_prepare(p_branch uuid,p_purchase uuid,p_items jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE p public.purchases%ROWTYPE;i public.purchase_items%ROWTYPE;x jsonb;pid uuid;qty numeric;prior numeric;basis jsonb:='[]';n integer;cost numeric;
BEGIN
 SELECT * INTO p FROM public.purchases WHERE id=p_purchase AND branch_id=p_branch AND status IN('approved','partial') FOR UPDATE;
 IF NOT FOUND OR p.warehouse_id IS NULL OR p.payment_method<>'credit' OR p.paid_amount<>0 OR p.total<=0 OR p.subtotal<>p.total
 OR p.discount_amount<>0 OR p.tax_amount<>0 OR COALESCE(p.returned_amount,0)<>0
 OR NOT EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=p.warehouse_id AND w.branch_id=p_branch AND w.is_active)
 OR EXISTS(SELECT 1 FROM public.supplier_payments sp WHERE sp.supplier_id=p.supplier_id AND sp.branch_id=p_branch
 AND sp.allocation_mode='managed' AND round(sp.amount-public._supplier_payment_net_allocated(sp.id),2)>0)
 OR EXISTS(SELECT 1 FROM public.journal_entries WHERE reference_type='purchase' AND reference_id=p.id)
 OR EXISTS(SELECT 1 FROM public.treasury_transactions WHERE reference_type='purchase' AND reference_id=p.id)
 OR EXISTS(SELECT 1 FROM public.supplier_payment_allocations WHERE purchase_id=p.id)
 THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_GRN_SOURCE_UNSUPPORTED'; END IF;
 IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_GRN_INPUT_UNSUPPORTED'; END IF;
 n:=jsonb_array_length(p_items);
 IF n NOT BETWEEN 1 AND 50 OR EXISTS(SELECT 1 FROM jsonb_array_elements(p_items) z WHERE jsonb_typeof(z) IS DISTINCT FROM 'object'
 OR (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(z)k) IS DISTINCT FROM ARRAY['purchase_item_id','quantity_received']::text[]
 OR NOT COALESCE(pg_input_is_valid(z->>'purchase_item_id','uuid'),false) OR jsonb_typeof(z->'quantity_received') IS DISTINCT FROM 'number')
 THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_GRN_INPUT_UNSUPPORTED'; END IF;
 IF (SELECT count(DISTINCT (z->>'purchase_item_id')::uuid) FROM jsonb_array_elements(p_items) z)<>n THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_GRN_INPUT_UNSUPPORTED'; END IF;
 PERFORM 1 FROM public.purchase_items WHERE purchase_id=p.id ORDER BY id FOR UPDATE;
 IF (SELECT count(*) FROM public.purchase_items WHERE purchase_id=p.id) NOT BETWEEN 1 AND 50
 OR (SELECT count(DISTINCT product_id) FROM public.purchase_items WHERE purchase_id=p.id)<>(SELECT count(*) FROM public.purchase_items WHERE purchase_id=p.id)
 OR EXISTS(SELECT 1 FROM public.purchase_items h WHERE h.purchase_id=p.id AND (h.raw_material_id IS NOT NULL OR h.product_id IS NULL OR h.quantity<=0 OR h.unit_cost<=0 OR h.total<>h.quantity*h.unit_cost
 OR h.received_quantity<0 OR h.received_quantity>h.quantity
 OR h.received_quantity IS DISTINCT FROM (SELECT COALESCE(sum(gi.quantity_received),0) FROM public.purchase_receipt_items gi JOIN public.purchase_receipts g ON g.id=gi.receipt_id WHERE g.purchase_id=p.id AND gi.purchase_item_id=h.id)
 OR NOT EXISTS(SELECT 1 FROM public.products pp JOIN public.product_units u ON u.product_id=pp.id WHERE pp.id=h.product_id AND pp.branch_id=p_branch AND pp.is_active AND pp.product_type='ready' AND u.is_base AND u.conversion_factor=1 AND u.unit_name=h.unit_name)))
 OR (SELECT sum(total) FROM public.purchase_items WHERE purchase_id=p.id) IS DISTINCT FROM p.total
 THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_GRN_SOURCE_UNSUPPORTED'; END IF;
 FOR x IN SELECT z FROM jsonb_array_elements(p_items) z ORDER BY (z->>'purchase_item_id')::uuid LOOP
  SELECT * INTO i FROM public.purchase_items WHERE id=(x->>'purchase_item_id')::uuid AND purchase_id=p.id;
  qty:=(x->>'quantity_received')::numeric;
  IF NOT FOUND OR qty<=0 OR qty<>round(qty,4) OR qty>i.quantity-i.received_quantity
  THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_GRN_INPUT_UNSUPPORTED'; END IF;
  pid:=i.product_id;cost:=i.unit_cost;
  PERFORM 1 FROM public.products WHERE id=pid AND branch_id=p_branch AND is_active FOR UPDATE;
  IF NOT FOUND OR EXISTS(SELECT 1 FROM public.inventory WHERE product_id=pid AND (branch_id IS DISTINCT FROM p_branch OR quantity<0))
  OR EXISTS(SELECT 1 FROM public.inventory_batches WHERE product_id=pid AND (branch_id IS DISTINCT FROM p_branch OR quantity<0))
  THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_GRN_STOCK_UNVERIFIED'; END IF;
  PERFORM 1 FROM public.inventory WHERE product_id=pid AND branch_id=p_branch ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.inventory_batches WHERE product_id=pid ORDER BY id FOR UPDATE;
  SELECT COALESCE(sum(quantity),0) INTO prior FROM public.inventory WHERE product_id=pid AND warehouse_id=p.warehouse_id AND branch_id=p_branch;
  IF prior IS DISTINCT FROM (SELECT COALESCE(sum(quantity),0) FROM public.inventory_batches WHERE product_id=pid AND warehouse_id=p.warehouse_id AND branch_id=p_branch)
  OR (SELECT count(*) FROM public.inventory_batches WHERE product_id=pid)>500 OR qty*cost<>round(qty*cost,2)
  THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_GRN_STOCK_UNVERIFIED'; END IF;
  basis:=basis||jsonb_build_array(jsonb_build_object('purchase_item',i.id,'product',pid,'quantity',qty,'cost',cost,'ordered',i.quantity,'received',i.received_quantity,'prior_qty',prior,
   'batch_digest',private.fiscal_procurement_product_batches_digest(pid,'[]'),
   'batch_ids',(SELECT COALESCE(jsonb_agg(b.id::text ORDER BY b.id),'[]') FROM public.inventory_batches b WHERE b.product_id=pid AND b.source_id=p.id AND b.source_type='purchase'),
   'ledger_ids',(SELECT COALESCE(jsonb_agg(l.id::text ORDER BY l.id),'[]') FROM public.inventory_ledger l WHERE l.product_id=pid AND l.reference_type='purchase' AND l.reference_id=p.id),
   'stock_ids',(SELECT COALESCE(jsonb_agg(t.id::text ORDER BY t.id),'[]') FROM public.stock_transactions t WHERE t.product_id=pid AND t.reference_type='purchase' AND t.reference_id=p.id)));
 END LOOP;
 RETURN jsonb_build_object('purchase',p.id,'warehouse',p.warehouse_id,'supplier',p.supplier_id,'total',p.total,'items',basis,
 'before_batches',(SELECT count(*) FROM public.inventory_batches WHERE source_type='purchase' AND source_id=p.id),
 'before_ledgers',(SELECT count(*) FROM public.inventory_ledger WHERE reference_type='purchase' AND reference_id=p.id),
 'before_transactions',(SELECT count(*) FROM public.stock_transactions WHERE reference_type='purchase' AND reference_id=p.id));
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_procurement_grn_prepare(uuid,uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.fiscal_procurement_grn_verify(p_branch uuid,p_basis jsonb,p_result jsonb,p_day date,p_start timestamptz,p_end timestamptz)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE p public.purchases%ROWTYPE;g public.purchase_receipts%ROWTYPE;i public.purchase_items%ROWTYPE;line jsonb;pid uuid;qty numeric;cost numeric;prior numeric;
 l public.inventory_ledger%ROWTYPE;b public.inventory_batches%ROWTYPE;t public.stock_transactions%ROWTYPE;
 proof jsonb:='[]';hashes jsonb;jid uuid;journals uuid[];inventory_account uuid;ap_account uuid;total numeric:=0;full_received boolean;amount numeric;
BEGIN
 SELECT * INTO STRICT p FROM public.purchases WHERE id=(p_basis->>'purchase')::uuid AND branch_id=p_branch;
 SELECT * INTO STRICT g FROM public.purchase_receipts WHERE id=(p_result->>'receipt_id')::uuid AND branch_id=p_branch AND purchase_id=p.id;
 IF g.warehouse_id IS DISTINCT FROM p.warehouse_id OR g.received_by IS DISTINCT FROM auth.uid() OR g.receipt_number IS DISTINCT FROM p_result->>'receipt_number'
 OR g.created_at<p_start OR g.created_at>=p_end OR g.received_at<p_start OR g.received_at>=p_end
 OR p.warehouse_id IS DISTINCT FROM (p_basis->>'warehouse')::uuid OR p.supplier_id IS DISTINCT FROM (p_basis->>'supplier')::uuid
 OR p.total IS DISTINCT FROM (p_basis->>'total')::numeric OR p.paid_amount<>0 OR p.payment_method<>'credit'
 OR (SELECT count(*) FROM public.purchase_receipt_items WHERE receipt_id=g.id)<>jsonb_array_length(p_basis->'items')
 OR (SELECT count(*) FROM public.inventory_batches WHERE source_type='purchase' AND source_id=p.id)<>(p_basis->>'before_batches')::bigint+jsonb_array_length(p_basis->'items')
 OR (SELECT count(*) FROM public.inventory_ledger WHERE reference_type='purchase' AND reference_id=p.id)<>(p_basis->>'before_ledgers')::bigint+jsonb_array_length(p_basis->'items')
 OR (SELECT count(*) FROM public.stock_transactions WHERE reference_type='purchase' AND reference_id=p.id)<>(p_basis->>'before_transactions')::bigint+jsonb_array_length(p_basis->'items')
 THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_GRN_SOURCE_CHANGED'; END IF;
 FOR line IN SELECT z FROM jsonb_array_elements(p_basis->'items') z LOOP
  pid:=(line->>'product')::uuid;qty:=(line->>'quantity')::numeric;cost:=(line->>'cost')::numeric;prior:=(line->>'prior_qty')::numeric;
  SELECT * INTO STRICT i FROM public.purchase_items WHERE id=(line->>'purchase_item')::uuid AND purchase_id=p.id;
  IF i.product_id<>pid OR i.quantity IS DISTINCT FROM (line->>'ordered')::numeric OR i.received_quantity IS DISTINCT FROM (line->>'received')::numeric+qty OR i.unit_cost<>cost
  OR (SELECT count(*) FROM public.purchase_receipt_items gi WHERE gi.receipt_id=g.id AND gi.purchase_item_id=i.id AND gi.quantity_received=qty AND gi.unit_cost=cost)<>1
  THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_GRN_SOURCE_CHANGED'; END IF;
  SELECT * INTO STRICT b FROM public.inventory_batches x WHERE x.product_id=pid AND x.source_type='purchase' AND x.source_id=p.id AND NOT (line->'batch_ids' ? x.id::text);
  SELECT * INTO STRICT l FROM public.inventory_ledger x WHERE x.product_id=pid AND x.reference_type='purchase' AND x.reference_id=p.id AND NOT (line->'ledger_ids' ? x.id::text);
  SELECT * INTO STRICT t FROM public.stock_transactions x WHERE x.product_id=pid AND x.reference_type='purchase' AND x.reference_id=p.id AND NOT (line->'stock_ids' ? x.id::text);
  IF b.branch_id<>p_branch OR b.warehouse_id<>p.warehouse_id OR b.quantity<>qty OR b.unit_cost<>cost
  OR l.branch_id<>p_branch OR l.warehouse_id<>p.warehouse_id OR l.raw_material_id IS NOT NULL OR l.entry_type<>'purchase' OR l.quantity<>qty OR l.unit_cost<>cost OR l.total_cost<>qty*cost OR l.before_qty<>prior OR l.after_qty<>prior+qty
  OR l.created_at<p_start OR l.created_at>=p_end OR l.created_by IS DISTINCT FROM auth.uid()
  OR t.branch_id<>p_branch OR t.warehouse_id<>p.warehouse_id OR t.transaction_type<>'purchase' OR t.quantity<>qty OR t.unit_cost<>cost OR t.before_quantity<>prior OR t.after_quantity<>prior+qty
  OR private.fiscal_procurement_product_batches_digest(pid,jsonb_build_array(b.id::text)) IS DISTINCT FROM line->>'batch_digest'
  OR (SELECT COALESCE(sum(quantity),0) FROM public.inventory WHERE product_id=pid AND branch_id=p_branch AND warehouse_id=p.warehouse_id) IS DISTINCT FROM prior+qty
  OR (SELECT cost_price FROM public.products WHERE id=pid) IS DISTINCT FROM (SELECT round(sum(quantity*unit_cost)/NULLIF(sum(quantity),0),2) FROM public.inventory_batches WHERE product_id=pid)
  THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_GRN_STOCK_UNVERIFIED'; END IF;
  hashes:=private.fiscal_procurement_grn_hashes(g.id,NULL,l.id,b.id,t.id);
  IF hashes->>'receipt' IS NULL OR hashes->>'receipt_lines' IS NULL OR hashes->>'ledger' IS NULL OR hashes->>'batch' IS NULL OR hashes->>'transaction' IS NULL
  THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_GRN_SOURCE_CHANGED'; END IF;
  proof:=proof||jsonb_build_array(jsonb_build_object('purchase_item',i.id,'product',pid,'quantity',qty,'unit_cost',cost,'value',qty*cost,
   'ledger_id',l.id,'ledger_digest',hashes->>'ledger','batch_id',b.id,'batch_at_receipt_digest',hashes->>'batch','stock_id',t.id,'stock_digest',hashes->>'transaction','before_quantity',prior,'after_quantity',prior+qty));
  total:=total+qty*cost;
 END LOOP;
 full_received:=NOT EXISTS(SELECT 1 FROM public.purchase_items WHERE purchase_id=p.id AND quantity<>received_quantity);
 IF full_received IS DISTINCT FROM (p_result->>'fully_received')::boolean OR p.status IS DISTINCT FROM (CASE WHEN full_received THEN 'completed' ELSE 'partial' END)
 OR EXISTS(SELECT 1 FROM public.purchase_items item WHERE item.purchase_id=p.id AND item.received_quantity IS DISTINCT FROM
 (SELECT COALESCE(sum(gi.quantity_received),0) FROM public.purchase_receipt_items gi JOIN public.purchase_receipts gr ON gr.id=gi.receipt_id WHERE gr.purchase_id=p.id AND gi.purchase_item_id=item.id))
 OR EXISTS(SELECT 1 FROM public.treasury_transactions WHERE reference_type='purchase' AND reference_id=p.id)
 OR EXISTS(SELECT 1 FROM public.supplier_payment_allocations WHERE purchase_id=p.id)
 THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_GRN_SOURCE_CHANGED'; END IF;
 SELECT array_agg(id ORDER BY id) INTO journals FROM public.journal_entries WHERE branch_id=p_branch AND reference_type='purchase' AND reference_id=p.id;
 IF full_received THEN
  IF cardinality(journals) IS DISTINCT FROM 1 THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_GRN_JOURNAL_UNVERIFIED'; END IF;
  jid:=journals[1];inventory_account:=public.resolve_account_key(p_branch,'inventory_fg');ap_account:=public.resolve_account_key(p_branch,'ap');
  IF inventory_account IS NULL OR ap_account IS NULL OR inventory_account=ap_account
  OR NOT EXISTS(SELECT 1 FROM public.chart_of_accounts a WHERE a.id=inventory_account AND a.branch_id=p_branch AND a.code='1200' AND a.is_active)
  OR NOT EXISTS(SELECT 1 FROM public.chart_of_accounts a WHERE a.id=ap_account AND a.branch_id=p_branch AND a.code='2000' AND a.is_active)
  OR NOT EXISTS(SELECT 1 FROM public.journal_entries j WHERE id=jid AND entry_date=p_day)
  OR (SELECT count(*) FROM public.journal_entry_lines WHERE journal_entry_id=jid)<>2
  OR (SELECT count(*) FROM public.journal_entry_lines WHERE journal_entry_id=jid AND account_id=inventory_account AND debit=p.total AND credit=0)<>1
  OR (SELECT count(*) FROM public.journal_entry_lines WHERE journal_entry_id=jid AND account_id=ap_account AND debit=0 AND credit=p.total AND supplier_id=p.supplier_id)<>1
  THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_GRN_JOURNAL_UNVERIFIED'; END IF;
 ELSE
  IF journals IS NOT NULL THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_GRN_JOURNAL_UNVERIFIED'; END IF;
 END IF;
 hashes:=private.fiscal_procurement_grn_hashes(g.id,jid,NULL,NULL,NULL);
 RETURN jsonb_build_object('grn_id',g.id,'purchase_id',p.id,'warehouse',p.warehouse_id,'receipt_digest',hashes->>'receipt','receipt_lines_digest',hashes->>'receipt_lines',
 'stock_proof',proof,'fully_received',full_received,'invoice_total',p.total,'receipt_total',total,'journal_id',jid,'journal_digest',hashes->>'journal','journal_lines_digest',hashes->>'journal_lines');
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_procurement_grn_verify(uuid,jsonb,jsonb,date,timestamptz,timestamptz) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.process_fiscal_procurement_rfq_action(p_operation_id uuid,p_action text,p_branch_id uuid,p_document_id uuid,p_business_date date,p_expected_digest text,p_payload jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE scope jsonb;b uuid;root uuid;r private.fiscal_prospective_receipt%ROWTYPE;old private.fiscal_procurement_rfq_operation%ROWTYPE;
 req jsonb;state jsonb;before_digest text;after_digest text;day date;revision bigint;locked jsonb;affected integer;start_at timestamptz;cutoff timestamptz;
 v_result jsonb;v_target uuid;status text;expected text;items jsonb;v_supplier uuid;v_wh uuid;amt numeric;cnt integer;
 q public.supplier_quotations%ROWTYPE;h public.rfqs%ROWTYPE;p public.purchases%ROWTYPE;basis jsonb;grn jsonb;
 allowed text[];
BEGIN
 IF p_action NOT IN('create_rfq','send_rfq','cancel_rfq','record_quote','select_quote','create_po','submit_po','approve_po','cancel_po','receive_po')
 OR NOT private.fiscal_procurement_rfq_permission(p_action) THEN RETURN jsonb_build_object('success',false,'error','NOT_ALLOWED'); END IF;
 IF p_operation_id IS NULL OR p_business_date IS NULL OR jsonb_typeof(p_payload) IS DISTINCT FROM 'object' OR octet_length(p_payload::text)>25000
 OR (p_action='create_rfq' AND (p_expected_digest IS NOT NULL OR p_document_id IS NOT NULL))
 OR (p_action<>'create_rfq' AND (p_document_id IS NULL OR NOT COALESCE(p_expected_digest~'^[0-9a-f]{32}$',false))) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROCUREMENT_RFQ_INPUT_UNSUPPORTED'); END IF;
 allowed:=CASE p_action WHEN 'create_rfq' THEN ARRAY['request_id','due_date','notes','items'] WHEN 'record_quote' THEN ARRAY['supplier_id','valid_until','delivery_days','notes','items']
 WHEN 'create_po' THEN ARRAY['supplier_id','warehouse_id','payment_method','notes','source_digest'] WHEN 'receive_po' THEN ARRAY['items'] ELSE ARRAY[]::text[] END;
 IF EXISTS(SELECT 1 FROM jsonb_object_keys(p_payload) k WHERE NOT k=ANY(allowed)) OR length(COALESCE(p_payload->>'notes',''))>1000
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROCUREMENT_RFQ_INPUT_UNSUPPORTED'); END IF;
 scope:=private.fiscal_procurement_rfq_scope(p_action,p_branch_id,p_document_id);b:=(scope->>'branch')::uuid;root:=(scope->>'rfq')::uuid;
 IF b IS NULL OR NOT public.user_may_access_branch(b) OR (p_branch_id IS NOT NULL AND p_branch_id<>b) THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
 SELECT * INTO r FROM private.fiscal_report_receipt_for_branch(b);
 IF r.id IS NULL OR NOT private.fiscal_report_receipt_scope_valid(b,r.id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_RECEIPT_REQUIRED'); END IF;
 req:=jsonb_build_object('action',p_action,'branch',p_branch_id,'document',p_document_id,'day',p_business_date,'digest',p_expected_digest,'payload',p_payload);
 PERFORM pg_advisory_xact_lock(hashtextextended('fiscal-procurement-rfq:'||p_operation_id::text,0));
 SELECT * INTO old FROM private.fiscal_procurement_rfq_operation WHERE operation_id=p_operation_id;
 IF FOUND THEN
  IF old.receipt_id<>r.id OR old.branch_id<>b OR old.actor_id<>auth.uid() OR old.action<>p_action OR old.work_date<>p_business_date OR old.request<>req
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROCUREMENT_RFQ_OPERATION_CONFLICT'); END IF;
  RETURN old.result||jsonb_build_object('replay',true);
 END IF;
 locked:=private.fiscal_scope_revisions(r.organization_id,ARRAY[b]);
 IF locked IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN'); END IF;
 PERFORM 1 FROM public.branch_settings WHERE branch_id=b FOR SHARE;
 PERFORM 1 FROM public.business_day_state WHERE branch_id=b FOR SHARE;
 IF root IS NOT NULL THEN
  PERFORM 1 FROM public.rfqs WHERE id=root AND branch_id=b FOR UPDATE;
  PERFORM 1 FROM public.rfq_items WHERE rfq_id=root ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.supplier_quotations WHERE rfq_id=root ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.supplier_quotation_items qi JOIN public.supplier_quotations qq ON qq.id=qi.quotation_id WHERE qq.rfq_id=root ORDER BY qi.id FOR UPDATE OF qi;
  PERFORM 1 FROM public.purchases po JOIN private.procurement_quote_order_link l ON l.purchase_id=po.id JOIN public.supplier_quotations qq ON qq.id=l.quotation_id WHERE qq.rfq_id=root ORDER BY po.id FOR UPDATE OF po;
 END IF;
 state:=public.get_fiscal_procurement_rfq_state(p_action,p_branch_id,p_document_id);
 IF state->>'success' IS DISTINCT FROM 'true' OR state->>'ready' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error',COALESCE(state->>'error','FISCAL_PROCUREMENT_RFQ_NOT_READY')); END IF;
 day:=(state->>'business_date')::date;before_digest:=state->>'source_digest';
 IF day IS DISTINCT FROM p_business_date OR before_digest IS DISTINCT FROM p_expected_digest THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROCUREMENT_RFQ_SOURCE_CHANGED'); END IF;
 IF NOT private.fiscal_procurement_rfq_sources_current() THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROCUREMENT_RFQ_SOURCE_DRIFT'); END IF;
 PERFORM private.fiscal_assert_open_date(r.organization_id,b,day);
 SELECT started_at INTO start_at FROM public.business_day_state WHERE branch_id=b AND business_date=day;
 cutoff:=private.business_day_fixed_cutoff(b,day);
 IF start_at IS NULL OR cutoff IS NULL OR start_at>=cutoff OR transaction_timestamp()<start_at OR statement_timestamp()>=cutoff
 OR (day=r.through_date+1 AND (NOT COALESCE(pg_input_is_valid(r.final_boundaries->b::text->>'window_end','timestamp with time zone'),false) OR start_at IS DISTINCT FROM (r.final_boundaries->b::text->>'window_end')::timestamptz))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROCUREMENT_RFQ_DATE_UNVERIFIED'); END IF;
 items:=p_payload->'items';
 IF p_action='create_rfq' THEN
  IF NULLIF(p_payload->>'request_id','') IS NOT NULL OR NOT private.fiscal_procurement_rfq_lines_valid(b,items,false)
  OR (p_payload->>'due_date' IS NOT NULL AND NOT COALESCE(pg_input_is_valid(p_payload->>'due_date','date'),false))
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROCUREMENT_RFQ_SCOPE_UNSUPPORTED'); END IF;
  expected:='draft';
 ELSIF p_action IN('send_rfq','cancel_rfq','record_quote') THEN
  SELECT * INTO STRICT h FROM public.rfqs WHERE id=root AND branch_id=b AND request_id IS NULL;
  status:=h.status;
  IF p_action='send_rfq' THEN IF status<>'draft' THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_RFQ_STATUS_UNSUPPORTED'; END IF;expected:='sent';
  ELSIF p_action='cancel_rfq' THEN IF status NOT IN('draft','sent','received') THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_RFQ_STATUS_UNSUPPORTED'; END IF;expected:='cancelled';
  ELSE
   IF status NOT IN('sent','received') OR NOT private.fiscal_procurement_rfq_lines_valid(b,items,true)
   OR NOT COALESCE(pg_input_is_valid(p_payload->>'supplier_id','uuid'),false)
   OR (p_payload->>'valid_until' IS NOT NULL AND NOT COALESCE(pg_input_is_valid(p_payload->>'valid_until','date'),false))
   OR (p_payload->>'delivery_days' IS NOT NULL AND (NOT COALESCE(pg_input_is_valid(p_payload->>'delivery_days','integer'),false) OR (p_payload->>'delivery_days')::integer NOT BETWEEN 0 AND 365))
   OR (SELECT count(*) FROM public.supplier_quotations WHERE rfq_id=root)>=10
   OR (SELECT count(*) FROM public.rfq_items WHERE rfq_id=root)<>jsonb_array_length(items)
   OR EXISTS(SELECT 1 FROM jsonb_array_elements(items) z WHERE NOT EXISTS(SELECT 1 FROM public.rfq_items i WHERE i.rfq_id=root AND i.product_id=(z->>'product_id')::uuid AND i.raw_material_id IS NULL AND i.quantity=(z->>'quantity')::numeric))
   THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROCUREMENT_RFQ_SCOPE_UNSUPPORTED'); END IF;
   v_supplier:=(p_payload->>'supplier_id')::uuid;
   PERFORM 1 FROM public.suppliers WHERE id=v_supplier AND branch_id=b FOR SHARE;
   IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','SUPPLIER_NOT_IN_BRANCH'); END IF;
   SELECT sum((z->>'quantity')::numeric*(z->>'unit_cost')::numeric) INTO amt FROM jsonb_array_elements(items) z;
   expected:='received';
  END IF;
 ELSIF p_action IN('select_quote','create_po') THEN
  SELECT * INTO STRICT q FROM public.supplier_quotations WHERE id=p_document_id AND branch_id=b AND rfq_id=root;
  SELECT * INTO STRICT h FROM public.rfqs WHERE id=root AND branch_id=b;
  IF p_action='select_quote' THEN
   IF q.status<>'received' OR h.status NOT IN('sent','received') OR EXISTS(SELECT 1 FROM public.supplier_quotations x WHERE x.rfq_id=root AND x.status='selected')
   THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_RFQ_STATUS_UNSUPPORTED'; END IF;expected:='selected';
  ELSE
   IF q.status<>'selected' OR h.status<>'awarded' OR p_payload->>'payment_method' IS DISTINCT FROM 'credit'
   OR NOT COALESCE(pg_input_is_valid(p_payload->>'supplier_id','uuid'),false) OR (p_payload->>'supplier_id')::uuid IS DISTINCT FROM q.supplier_id
   OR NOT COALESCE(pg_input_is_valid(p_payload->>'warehouse_id','uuid'),false) OR NOT COALESCE((p_payload->>'source_digest')~'^[0-9a-f]{32}$',false)
   OR EXISTS(SELECT 1 FROM private.procurement_quote_order_link WHERE quotation_id=q.id)
   THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROCUREMENT_RFQ_SCOPE_UNSUPPORTED'); END IF;
   v_supplier:=q.supplier_id;v_wh:=(p_payload->>'warehouse_id')::uuid;expected:='draft';
  END IF;
 ELSE
  SELECT * INTO STRICT p FROM public.purchases WHERE id=p_document_id AND branch_id=b;
  status:=p.status;
  IF p_action='submit_po' THEN IF status<>'draft' THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_RFQ_STATUS_UNSUPPORTED'; END IF;expected:='submitted';
  ELSIF p_action='approve_po' THEN IF status<>'submitted' THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_RFQ_STATUS_UNSUPPORTED'; END IF;expected:='approved';
  ELSIF p_action='cancel_po' THEN IF status NOT IN('draft','submitted') THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_RFQ_STATUS_UNSUPPORTED'; END IF;expected:='cancelled';
  ELSE basis:=private.fiscal_procurement_grn_prepare(b,p.id,items);
  END IF;
 END IF;
 INSERT INTO private.fiscal_procurement_rfq_admission(operation_id,backend_pid,transaction_id,actor_id,branch_id,document_id,action)
 VALUES(p_operation_id,pg_backend_pid(),pg_current_xact_id()::text,auth.uid(),b,p_document_id,p_action);
 CASE p_action WHEN 'create_rfq' THEN v_result:=public.create_rfq(b,NULL,NULLIF(p_payload->>'due_date','')::date,p_payload->>'notes',items);
 WHEN 'send_rfq' THEN v_result:=public.update_rfq_status(root,'sent');
 WHEN 'cancel_rfq' THEN v_result:=public.update_rfq_status(root,'cancelled');
 WHEN 'record_quote' THEN v_result:=public.record_supplier_quotation(root,v_supplier,NULLIF(p_payload->>'valid_until','')::date,NULLIF(p_payload->>'delivery_days','')::integer,p_payload->>'notes',items);
 WHEN 'select_quote' THEN v_result:=public.select_supplier_quotation(p_document_id);
 WHEN 'create_po' THEN v_result:=public.process_procurement_selected_quote_order(p_document_id,b,v_supplier,v_wh,'credit',p_payload->>'notes',p_payload->>'source_digest');
 WHEN 'submit_po' THEN v_result:=public.update_purchase_order_status(p_document_id,'submitted');
 WHEN 'approve_po' THEN v_result:=public.update_purchase_order_status(p_document_id,'approved');
 WHEN 'cancel_po' THEN v_result:=public.update_purchase_order_status(p_document_id,'cancelled');
 WHEN 'receive_po' THEN v_result:=public.receive_purchase_order(p_document_id,items);
 END CASE;
 DELETE FROM private.fiscal_procurement_rfq_admission WHERE operation_id=p_operation_id;
 -- A native JSON failure must never commit earlier document/stock effects.
 IF v_result->>'success' IS DISTINCT FROM 'true' THEN
  RAISE LOG 'fiscal procurement native action % error %',p_action,CASE WHEN COALESCE(v_result->>'error','')~'^[A-Z0-9_]{1,100}$' THEN v_result->>'error' ELSE 'UNKNOWN' END;
  RAISE EXCEPTION 'FISCAL_PROCUREMENT_RFQ_NATIVE_FAILED';
 END IF;
 IF p_action='create_rfq' THEN
  root:=(v_result->>'rfq_id')::uuid;
  IF NOT EXISTS(SELECT 1 FROM public.rfqs rr WHERE rr.id=root AND rr.branch_id=b AND rr.request_id IS NULL AND rr.status='draft' AND rr.created_by=auth.uid() AND rr.created_at>=start_at AND rr.created_at<cutoff)
  OR (SELECT count(*) FROM public.rfq_items WHERE rfq_id=root)<>jsonb_array_length(items)
  OR EXISTS(SELECT 1 FROM jsonb_array_elements(items) z WHERE NOT EXISTS(SELECT 1 FROM public.rfq_items i WHERE i.rfq_id=root AND i.product_id=(z->>'product_id')::uuid AND i.raw_material_id IS NULL AND i.quantity=(z->>'quantity')::numeric AND i.unit_name=z->>'unit_name'))
  THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_RFQ_SOURCE_CHANGED'; END IF;
 ELSIF p_action IN('send_rfq','cancel_rfq') THEN
  IF NOT EXISTS(SELECT 1 FROM public.rfqs rr WHERE rr.id=root AND rr.branch_id=b AND rr.status=expected) THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_RFQ_SOURCE_CHANGED'; END IF;
 ELSIF p_action='record_quote' THEN
  v_target:=(v_result->>'quotation_id')::uuid;
  IF NOT EXISTS(SELECT 1 FROM public.supplier_quotations x WHERE x.id=v_target AND x.branch_id=b AND x.rfq_id=root AND x.supplier_id=v_supplier AND x.status=expected AND x.total=amt AND x.created_by=auth.uid() AND x.created_at>=start_at AND x.created_at<cutoff)
  OR (SELECT count(*) FROM public.supplier_quotation_items WHERE quotation_id=v_target)<>jsonb_array_length(items)
  OR EXISTS(SELECT 1 FROM jsonb_array_elements(items) z WHERE NOT EXISTS(SELECT 1 FROM public.supplier_quotation_items i WHERE i.quotation_id=v_target AND i.product_id=(z->>'product_id')::uuid AND i.raw_material_id IS NULL AND i.quantity=(z->>'quantity')::numeric AND i.unit_cost=(z->>'unit_cost')::numeric AND i.total=i.quantity*i.unit_cost))
  THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_RFQ_SOURCE_CHANGED'; END IF;
 ELSIF p_action='select_quote' THEN
  IF NOT EXISTS(SELECT 1 FROM public.supplier_quotations x WHERE x.id=p_document_id AND x.rfq_id=root AND x.status='selected')
  OR NOT EXISTS(SELECT 1 FROM public.rfqs rr WHERE rr.id=root AND rr.status='awarded')
  OR (SELECT count(*) FROM public.supplier_quotations x WHERE x.rfq_id=root AND x.status='selected')<>1
  OR NOT EXISTS(SELECT 1 FROM private.procurement_quote_selection_source s WHERE s.quotation_id=p_document_id AND s.branch_id=b AND s.selected_by=auth.uid() AND s.selected_at>=start_at AND s.selected_at<cutoff)
  THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_RFQ_SOURCE_CHANGED'; END IF;
 ELSIF p_action='create_po' THEN
  v_target:=(v_result->>'purchase_id')::uuid;
  IF NOT EXISTS(SELECT 1 FROM public.purchases p2 JOIN private.procurement_quote_order_link link ON link.purchase_id=p2.id WHERE p2.id=v_target AND p2.branch_id=b AND p2.supplier_id=v_supplier AND p2.warehouse_id=v_wh AND p2.status='draft' AND p2.payment_method='credit' AND p2.paid_amount=0 AND p2.created_at>=start_at AND p2.created_at<cutoff AND link.quotation_id=p_document_id)
  OR EXISTS(SELECT 1 FROM public.purchase_items pi WHERE pi.purchase_id=v_target AND NOT EXISTS(SELECT 1 FROM public.rfq_items ri WHERE ri.rfq_id=root AND ri.product_id=pi.product_id AND ri.quantity=pi.quantity AND ri.unit_name=pi.unit_name AND ri.raw_material_id IS NULL))
  THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_RFQ_SOURCE_CHANGED'; END IF;
 ELSIF p_action IN('submit_po','approve_po','cancel_po') THEN
  IF NOT EXISTS(SELECT 1 FROM public.purchases p2 WHERE p2.id=p_document_id AND p2.branch_id=b AND p2.status=expected AND (p_action<>'approve_po' OR p2.approved_by=auth.uid()))
  THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_RFQ_SOURCE_CHANGED'; END IF;
 ELSE grn:=private.fiscal_procurement_grn_verify(b,basis,v_result,day,start_at,cutoff);
 END IF;
 after_digest:=private.fiscal_procurement_rfq_digest(b,root);
 IF after_digest IS NULL OR after_digest IS NOT DISTINCT FROM before_digest OR private.fiscal_stage_current_fixed_date(r.organization_id,b) IS DISTINCT FROM day
 THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_RFQ_SOURCE_CHANGED'; END IF;
 revision:=(locked->>b::text)::bigint;
 UPDATE private.fiscal_period_registry f SET evidence_revision=evidence_revision+1 WHERE f.organization_id=r.organization_id AND f.branch_id=b AND f.evidence_revision=revision;
 GET DIAGNOSTICS affected=ROW_COUNT;IF affected<>1 THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 v_result:=v_result||jsonb_build_object('replay',false,'operation_id',p_operation_id,'committed_revision',revision+1,'business_date',day);
 INSERT INTO private.fiscal_procurement_rfq_operation(operation_id,receipt_id,organization_id,branch_id,rfq_id,document_id,actor_id,work_date,window_start,window_end,action,request,before_digest,after_digest,result,committed_revision)
 VALUES(p_operation_id,r.id,r.organization_id,b,root,p_document_id,auth.uid(),day,start_at,cutoff,p_action,req,before_digest,after_digest,v_result,revision+1);
 IF grn IS NOT NULL THEN
 INSERT INTO private.fiscal_procurement_grn_proof(operation_id,receipt_id,grn_id,purchase_id,branch_id,warehouse_id,work_date,window_start,window_end,receipt_digest,receipt_lines_digest,stock_proof,fully_received,invoice_total,receipt_total,journal_id,journal_digest,journal_lines_digest)
 VALUES(p_operation_id,r.id,(grn->>'grn_id')::uuid,(grn->>'purchase_id')::uuid,b,(grn->>'warehouse')::uuid,day,start_at,cutoff,grn->>'receipt_digest',grn->>'receipt_lines_digest',grn->'stock_proof',(grn->>'fully_received')::boolean,(grn->>'invoice_total')::numeric,(grn->>'receipt_total')::numeric,(grn->>'journal_id')::uuid,grn->>'journal_digest',grn->>'journal_lines_digest');
 END IF;
 RETURN v_result;
EXCEPTION WHEN OTHERS THEN
 RAISE LOG 'fiscal procurement RFQ failed SQLSTATE %',SQLSTATE;
 RETURN jsonb_build_object('success',false,'error',CASE WHEN SQLERRM~'^FISCAL_[A-Z0-9_]{1,100}$' THEN SQLERRM ELSE 'FISCAL_PROCUREMENT_RFQ_FAILED' END);
END; $$;
REVOKE ALL ON FUNCTION public.process_fiscal_procurement_rfq_action(uuid,text,uuid,uuid,date,text,jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.process_fiscal_procurement_rfq_action(uuid,text,uuid,uuid,date,text,jsonb) TO authenticated;

-- Exact source lineage from #258: same exposed RPC signatures and ACL.
-- Existing no-receipt behavior remains; unbound post-receipt requests and
-- unsupported status transitions are explicitly refused.
DO $bind$
DECLARE x record;d text;body text;marker text;acl jsonb;cfg jsonb;start_marker constant text:=E'\nBEGIN\n';replacement text;
BEGIN
 FOR x IN SELECT * FROM (VALUES
 ('public.create_purchase_request(uuid,uuid,text,date,text,jsonb)',NULL::text,'private.fiscal_procurement_rfq_guard(''create_request'',p_branch_id,NULL::uuid)'),
 ('public.update_purchase_request_status(uuid,text)',NULL,'private.fiscal_procurement_rfq_guard(''update_request'',(SELECT branch_id FROM public.purchase_requests WHERE id=p_request_id),p_request_id)'),
 ('public.create_rfq(uuid,uuid,date,text,jsonb)',NULL,'private.fiscal_procurement_rfq_guard(''create_rfq'',p_branch_id,NULL::uuid)'),
 ('public.update_rfq_status(uuid,text)',NULL,'private.fiscal_procurement_rfq_guard(CASE p_status WHEN ''sent'' THEN ''send_rfq'' WHEN ''cancelled'' THEN ''cancel_rfq'' ELSE ''unbound_rfq'' END,(SELECT branch_id FROM public.rfqs WHERE id=p_rfq_id),p_rfq_id)'),
 ('public.record_supplier_quotation(uuid,uuid,date,integer,text,jsonb)',NULL,'private.fiscal_procurement_rfq_guard(''record_quote'',(SELECT branch_id FROM public.rfqs WHERE id=p_rfq_id),p_rfq_id)'),
 ('public.select_supplier_quotation(uuid)','PERFORM private.fiscal_refuse_unbound_backoffice_branch((SELECT branch_id FROM public.supplier_quotations WHERE id=p_quotation_id),''purchases.manage'');','private.fiscal_procurement_rfq_guard(''select_quote'',(SELECT branch_id FROM public.supplier_quotations WHERE id=p_quotation_id),p_quotation_id)'),
 ('public.create_purchase_order(uuid,uuid,uuid,text,text,jsonb,uuid)','PERFORM private.fiscal_refuse_unbound_backoffice_branch(p_branch_id,''purchases.manage'');','private.fiscal_procurement_rfq_guard(CASE WHEN p_quotation_id IS NOT NULL THEN ''create_po'' ELSE ''unbound_po'' END,p_branch_id,p_quotation_id)'),
 ('public.update_purchase_order_status(uuid,text)','PERFORM private.fiscal_refuse_unbound_backoffice_branch((SELECT branch_id FROM public.purchases WHERE id=p_purchase_id),''purchases.manage'');','private.fiscal_procurement_rfq_guard(CASE p_status WHEN ''submitted'' THEN ''submit_po'' WHEN ''approved'' THEN ''approve_po'' WHEN ''cancelled'' THEN ''cancel_po'' ELSE ''unbound_po'' END,(SELECT branch_id FROM public.purchases WHERE id=p_purchase_id),p_purchase_id)'),
 ('public.receive_purchase_order(uuid,jsonb)','PERFORM private.fiscal_refuse_unbound_backoffice_branch((SELECT branch_id FROM public.purchases WHERE id=p_purchase_id),''__receive__'');','private.fiscal_procurement_rfq_guard(''receive_po'',(SELECT branch_id FROM public.purchases WHERE id=p_purchase_id),p_purchase_id)'),
 ('public.process_procurement_selected_quote_order(uuid,uuid,uuid,uuid,text,text,text)','PERFORM private.fiscal_refuse_unbound_stage_after_receipt(v_org,p_branch_id);','private.fiscal_procurement_rfq_guard(''create_po'',p_branch_id,p_quotation_id)')
 ) q(sig,marker,guard) LOOP
  SELECT pg_get_functiondef(p.oid),p.prosrc,to_jsonb(p.proacl),to_jsonb(p.proconfig) INTO d,body,acl,cfg FROM pg_proc p WHERE p.oid=x.sig::regprocedure AND p.prosecdef AND pg_get_userbyid(p.proowner)='postgres';
  IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_RFQ_SOURCE_DRIFT:%',x.sig; END IF;
  -- Original direct-RFQ JSON branch uses record v_item->> (invalid), while
  -- request-backed copy legitimately needs the record. Split only that loop.
  IF x.sig='public.create_rfq(uuid,uuid,date,text,jsonb)' THEN
   IF cardinality(string_to_array(body,'v_item record;'))<>2 OR cardinality(string_to_array(body,'FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)'))<>2
   OR cardinality(string_to_array(body,'v_item->>'))<>8 OR cardinality(string_to_array(d,body))<>2
   OR position('v_item.product_id' IN body)=0 THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_DIRECT_RFQ_JSON_SOURCE_DRIFT'; END IF;
   replacement:=replace(replace(replace(body,'v_item record;','v_item record;'||chr(10)||'  v_json_item jsonb;'),'FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)','FOR v_json_item IN SELECT value FROM jsonb_array_elements(p_items)'),'v_item->>','v_json_item->>');
   d:=replace(d,body,replacement);body:=replacement;
  END IF;
  replacement:='PERFORM '||x.guard||';';
  IF x.marker IS NULL THEN
   IF cardinality(string_to_array(body,start_marker))<>2 OR cardinality(string_to_array(d,body))<>2 THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_RFQ_SOURCE_DRIFT:%',x.sig; END IF;
   EXECUTE replace(d,body,replace(body,start_marker,start_marker||' '||replacement||chr(10)));
  ELSE
   IF cardinality(string_to_array(d,x.marker))<>2 THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_RFQ_SOURCE_DRIFT:%',x.sig; END IF;
   EXECUTE replace(d,x.marker,replacement);
  END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_proc p WHERE p.oid=x.sig::regprocedure AND to_jsonb(p.proacl) IS NOT DISTINCT FROM acl AND to_jsonb(p.proconfig) IS NOT DISTINCT FROM cfg) THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_RFQ_ACL_DRIFT:%',x.sig; END IF;
 END LOOP;
END $bind$;
DO $quote_state$
DECLARE d text;marker constant text:='IF EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=org) THEN RETURN jsonb_build_object(''success'',true,''ready'',false,''error'',''FISCAL_PROCUREMENT_QUOTE_ORDER_NOT_READY''); END IF;';
BEGIN
 d:=pg_get_functiondef('public.get_procurement_selected_quote_order_state(uuid,uuid)'::regprocedure);
 IF cardinality(string_to_array(d,marker))<>2 THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_QUOTE_STATE_SOURCE_DRIFT'; END IF;
 EXECUTE replace(d,marker,$m$IF EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=org)
 AND public.get_fiscal_procurement_rfq_state('create_po',p_branch_id,p_quotation_id)->>'ready' IS DISTINCT FROM 'true'
 THEN RETURN jsonb_build_object('success',true,'ready',false,'error','FISCAL_PROCUREMENT_QUOTE_ORDER_NOT_READY'); END IF;$m$);
END $quote_state$;

DO $pins$
DECLARE prior jsonb;pins jsonb;
BEGIN
 SELECT jsonb_agg(jsonb_build_object('signature',s,'definition',md5(pg_get_functiondef(s::regprocedure)),'acl',COALESCE(to_jsonb(p.proacl),'null'::jsonb),'config',COALESCE(to_jsonb(p.proconfig),'null'::jsonb)) ORDER BY s) INTO prior
 FROM (VALUES ('public.select_supplier_quotation(uuid)'),('public.create_purchase_order(uuid,uuid,uuid,text,text,jsonb,uuid)'),('public.receive_purchase_order(uuid,jsonb)')) v(s) JOIN pg_proc p ON p.oid=s::regprocedure;
 IF jsonb_array_length(prior)<>3 THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_RFQ_SOURCE_DRIFT'; END IF;
 EXECUTE format($helper$CREATE OR REPLACE FUNCTION private.procurement_quote_order_sources_current() RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $fn$
 SELECT NOT EXISTS(SELECT 1 FROM jsonb_array_elements(%L::jsonb) x LEFT JOIN pg_proc p ON p.oid=to_regprocedure(x->>'signature')
 WHERE p.oid IS NULL OR md5(pg_get_functiondef(p.oid)) IS DISTINCT FROM x->>'definition' OR COALESCE(to_jsonb(p.proacl),'null'::jsonb) IS DISTINCT FROM x->'acl'
 OR COALESCE(to_jsonb(p.proconfig),'null'::jsonb) IS DISTINCT FROM x->'config' OR NOT p.prosecdef OR pg_get_userbyid(p.proowner)<>'postgres' OR has_function_privilege('anon',p.oid,'EXECUTE')) $fn$;$helper$,prior::text);
 SELECT jsonb_agg(jsonb_build_object('signature',s,'definition',md5(pg_get_functiondef(s::regprocedure)),'acl',COALESCE(to_jsonb(p.proacl),'null'::jsonb),'config',COALESCE(to_jsonb(p.proconfig),'null'::jsonb)) ORDER BY s) INTO pins
 FROM (VALUES ('public.create_purchase_request(uuid,uuid,text,date,text,jsonb)'),('public.update_purchase_request_status(uuid,text)'),('public.create_rfq(uuid,uuid,date,text,jsonb)'),('public.update_rfq_status(uuid,text)'),
 ('public.record_supplier_quotation(uuid,uuid,date,integer,text,jsonb)'),('public.select_supplier_quotation(uuid)'),('public.create_purchase_order(uuid,uuid,uuid,text,text,jsonb,uuid)'),
 ('public.update_purchase_order_status(uuid,text)'),('public.receive_purchase_order(uuid,jsonb)'),('public.process_procurement_selected_quote_order(uuid,uuid,uuid,uuid,text,text,text)'),('public.get_procurement_selected_quote_order_state(uuid,uuid)')) v(s) JOIN pg_proc p ON p.oid=s::regprocedure;
 IF jsonb_array_length(pins)<>11 THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_RFQ_SOURCE_DRIFT'; END IF;
 EXECUTE format($helper$CREATE FUNCTION private.fiscal_procurement_rfq_sources_current() RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $fn$
 SELECT private.procurement_quote_order_sources_current() AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(%L::jsonb) x LEFT JOIN pg_proc p ON p.oid=to_regprocedure(x->>'signature')
 WHERE p.oid IS NULL OR md5(pg_get_functiondef(p.oid)) IS DISTINCT FROM x->>'definition' OR COALESCE(to_jsonb(p.proacl),'null'::jsonb) IS DISTINCT FROM x->'acl'
 OR COALESCE(to_jsonb(p.proconfig),'null'::jsonb) IS DISTINCT FROM x->'config' OR NOT p.prosecdef OR pg_get_userbyid(p.proowner)<>'postgres' OR has_function_privilege('anon',p.oid,'EXECUTE')) $fn$;$helper$,pins::text);
END $pins$;
REVOKE ALL ON FUNCTION private.fiscal_procurement_rfq_sources_current() FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.fiscal_recorded_procurement_grn_movements(p_receipt uuid,p_branch uuid,p_wh uuid,p_product uuid,p_day date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE;f private.fiscal_procurement_grn_proof%ROWTYPE;x jsonb;hashes jsonb;v_start timestamptz;v_end timestamptz;
 n integer:=0;full_docs integer:=0;qty numeric:=0;value numeric:=0;
BEGIN
 IF auth.uid() IS NULL OR NOT public.can_review_fiscal_period(p_branch) OR NOT public.user_may_access_branch(p_branch) OR NOT public.can_permission('inventory.ledger.view')
 OR NOT public.can_permission('inventory.view') OR NOT public.can_permission('warehouses.view') OR p_wh IS NULL OR p_product IS NULL OR p_day IS NULL
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROCUREMENT_REPORT_ACCESS_REQUIRED'); END IF;
 SELECT * INTO r FROM private.fiscal_prospective_receipt WHERE id=p_receipt;
 IF NOT FOUND OR NOT private.fiscal_stage_owner(r.organization_id) OR NOT private.fiscal_report_receipt_scope_valid(p_branch,r.id)
 OR p_day<>r.through_date+1 OR private.fiscal_old_daily_report_guard(p_branch,r.through_date,NULL)->>'success' IS DISTINCT FROM 'true'
 OR NOT COALESCE(pg_input_is_valid(r.final_boundaries->p_branch::text->>'window_end','timestamp with time zone'),false)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROCUREMENT_REPORT_BOUNDARY_UNVERIFIED'); END IF;
 v_start:=(r.final_boundaries->p_branch::text->>'window_end')::timestamptz;
 SELECT min(window_end) INTO v_end FROM private.fiscal_procurement_grn_proof WHERE receipt_id=r.id AND branch_id=p_branch AND warehouse_id=p_wh AND work_date=p_day;
 IF v_end IS NOT NULL AND (v_end<=v_start OR EXISTS(SELECT 1 FROM private.fiscal_procurement_grn_proof y WHERE y.receipt_id=r.id AND y.branch_id=p_branch AND y.warehouse_id=p_wh AND y.work_date=p_day AND (y.window_start<>v_start OR y.window_end<>v_end)))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROCUREMENT_REPORT_WINDOW_UNVERIFIED'); END IF;
 IF EXISTS(SELECT 1 FROM public.inventory_ledger l WHERE l.branch_id=p_branch AND l.warehouse_id=p_wh AND l.product_id=p_product AND l.reference_type='purchase'
 AND l.created_at>=v_start AND (v_end IS NULL OR l.created_at<v_end)
 AND EXISTS(SELECT 1 FROM public.purchase_receipts g WHERE g.purchase_id=l.reference_id AND g.branch_id=p_branch AND g.warehouse_id=p_wh)
 AND NOT EXISTS(SELECT 1 FROM private.fiscal_procurement_grn_proof z CROSS JOIN LATERAL jsonb_array_elements(z.stock_proof) y
 WHERE z.receipt_id=r.id AND z.branch_id=p_branch AND z.warehouse_id=p_wh AND (y->>'ledger_id')::bigint=l.id))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROCUREMENT_REPORT_UNBOUND_MOVEMENT'); END IF;
 FOR f IN SELECT * FROM private.fiscal_procurement_grn_proof WHERE receipt_id=r.id AND branch_id=p_branch AND warehouse_id=p_wh AND work_date=p_day ORDER BY grn_id LOOP
  IF NOT EXISTS(SELECT 1 FROM jsonb_array_elements(f.stock_proof) y WHERE y->>'product'=p_product::text) THEN CONTINUE; END IF;
  n:=n+1;IF n>500 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROCUREMENT_REPORT_LIMIT'); END IF;
  IF NOT EXISTS(SELECT 1 FROM private.fiscal_procurement_rfq_operation a WHERE a.operation_id=f.operation_id AND a.receipt_id=r.id AND a.branch_id=p_branch AND a.work_date=p_day AND a.action='receive_po' AND a.document_id=f.purchase_id)
  OR NOT EXISTS(SELECT 1 FROM public.purchase_receipts g WHERE g.id=f.grn_id AND g.purchase_id=f.purchase_id AND g.branch_id=p_branch AND g.warehouse_id=p_wh AND g.received_at>=v_start AND g.received_at<v_end)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROCUREMENT_REPORT_SOURCE_CHANGED'); END IF;
  hashes:=private.fiscal_procurement_grn_hashes(f.grn_id,f.journal_id,NULL,NULL,NULL);
  IF hashes->>'receipt' IS DISTINCT FROM f.receipt_digest OR hashes->>'receipt_lines' IS DISTINCT FROM f.receipt_lines_digest
  OR (f.fully_received AND (hashes->>'journal' IS DISTINCT FROM f.journal_digest OR hashes->>'journal_lines' IS DISTINCT FROM f.journal_lines_digest))
  OR (SELECT sum((y->>'value')::numeric) FROM jsonb_array_elements(f.stock_proof)y) IS DISTINCT FROM f.receipt_total
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROCUREMENT_REPORT_SOURCE_CHANGED'); END IF;
  IF f.fully_received THEN full_docs:=full_docs+1; END IF;
  FOR x IN SELECT y FROM jsonb_array_elements(f.stock_proof)y LOOP
   hashes:=private.fiscal_procurement_grn_hashes(f.grn_id,f.journal_id,(x->>'ledger_id')::bigint,(x->>'batch_id')::uuid,(x->>'stock_id')::uuid);
   IF hashes->>'ledger' IS DISTINCT FROM x->>'ledger_digest' OR hashes->>'transaction' IS DISTINCT FROM x->>'stock_digest'
   OR NOT EXISTS(SELECT 1 FROM public.inventory_ledger l WHERE l.id=(x->>'ledger_id')::bigint AND l.reference_type='purchase' AND l.reference_id=f.purchase_id
   AND l.branch_id=p_branch AND l.warehouse_id=p_wh AND l.product_id=(x->>'product')::uuid AND l.quantity=(x->>'quantity')::numeric AND l.total_cost=(x->>'value')::numeric AND l.created_at>=v_start AND l.created_at<v_end)
   THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROCUREMENT_REPORT_SOURCE_CHANGED'); END IF;
   IF x->>'product'=p_product::text THEN qty:=qty+(x->>'quantity')::numeric;value:=value+(x->>'value')::numeric; END IF;
  END LOOP;
 END LOOP;
 RETURN jsonb_build_object('success',true,'recorded_receipt_available',n>0,'recorded_receipts',n,'completed_receipts',full_docs,
 'recorded_quantity',CASE WHEN n>0 THEN qty END,'recorded_value',CASE WHEN n>0 THEN value END,'opening_assessed',false,'full_balance',false);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_recorded_procurement_grn_movements(uuid,uuid,uuid,uuid,date) FROM PUBLIC,anon,authenticated,service_role;
DO $report$
DECLARE d text;anchor constant text:=$m$'recorded_raw_direct_adjustment_movement',CASE WHEN side='new' AND v_kind='raw' AND p_warehouse_id IS NOT NULL THEN private.fiscal_recorded_raw_direct_adjustments(r.id,p_branch_id,p_warehouse_id,p_item_id,p_to) ELSE NULL END,'full_quantity',NULL,'full_value',NULL);$m$;
BEGIN
 d:=pg_get_functiondef('public.get_fiscal_recorded_financial_archive(uuid,date,date,text,uuid,text,uuid,uuid)'::regprocedure);
 IF cardinality(string_to_array(d,anchor))<>2 THEN RAISE EXCEPTION 'FISCAL_PROCUREMENT_REPORT_SOURCE_DRIFT'; END IF;
 EXECUTE replace(d,anchor,$m$'recorded_raw_direct_adjustment_movement',CASE WHEN side='new' AND v_kind='raw' AND p_warehouse_id IS NOT NULL THEN private.fiscal_recorded_raw_direct_adjustments(r.id,p_branch_id,p_warehouse_id,p_item_id,p_to) ELSE NULL END,
 'recorded_procurement_grn_movement',CASE WHEN side='new' AND v_kind='product' AND p_warehouse_id IS NOT NULL THEN private.fiscal_recorded_procurement_grn_movements(r.id,p_branch_id,p_warehouse_id,p_item_id,p_to) ELSE NULL END,'full_quantity',NULL,'full_value',NULL);$m$);
END $report$;
COMMIT;
