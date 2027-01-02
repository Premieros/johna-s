-- Existing canonical staged POS/order/shift/count writers cannot fall back
-- to an unbound legacy mutation once a receipt is present. No activation.
BEGIN;
DO $guard$
DECLARE item record; d text; anchor text; scope text;
BEGIN
 FOR item IN SELECT * FROM (VALUES
  ('private.fiscal_split_sale_stage_enter(uuid,uuid,uuid,text)','IF private.fiscal_split_sale_stage_ready(v_org) IS NOT TRUE OR private.fiscal_stage_ready(v_org) IS NOT TRUE THEN RETURN NULL; END IF;','p_branch','true'),
  ('private.fiscal_refund_stage_enter(uuid)',E'IF private.fiscal_refund_stage_ready(v_org) IS NOT TRUE\n OR private.fiscal_stage_ready(v_org) IS NOT TRUE THEN RETURN NULL; END IF;','v_branch','(public.is_pos_admin() OR public.can_permission(''refunds.approve'') OR public.can_permission(''sales.refund.create''))'),
  ('private.fiscal_payment_correction_enter(uuid)','IF NOT FOUND OR private.fiscal_stage_ready(v_org) IS NOT TRUE OR private.fiscal_payment_correction_ready(v_org) IS NOT TRUE THEN RETURN NULL; END IF;','v_branch','true'),
  ('private.fiscal_shift_open_stage_enter(uuid)','IF NOT FOUND OR private.fiscal_shift_open_stage_ready(v_org) IS NOT TRUE OR private.fiscal_stage_ready(v_org) IS NOT TRUE THEN RETURN NULL; END IF;','p_branch','public.can_permission(''shifts.open'')'),
  ('private.fiscal_shift_close_stage_enter(uuid)','IF NOT FOUND OR private.fiscal_stage_ready(v_org) IS NOT TRUE OR private.fiscal_shift_close_stage_ready(v_org) IS NOT TRUE THEN RETURN NULL; END IF;','v_branch','true'),
  ('private.fiscal_order_create_enter(uuid,text,uuid,uuid)','IF NOT FOUND OR private.fiscal_stage_ready(v_org) IS NOT TRUE OR private.fiscal_order_create_ready(v_org) IS NOT TRUE THEN RETURN NULL; END IF;','p_branch','p_actor IS NOT DISTINCT FROM auth.uid()'),
  ('private.fiscal_order_send_enter(uuid,uuid,uuid)','IF NOT FOUND OR private.fiscal_stage_ready(v_org) IS NOT TRUE OR private.fiscal_order_send_ready(v_org) IS NOT TRUE THEN RETURN NULL; END IF;','p_branch','(p_sent_by IS NULL OR p_sent_by=auth.uid())'),
  ('private.fiscal_order_edit_enter(uuid,text,uuid,uuid,text)','IF NOT FOUND OR private.fiscal_stage_ready(v_org) IS NOT TRUE OR private.fiscal_order_edit_ready(v_org) IS NOT TRUE THEN RETURN NULL; END IF;','v_branch','public.can_permission(''pos.order.edit'')'),
  ('private.fiscal_order_void_enter(uuid,uuid,numeric)','IF NOT FOUND OR private.fiscal_stage_ready(v_org) IS NOT TRUE OR private.fiscal_order_void_ready(v_org) IS NOT TRUE THEN RETURN NULL; END IF;','v_branch','true'),
  ('private.fiscal_product_count_apply_enter(uuid)','IF NOT FOUND OR private.fiscal_stage_ready(v_org) IS NOT TRUE OR private.fiscal_product_count_apply_ready(v_org) IS NOT TRUE THEN RETURN NULL; END IF;','v_branch','public.can_permission(''inventory.count.apply'') AND v_status=''approved''')
 ) t(sig,marker,branch_expr,permission_expr) LOOP
  d:=pg_get_functiondef(item.sig::regprocedure);
  anchor:=item.marker;
  IF cardinality(string_to_array(d,anchor))<>2 THEN RAISE EXCEPTION 'FISCAL_OPERATIONAL_WRITER_SOURCE_DRIFT: %',item.sig; END IF;
  scope:='IF auth.uid() IS NOT NULL AND public.user_may_access_branch('||item.branch_expr||') AND ('||item.permission_expr||') THEN PERFORM private.fiscal_refuse_unbound_stage_after_receipt(v_org,'||item.branch_expr||'); END IF; RETURN NULL;';
  EXECUTE replace(d,anchor,replace(anchor,'RETURN NULL;',scope));
 END LOOP;
END $guard$;
COMMIT;
