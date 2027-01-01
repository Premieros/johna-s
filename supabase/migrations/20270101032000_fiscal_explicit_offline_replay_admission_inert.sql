-- No-receipt offline replay delegates the exact canonical path; after receipt only a matching committed cashier-owned operation is readable.
BEGIN;
DO $source$ DECLARE body text; BEGIN SELECT prosrc INTO STRICT body FROM pg_proc WHERE oid='public.process_sale_idempotent(text,text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,numeric,text,text,jsonb,uuid,text,uuid,uuid,integer)'::regprocedure; IF position($hash$v_request_hash := md5(jsonb_build_object(
    'branch_id',p_branch_id,
    'warehouse_id',p_warehouse_id,
    'customer_id',p_customer_id,
    'salesperson_id',p_salesperson_id,
    'subtotal',p_subtotal,
    'discount_amount',p_discount_amount,
    'discount_type',p_discount_type,
    'tax_amount',p_tax_amount,
    'bonus_amount',p_bonus_amount,
    'total',p_total,
    'paid_amount',p_paid_amount,
    'payment_method',p_payment_method,
    'status',p_status,
    'items',COALESCE(p_items,'[]'::jsonb),
    'shift_id',p_shift_id,
    'order_type',p_order_type,
    'table_id',p_table_id,
    'order_id',p_order_id,
    'guest_count',p_guest_count
  )::text);$hash$ IN body)=0 THEN RAISE EXCEPTION 'FISCAL_OFFLINE_CANONICAL_HASH_SOURCE_DRIFT'; END IF; END $source$;
CREATE FUNCTION public.process_offline_sale_idempotent(
  p_client_operation_key text,
  p_invoice_number text,
  p_branch_id uuid,
  p_warehouse_id uuid,
  p_customer_id uuid,
  p_salesperson_id uuid,
  p_subtotal numeric,
  p_discount_amount numeric,
  p_discount_type text,
  p_tax_amount numeric,
  p_bonus_amount numeric,
  p_total numeric,
  p_paid_amount numeric,
  p_payment_method text,
  p_status text,
  p_items jsonb,
  p_shift_id uuid,
  p_order_type text,
  p_table_id uuid,
  p_order_id uuid,
  p_guest_count integer,
  p_reconcile_only boolean
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE v_key text:=btrim(COALESCE(p_client_operation_key,''));v_uid uuid:=auth.uid();v_org uuid;v_request_hash text;v_existing private.pos_sale_idempotency%ROWTYPE;
BEGIN
 IF v_uid IS NULL THEN RETURN jsonb_build_object('success',false,'error','AUTH_REQUIRED'); END IF;
 IF p_branch_id IS NULL OR public.user_may_access_branch(p_branch_id) IS NOT TRUE THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
 IF public.can_permission('pos.payment.take') IS NOT TRUE THEN RETURN jsonb_build_object('success',false,'error','PERMISSION_DENIED','permission','pos.payment.take'); END IF;
 IF p_reconcile_only IS NULL OR char_length(v_key) NOT BETWEEN 16 AND 128 OR v_key !~ '^[A-Za-z0-9:_-]+$' THEN RETURN jsonb_build_object('success',false,'error','INVALID_CLIENT_OPERATION_KEY'); END IF;
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch_id AND is_active;
 IF v_org IS NULL THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
  v_request_hash := md5(jsonb_build_object(
    'branch_id',p_branch_id,
    'warehouse_id',p_warehouse_id,
    'customer_id',p_customer_id,
    'salesperson_id',p_salesperson_id,
    'subtotal',p_subtotal,
    'discount_amount',p_discount_amount,
    'discount_type',p_discount_type,
    'tax_amount',p_tax_amount,
    'bonus_amount',p_bonus_amount,
    'total',p_total,
    'paid_amount',p_paid_amount,
    'payment_method',p_payment_method,
    'status',p_status,
    'items',COALESCE(p_items,'[]'::jsonb),
    'shift_id',p_shift_id,
    'order_type',p_order_type,
    'table_id',p_table_id,
    'order_id',p_order_id,
    'guest_count',p_guest_count
  )::text);


 -- Exact same key/lock as the ordinary sale wrapper, including a race with an online request.
 PERFORM pg_advisory_xact_lock(hashtextextended('pos-sale:'||p_branch_id::text||':'||v_key,0));
 SELECT * INTO v_existing FROM private.pos_sale_idempotency WHERE branch_id=p_branch_id AND operation_key=v_key;
 IF FOUND THEN
  IF v_existing.operation_kind<>'normal' OR v_existing.request_hash IS DISTINCT FROM v_request_hash THEN
   RETURN jsonb_build_object('success',false,'error','IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD'); END IF;
  IF v_existing.created_by IS DISTINCT FROM v_uid OR NOT EXISTS(SELECT 1 FROM public.sales s WHERE s.id=v_existing.sale_id AND s.branch_id=p_branch_id AND s.cashier_id=v_uid) THEN
   RETURN jsonb_build_object('success',false,'error','IDEMPOTENCY_KEY_OWNER_MISMATCH'); END IF;
  IF v_existing.response->>'success' IS DISTINCT FROM 'true' OR v_existing.response->>'sale_id' IS DISTINCT FROM v_existing.sale_id::text THEN
   RETURN jsonb_build_object('success',false,'error','OFFLINE_SALE_SOURCE_UNVERIFIED'); END IF;
  RETURN v_existing.response||jsonb_build_object('idempotent_replay',true,'reconciled',true);
 END IF;
 IF p_reconcile_only THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OFFLINE_ORIGINAL_DATE_REQUIRED'); END IF;
 -- Offline source is explicit; an ordinary invoice number allocated online
 -- before losing connectivity is not proof that this is a new online sale.
 PERFORM 1 FROM public.organizations WHERE id=v_org AND is_active FOR KEY SHARE NOWAIT;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
 PERFORM 1 FROM private.fiscal_period_registry WHERE branch_id=p_branch_id AND organization_id=v_org FOR UPDATE NOWAIT;
 IF EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=v_org) THEN
  RETURN jsonb_build_object('success',false,'error','FISCAL_OFFLINE_ORIGINAL_DATE_REQUIRED'); END IF;
 RETURN public.process_sale_idempotent(p_client_operation_key,p_invoice_number,p_branch_id,p_warehouse_id,p_customer_id,p_salesperson_id,p_subtotal,p_discount_amount,p_discount_type,p_tax_amount,p_bonus_amount,p_total,p_paid_amount,p_payment_method,p_status,p_items,p_shift_id,p_order_type,p_table_id,p_order_id,p_guest_count);
EXCEPTION WHEN lock_not_available THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OFFLINE_BOUNDARY_BUSY');
END $$;
REVOKE ALL ON FUNCTION public.process_offline_sale_idempotent(text,text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,numeric,text,text,jsonb,uuid,text,uuid,uuid,integer,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.process_offline_sale_idempotent(text,text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,numeric,text,text,jsonb,uuid,text,uuid,uuid,integer,boolean) TO authenticated;
COMMIT;
