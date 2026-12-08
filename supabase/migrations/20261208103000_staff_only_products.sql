-- Employee-only catalog flag; existing products remain normal.
BEGIN;
SET LOCAL lock_timeout='3s';
ALTER TABLE public.products ADD COLUMN staff_only boolean NOT NULL DEFAULT false;

-- Replace the old RPC signature rather than leaving ambiguous default overloads.
DROP FUNCTION public.create_product(text,uuid,text,text,text,uuid,text,text,numeric,numeric,numeric,integer,numeric,numeric,numeric,text,boolean,jsonb,jsonb);
CREATE OR REPLACE FUNCTION public.create_product(p_name text, p_branch_id uuid, p_name_en text DEFAULT NULL::text, p_barcode text DEFAULT NULL::text, p_sku text DEFAULT NULL::text, p_category_id uuid DEFAULT NULL::uuid, p_description text DEFAULT NULL::text, p_image_url text DEFAULT NULL::text, p_cost_price numeric DEFAULT 0, p_sale_price numeric DEFAULT 0, p_wholesale_price numeric DEFAULT 0, p_low_stock_threshold integer DEFAULT 5, p_min_stock numeric DEFAULT 0, p_max_stock numeric DEFAULT 0, p_reorder_point numeric DEFAULT 0, p_product_type text DEFAULT 'ready'::text, p_is_active boolean DEFAULT true, p_units jsonb DEFAULT NULL::jsonb, p_unit_links jsonb DEFAULT NULL::jsonb, p_staff_only boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_effective_branch uuid;
  v_id uuid;
  v_units_count integer;
  v_base_count integer;
  v_links_count integer;
  v_item jsonb;
  v_unit_id uuid;
  v_quantity numeric;
  v_seen_units uuid[] := '{}'::uuid[];
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'AUTH_REQUIRED');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = auth.uid() AND u.is_active = true) THEN
    RETURN jsonb_build_object('success', false, 'error', 'USER_NOT_FOUND');
  END IF;
  IF NOT public.can_permission('products.create') THEN
    RETURN jsonb_build_object('success', false, 'error', 'PERMISSION_DENIED', 'permission', 'products.create');
  END IF;

  IF NULLIF(trim(coalesce(p_name, '')), '') IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'INVALID_INPUT');
  END IF;
  IF COALESCE(p_product_type, 'ready') NOT IN ('ready', 'manufactured') THEN
    RETURN jsonb_build_object('success', false, 'error', 'INVALID_PRODUCT_TYPE');
  END IF;
  IF COALESCE(p_cost_price, 0) < 0 OR COALESCE(p_sale_price, 0) < 0
     OR COALESCE(p_wholesale_price, 0) < 0 OR COALESCE(p_low_stock_threshold, 0) < 0
     OR COALESCE(p_min_stock, 0) < 0 OR COALESCE(p_max_stock, 0) < 0
     OR COALESCE(p_reorder_point, 0) < 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'INVALID_INPUT');
  END IF;
  IF p_category_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.categories c WHERE c.id = p_category_id) THEN
    RETURN jsonb_build_object('success', false, 'error', 'CATEGORY_NOT_FOUND');
  END IF;
  IF p_units IS NOT NULL AND jsonb_typeof(p_units) <> 'array' THEN
    RETURN jsonb_build_object('success', false, 'error', 'INVALID_UNITS');
  END IF;
  IF p_unit_links IS NOT NULL AND jsonb_typeof(p_unit_links) <> 'array' THEN
    RETURN jsonb_build_object('success', false, 'error', 'INVALID_UNIT_LINK');
  END IF;

  IF p_branch_id IS NOT NULL AND NOT public.user_may_access_branch(p_branch_id) THEN
    RETURN jsonb_build_object('success', false, 'error', 'BRANCH_MISMATCH');
  END IF;
  IF p_branch_id IS NOT NULL THEN
    v_effective_branch := p_branch_id;
  ELSE
    SELECT branch_id INTO v_effective_branch FROM public.users WHERE id = auth.uid();
  END IF;
  IF v_effective_branch IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'BRANCH_REQUIRED');
  END IF;

  IF p_units IS NOT NULL THEN
    SELECT count(*) INTO v_units_count FROM jsonb_array_elements(p_units);
    SELECT count(*) INTO v_base_count
    FROM jsonb_array_elements(p_units) AS t(u)
    WHERE COALESCE((t.u->>'is_base')::boolean, false);
    IF v_units_count = 0 OR v_base_count = 0 THEN
      RETURN jsonb_build_object('success', false, 'error', 'NO_BASE_UNIT');
    END IF;
  ELSE
    v_units_count := 0;
  END IF;

  IF p_unit_links IS NOT NULL THEN
    v_links_count := 0;
    FOR v_item IN SELECT value FROM jsonb_array_elements(p_unit_links)
    LOOP
      BEGIN
        v_unit_id := NULLIF(v_item->>'unit_id', '')::uuid;
        v_quantity := COALESCE((v_item->>'quantity')::numeric, 0);
      EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
        RETURN jsonb_build_object('success', false, 'error', 'INVALID_UNIT_LINK');
      END;
      IF v_unit_id IS NULL OR v_quantity <= 0 THEN
        RETURN jsonb_build_object('success', false, 'error', 'INVALID_UNIT_LINK');
      END IF;
      IF NOT EXISTS (SELECT 1 FROM public.inventory_units iu WHERE iu.id = v_unit_id) THEN
        RETURN jsonb_build_object('success', false, 'error', 'UNIT_NOT_FOUND');
      END IF;
      IF v_unit_id = ANY(v_seen_units) THEN
        RETURN jsonb_build_object('success', false, 'error', 'DUPLICATE_UNIT_LINK');
      END IF;
      v_seen_units := array_append(v_seen_units, v_unit_id);
      v_links_count := v_links_count + 1;
    END LOOP;
  ELSE
    v_links_count := 0;
  END IF;

  BEGIN
    INSERT INTO public.products (
      name, name_en, barcode, sku, category_id, description, image_url,
      cost_price, sale_price, wholesale_price, low_stock_threshold,
      min_stock, max_stock, reorder_point, product_type, is_active, branch_id, staff_only
    )
    VALUES (
      trim(p_name),
      NULLIF(trim(coalesce(p_name_en, '')), ''),
      NULLIF(trim(coalesce(p_barcode, '')), ''),
      NULLIF(trim(coalesce(p_sku, '')), ''),
      p_category_id,
      NULLIF(trim(coalesce(p_description, '')), ''),
      NULLIF(trim(coalesce(p_image_url, '')), ''),
      COALESCE(p_cost_price, 0), COALESCE(p_sale_price, 0), COALESCE(p_wholesale_price, 0),
      COALESCE(p_low_stock_threshold, 5), COALESCE(p_min_stock, 0), COALESCE(p_max_stock, 0),
      COALESCE(p_reorder_point, 0), p_product_type, COALESCE(p_is_active, true), v_effective_branch, COALESCE(p_staff_only,false)
    )
    RETURNING id INTO v_id;

    FOR v_item IN SELECT value FROM jsonb_array_elements(COALESCE(p_units, '[]'::jsonb))
    LOOP
      IF NULLIF(v_item->>'unit_name', '') IS NULL THEN
        CONTINUE;
      END IF;
      INSERT INTO public.product_units (
        product_id, unit_name, unit_name_en, conversion_factor,
        sale_price, cost_price, barcode, is_base
      ) VALUES (
        v_id,
        v_item->>'unit_name',
        COALESCE(v_item->>'unit_name_en', v_item->>'unit_name'),
        COALESCE((v_item->>'conversion_factor')::numeric, 1),
        COALESCE((v_item->>'sale_price')::numeric, 0),
        COALESCE((v_item->>'cost_price')::numeric, 0),
        NULLIF(v_item->>'barcode', ''),
        COALESCE((v_item->>'is_base')::boolean, false)
      );
    END LOOP;

    FOR v_item IN SELECT value FROM jsonb_array_elements(COALESCE(p_unit_links, '[]'::jsonb))
    LOOP
      INSERT INTO public.product_unit_links (product_id, unit_id, quantity)
      VALUES (v_id, (v_item->>'unit_id')::uuid, COALESCE((v_item->>'quantity')::numeric, 1));
    END LOOP;

    INSERT INTO public.audit_log(user_id, action, entity, entity_id, details, branch_id)
    VALUES (
      auth.uid(), 'PRODUCT_CREATED', 'product', v_id,
      jsonb_build_object(
        'name', trim(p_name), 'product_type', p_product_type,
        'units_count', v_units_count, 'unit_links_count', v_links_count,
        'has_unit_links', v_links_count > 0
      ),
      v_effective_branch
    );
  EXCEPTION
    WHEN unique_violation THEN
      RETURN jsonb_build_object('success', false, 'error', 'DUPLICATE_ROW');
    WHEN check_violation THEN
      RETURN jsonb_build_object('success', false, 'error', 'INVALID_INPUT');
    WHEN foreign_key_violation THEN
      RETURN jsonb_build_object('success', false, 'error', 'REFERENCED_ROW_MISSING');
  END;

  RETURN jsonb_build_object('success', true, 'product_id', v_id, 'branch_id', v_effective_branch, 'units', v_units_count, 'unit_links', v_links_count);
END;
$function$

REVOKE ALL ON FUNCTION public.create_product(text,uuid,text,text,text,uuid,text,text,numeric,numeric,numeric,integer,numeric,numeric,numeric,text,boolean,jsonb,jsonb,boolean) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.create_product(text,uuid,text,text,text,uuid,text,text,numeric,numeric,numeric,integer,numeric,numeric,numeric,text,boolean,jsonb,jsonb,boolean) TO authenticated,service_role;

-- All direct and RPC order-line writes, including transfers, must obey scope.
CREATE FUNCTION private.guard_staff_only_line() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $fn$
DECLARE v_staff boolean; v_type text;
BEGIN
  SELECT staff_only INTO v_staff FROM public.products WHERE id=NEW.product_id FOR SHARE;
  IF NOT COALESCE(v_staff,false) THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME='order_items' THEN
    SELECT order_type INTO v_type FROM public.orders WHERE id=NEW.order_id FOR SHARE;
  ELSE
    SELECT order_type INTO v_type FROM public.sales WHERE id=NEW.sale_id FOR SHARE;
  END IF;
  IF v_type IS DISTINCT FROM 'staff' THEN
    RAISE EXCEPTION 'STAFF_ONLY_PRODUCT';
  END IF;
  RETURN NEW;
END;
$fn$;
REVOKE ALL ON FUNCTION private.guard_staff_only_line() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER a00_staff_only_order_item BEFORE INSERT OR UPDATE OF product_id,order_id,quantity ON public.order_items FOR EACH ROW EXECUTE FUNCTION private.guard_staff_only_line();
CREATE TRIGGER a00_staff_only_sale_item BEFORE INSERT OR UPDATE OF product_id,sale_id ON public.sale_items FOR EACH ROW EXECUTE FUNCTION private.guard_staff_only_line();

CREATE FUNCTION private.guard_staff_only_order_type() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $fn$
BEGIN
  IF NEW.order_type IS DISTINCT FROM OLD.order_type AND NEW.order_type IS DISTINCT FROM 'staff' THEN
    IF TG_TABLE_NAME='orders' THEN
      IF EXISTS (SELECT 1 FROM public.order_items i JOIN public.products p ON p.id=i.product_id WHERE i.order_id=NEW.id AND p.staff_only) THEN RAISE EXCEPTION 'STAFF_ONLY_PRODUCT'; END IF;
    ELSE
      IF EXISTS (SELECT 1 FROM public.sale_items i JOIN public.products p ON p.id=i.product_id WHERE i.sale_id=NEW.id AND p.staff_only) THEN RAISE EXCEPTION 'STAFF_ONLY_PRODUCT'; END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$fn$;
REVOKE ALL ON FUNCTION private.guard_staff_only_order_type() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER a00_staff_only_order_type BEFORE UPDATE OF order_type ON public.orders FOR EACH ROW EXECUTE FUNCTION private.guard_staff_only_order_type();
CREATE TRIGGER a00_staff_only_sale_type BEFORE UPDATE OF order_type ON public.sales FOR EACH ROW EXECUTE FUNCTION private.guard_staff_only_order_type();

-- Avoid reclassifying a product still present in an ordinary active order.
CREATE FUNCTION private.guard_staff_only_product_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $fn$
BEGIN
  IF NEW.staff_only AND NOT OLD.staff_only AND EXISTS (
    SELECT 1 FROM public.order_items i JOIN public.orders o ON o.id=i.order_id
    WHERE i.product_id=NEW.id AND o.order_type IS DISTINCT FROM 'staff' AND o.status IN ('open','held')
  ) THEN RAISE EXCEPTION 'STAFF_ONLY_PRODUCT_ACTIVE_ORDER'; END IF;
  RETURN NEW;
END;
$fn$;
REVOKE ALL ON FUNCTION private.guard_staff_only_product_change() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER a00_staff_only_product_change BEFORE UPDATE OF staff_only ON public.products FOR EACH ROW EXECUTE FUNCTION private.guard_staff_only_product_change();
COMMIT;
