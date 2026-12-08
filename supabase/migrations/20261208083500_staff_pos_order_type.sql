-- Staff is a sixth POS type, not an alias of takeaway.
-- No automatic grants, pricing changes, data backfills, or accounting changes.
BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='30s';

DO $guard$
DECLARE v_definition text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO v_definition
  FROM pg_constraint
  WHERE conrelid='public.orders'::regclass AND conname='orders_order_type_check';
  IF v_definition IS NULL OR v_definition NOT ILIKE '%dine_in%'
     OR v_definition NOT ILIKE '%takeaway%' OR v_definition NOT ILIKE '%drive_thru%'
     OR v_definition NOT ILIKE '%delivery%' OR v_definition NOT ILIKE '%online%'
     OR v_definition ILIKE '%staff%' THEN
    RAISE EXCEPTION 'STAFF_ORDER_TYPE_CONSTRAINT_DRIFT';
  END IF;
  ALTER TABLE public.orders DROP CONSTRAINT orders_order_type_check;
  ALTER TABLE public.orders ADD CONSTRAINT orders_order_type_check
    CHECK (order_type IN ('dine_in','takeaway','drive_thru','delivery','online','staff'));
  ALTER TABLE public.orders ADD CONSTRAINT staff_orders_no_table
    CHECK (order_type IS DISTINCT FROM 'staff' OR table_id IS NULL);
END;
$guard$;

CREATE OR REPLACE FUNCTION public._pos_order_type_allowed(p_type text,p_table_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER
SET search_path=public,pg_temp AS $fn$
  SELECT COALESCE(
    p_type IN ('dine_in','takeaway','drive_thru','delivery','online','staff')
    AND (p_table_id IS NULL OR p_type='dine_in')
    AND public.can_permission('pos.order.' || p_type),false);
$fn$;

-- Existing generic order guards may permit direct inserts for payment operators.
-- Require the Staff capability for every authenticated creation/conversion,
-- including structural or direct SQL creation, without changing other types.
CREATE FUNCTION private.guard_staff_order_creation() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path=public,pg_temp AS $fn$
BEGIN
  IF NEW.order_type='staff' THEN
    IF NEW.table_id IS NOT NULL THEN RAISE EXCEPTION 'STAFF_ORDER_TABLE_FORBIDDEN'; END IF;
    IF TG_OP='INSERT' OR OLD.order_type IS DISTINCT FROM NEW.order_type THEN
      IF auth.uid() IS NOT NULL AND NOT public.can_permission('pos.order.staff') THEN
        RAISE EXCEPTION 'PERMISSION_DENIED:pos.order.staff';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$fn$;
REVOKE ALL ON FUNCTION private.guard_staff_order_creation() FROM PUBLIC,anon,authenticated;
-- PostgreSQL fires same-kind triggers in name order. Run the specific Staff
-- rejection before the generic POS permission trigger so its code is actionable.
CREATE TRIGGER a00_staff_order_creation
  BEFORE INSERT OR UPDATE OF order_type,table_id ON public.orders
  FOR EACH ROW EXECUTE FUNCTION private.guard_staff_order_creation();

-- Both single and split settlement converge on this authoritative core.
-- Existing staff orders may be paid by someone with the existing payment
-- permission; a direct staff sale without an order requires Staff permission.
DO $patch$
DECLARE
  v_def text:=pg_get_functiondef('public._process_sale_core(text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,numeric,text,text,jsonb,uuid,text,uuid,uuid,integer)'::regprocedure);
  v_old text:=$old$    IF p_items IS NULL OR jsonb_array_length(p_items) = 0 THEN$old$;
  v_new text:=$new$    IF p_order_type='staff' THEN
      IF p_table_id IS NOT NULL THEN
        RETURN jsonb_build_object('success',false,'error','STAFF_ORDER_TABLE_FORBIDDEN');
      END IF;
      IF p_order_id IS NULL AND NOT public.can_permission('pos.order.staff') THEN
        RETURN jsonb_build_object('success',false,'error','PERMISSION_DENIED','permission','pos.order.staff');
      END IF;
    END IF;
    IF p_items IS NULL OR jsonb_array_length(p_items) = 0 THEN$new$;
BEGIN
  IF (length(v_def)-length(replace(v_def,v_old,'')))/length(v_old)<>1 THEN
    RAISE EXCEPTION 'STAFF_SALE_CORE_BASELINE_DRIFT';
  END IF;
  EXECUTE replace(v_def,v_old,v_new);
END;
$patch$;

-- Dispatch print requires a validated source order and its per-type permission.
DO $patch$
DECLARE
  v_def text:=pg_get_functiondef('public.enqueue_cloud_kitchen_print(uuid,text,jsonb,text)'::regprocedure);
  v_old text:=$old$OR public.can_permission('pos.order.delivery')$old$;
  v_new text:=$new$OR public.can_permission('pos.order.delivery') OR public.can_permission('pos.order.staff')$new$;
BEGIN
  IF (length(v_def)-length(replace(v_def,v_old,'')))/length(v_old)<>1 THEN
    RAISE EXCEPTION 'STAFF_PRINT_BASELINE_DRIFT';
  END IF;
  EXECUTE replace(v_def,v_old,v_new);
END;
$patch$;
COMMIT;
