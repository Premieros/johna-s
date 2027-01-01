-- Exact direct warehouse raw adjustment at recorded approved price.
-- Deliberately separate from count, legacy branch-total adjustment and opening.
-- Independent readiness false; no production grant/application.
BEGIN;
CREATE FUNCTION private.fiscal_raw_direct_adjustment_ready(p_org uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$SELECT false$$;
CREATE TABLE private.fiscal_raw_direct_adjustment_receipt(
 operation_id uuid PRIMARY KEY,receipt_id uuid NOT NULL REFERENCES private.fiscal_prospective_receipt(id),
 organization_id uuid NOT NULL REFERENCES public.organizations(id),branch_id uuid NOT NULL REFERENCES public.branches(id),
 warehouse_id uuid NOT NULL REFERENCES public.warehouses(id),raw_material_id uuid NOT NULL REFERENCES public.raw_materials(id),
 unit_id uuid NOT NULL REFERENCES public.measurement_units(id),actor_id uuid NOT NULL REFERENCES public.users(id),work_date date NOT NULL,
 window_start timestamptz NOT NULL,window_end timestamptz NOT NULL,
 request jsonb NOT NULL,price_source jsonb NOT NULL,price_source_digest text NOT NULL,before_batch_digest text NOT NULL,
 before_quantity numeric NOT NULL,after_quantity numeric NOT NULL,approved_unit_cost numeric NOT NULL CHECK(approved_unit_cost>0),
 ledger_id bigint NOT NULL UNIQUE REFERENCES public.inventory_ledger(id),journal_id uuid NOT NULL UNIQUE REFERENCES public.journal_entries(id),
 batch_id uuid NOT NULL REFERENCES public.raw_material_batches(id),ledger_digest text NOT NULL,journal_digest text NOT NULL,journal_lines_digest text NOT NULL,
 committed_revision bigint NOT NULL,result jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 CHECK(before_quantity>=0 AND after_quantity>=0 AND before_quantity<>after_quantity),CHECK(window_start<window_end)
);
ALTER TABLE private.fiscal_raw_direct_adjustment_receipt ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_raw_direct_adjustment_receipt FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_raw_direct_adjustment_receipt_immutable BEFORE UPDATE OR DELETE ON private.fiscal_raw_direct_adjustment_receipt FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE FUNCTION private.fiscal_raw_direct_adjustment_price_source(p_branch uuid,p_raw uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE summary record;source jsonb;cost numeric;kind text;priced timestamptz;ref text;asof timestamptz:=statement_timestamp();
BEGIN
 IF NOT private.fiscal_raw_count_price_sources_current()
 OR md5(pg_get_functiondef('private.resolve_approved_raw_prices(uuid,uuid[],timestamp with time zone,boolean)'::regprocedure))<>'6167512d1b6f9a401931230dae534373'
 OR md5(pg_get_functiondef('private.raw_approved_price_visible_mode(text,text,uuid,uuid,uuid,boolean)'::regprocedure))<>'5d334003c395d35233118ad033fbe060'
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_DIRECT_APPROVED_SOURCE_DRIFT'); END IF;
 SELECT * INTO summary FROM private.stock_count_raw_price(p_branch,ARRAY[p_raw],asof);
 IF NOT FOUND OR summary.unit_cost IS NULL OR summary.unit_cost<=0 OR summary.price_source NOT IN('purchase','pricing','stock_count')
 OR summary.priced_at IS NULL OR summary.priced_at>asof OR NULLIF(btrim(summary.reference_number),'') IS NULL
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_DIRECT_APPROVED_PRICE_UNAVAILABLE'); END IF;
 -- Exact same canonical winner and eligibility; persist actual source,
 -- including purchase-unit normalization, not just a guessed catalog cost.
 SELECT to_jsonb(c),CASE WHEN c.source_kind='purchase_items' THEN (norm.value->>'stock_unit_cost')::numeric(18,6) ELSE c.unit_cost::numeric(18,6) END,
  CASE WHEN c.source_kind IN('inventory_ledger','purchase_items') THEN 'purchase' WHEN c.source_kind='stock_count_items' THEN 'stock_count' ELSE 'pricing' END,c.priced_at,c.reference_number
 INTO source,cost,kind,priced,ref
 FROM private.raw_approved_price_read_model c
 LEFT JOIN LATERAL(SELECT public._normalize_raw_purchase_uom(c.raw_material_id,c.purchase_quantity,c.unit_cost,c.purchase_unit) AS value WHERE c.source_kind='purchase_items') norm ON true
 WHERE c.branch_id=p_branch AND c.raw_material_id=p_raw AND c.priced_at<=asof
 AND private.raw_approved_price_visible_mode(c.source_kind,c.source_id,c.parent_id,c.raw_material_id,c.branch_id,true)
 AND (c.source_kind<>'purchase_items' OR (COALESCE((norm.value->>'success')::boolean,false) AND COALESCE((norm.value->>'stock_unit_cost')::numeric,0)>0))
 ORDER BY c.priced_at DESC NULLS LAST,c.source_rank,c.reference_number DESC NULLS LAST,c.event_id DESC LIMIT 1;
 IF NOT FOUND OR cost IS DISTINCT FROM summary.unit_cost OR kind IS DISTINCT FROM summary.price_source OR priced IS DISTINCT FROM summary.priced_at OR ref IS DISTINCT FROM summary.reference_number
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_DIRECT_APPROVED_PRICE_UNAVAILABLE'); END IF;
 RETURN jsonb_build_object('success',true,'source',source,'source_digest',md5(source::text),'price',cost,'price_source',kind,'price_at',priced,'price_ref',ref);
END; $$;
CREATE FUNCTION private.fiscal_raw_direct_batches_digest(p_branch uuid,p_raw uuid,p_exclude uuid)
RETURNS text LANGUAGE sql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
 SELECT md5(COALESCE(jsonb_agg(to_jsonb(b) ORDER BY b.id)::text,'[]')) FROM public.raw_material_batches b WHERE b.raw_material_id=p_raw AND b.branch_id=p_branch AND (p_exclude IS NULL OR b.id<>p_exclude)
$$;
CREATE FUNCTION private.fiscal_raw_direct_adjustment_basis(p_branch uuid,p_wh uuid,p_raw uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE unit uuid;unit_name text;price jsonb;before numeric;branch_before numeric;mirror numeric;n integer;positive_n integer;batch_digest text;
BEGIN
 SELECT m.unit_id,COALESCE(u.symbol,u.name) INTO unit,unit_name FROM public.raw_materials m JOIN public.measurement_units u ON u.id=m.unit_id
 WHERE m.id=p_raw AND m.branch_id=p_branch AND m.is_active AND u.is_active;
 IF NOT FOUND OR NULLIF(btrim(unit_name),'') IS NULL OR NOT EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=p_wh AND w.branch_id=p_branch AND w.is_active)
 OR private.raw_last_price_enabled(p_branch,p_wh,p_raw) IS DISTINCT FROM true
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_DIRECT_COORDINATE_UNSUPPORTED'); END IF;
 IF EXISTS(SELECT 1 FROM public.raw_fifo_debts d WHERE d.raw_material_id=p_raw AND d.branch_id=p_branch AND d.settled_quantity<d.debt_quantity)
 OR EXISTS(SELECT 1 FROM public.raw_material_batches b LEFT JOIN public.warehouses w ON w.id=b.warehouse_id AND w.branch_id=p_branch WHERE b.raw_material_id=p_raw AND (b.branch_id IS DISTINCT FROM p_branch OR b.quantity<0 OR w.id IS NULL))
 OR EXISTS(SELECT 1 FROM public.raw_material_inventory i WHERE i.raw_material_id=p_raw AND i.branch_id IS DISTINCT FROM p_branch)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_DIRECT_STOCK_UNVERIFIED'); END IF;
 SELECT COALESCE(sum(b.quantity),0),count(*),count(*) FILTER(WHERE b.quantity>0)
 INTO before,n,positive_n FROM public.raw_material_batches b WHERE b.raw_material_id=p_raw AND b.branch_id=p_branch AND b.warehouse_id=p_wh;
 batch_digest:=private.fiscal_raw_direct_batches_digest(p_branch,p_raw,NULL);
 SELECT COALESCE(sum(quantity),0) INTO branch_before FROM public.raw_material_batches WHERE raw_material_id=p_raw AND branch_id=p_branch;
 SELECT i.quantity INTO mirror FROM public.raw_material_inventory i WHERE i.raw_material_id=p_raw AND i.branch_id=p_branch;
 IF n>500 OR mirror IS DISTINCT FROM branch_before
 OR before IS DISTINCT FROM(SELECT COALESCE(sum(quantity),0) FROM public.raw_material_warehouse_inventory WHERE raw_material_id=p_raw AND branch_id=p_branch AND warehouse_id=p_wh)
 OR before IS DISTINCT FROM(SELECT COALESCE(sum(quantity),0) FROM public.inventory_ledger WHERE raw_material_id=p_raw AND branch_id=p_branch AND warehouse_id=p_wh)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_DIRECT_STOCK_UNVERIFIED'); END IF;
 price:=private.fiscal_raw_direct_adjustment_price_source(p_branch,p_raw);
 IF price->>'success' IS DISTINCT FROM 'true' THEN RETURN price; END IF;
 RETURN price||jsonb_build_object('unit_id',unit,'unit_name',unit_name,'before',before,'branch_before',branch_before,'positive_lots',positive_n,'batch_digest',batch_digest);
END; $$;
CREATE FUNCTION private.fiscal_raw_direct_proof_hashes(p_ledger bigint,p_journal uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
 SELECT jsonb_build_object('ledger',(SELECT md5(to_jsonb(l)::text) FROM public.inventory_ledger l WHERE l.id=p_ledger),
 'journal',(SELECT md5(to_jsonb(j)::text) FROM public.journal_entries j WHERE j.id=p_journal),
 'lines',(SELECT md5(jsonb_agg(to_jsonb(l) ORDER BY l.id)::text) FROM public.journal_entry_lines l WHERE l.journal_entry_id=p_journal))
$$;
CREATE FUNCTION public.get_fiscal_raw_direct_adjustment_state(p_branch_id uuid,p_warehouse_id uuid,p_raw_material_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE;b jsonb;day date;
BEGIN
 IF auth.uid() IS NULL OR NOT public.can_permission('inventory.adjust') OR NOT public.can_permission('inventory.view') OR NOT public.can_permission('raw_materials.view')
 THEN RETURN jsonb_build_object('success',false,'error','NOT_ALLOWED'); END IF;
 IF p_branch_id IS NULL OR NOT public.user_may_access_branch(p_branch_id) THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
 SELECT * INTO r FROM private.fiscal_report_receipt_for_branch(p_branch_id);
 IF r.id IS NULL THEN RETURN jsonb_build_object('success',true,'mode','legacy','ready',false); END IF;
 IF NOT private.fiscal_report_receipt_scope_valid(p_branch_id,r.id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_RECEIPT_REQUIRED'); END IF;
 day:=private.fiscal_stage_current_fixed_date(r.organization_id,p_branch_id);
 IF day IS NULL OR day<=r.through_date OR day IS DISTINCT FROM CURRENT_DATE
 THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_RAW_DIRECT_DATE_UNVERIFIED'); END IF;
 IF private.fiscal_stage_ready(r.organization_id) IS NOT TRUE OR private.fiscal_raw_direct_adjustment_ready(r.organization_id) IS NOT TRUE
 THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error','FISCAL_RAW_DIRECT_NOT_READY'); END IF;
 b:=private.fiscal_raw_direct_adjustment_basis(p_branch_id,p_warehouse_id,p_raw_material_id);
 IF b->>'success' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',true,'mode','fiscal','ready',false,'error',b->>'error'); END IF;
 RETURN jsonb_build_object('success',true,'mode','fiscal','ready',true,'business_date',day,'branch_id',p_branch_id,'warehouse_id',p_warehouse_id,'raw_material_id',p_raw_material_id,
 'unit_id',b->'unit_id','unit_name',b->'unit_name','recorded_quantity',b->'before','approved_unit_cost',b->'price','price_source',b->'price_source','price_at',b->'price_at',
 'price_source_digest',b->'source_digest','stock_digest',b->'batch_digest','decrease_supported',b->'positive_lots'='1'::jsonb);
END; $$;
CREATE FUNCTION public.process_fiscal_raw_direct_adjustment(p_operation_id uuid,p_branch_id uuid,p_warehouse_id uuid,p_raw_material_id uuid,p_unit_id uuid,p_business_date date,
 p_expected_quantity numeric,p_new_quantity numeric,p_price_source_digest text,p_stock_digest text,p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE actor uuid:=auth.uid();r private.fiscal_prospective_receipt%ROWTYPE;old private.fiscal_raw_direct_adjustment_receipt%ROWTYPE;
 b jsonb;req jsonb;day date;locked jsonb;rev bigint;affected integer;start_at timestamptz;cutoff timestamptz;
 delta numeric;cost numeric;amount numeric;outcome jsonb;line public.inventory_ledger%ROWTYPE;lot public.raw_material_batches%ROWTYPE;
 bid uuid;before_lot jsonb;untouched_digest text;jid uuid;rm uuid;variance uuid;lines jsonb;debits numeric;credits numeric;rm_net numeric;var_net numeric;
 journal_hash text;journal_lines_hash text;after_digest text;reference text;hashes jsonb;
BEGIN
 IF actor IS NULL OR NOT public.can_permission('inventory.adjust') OR NOT public.can_permission('inventory.view') OR NOT public.can_permission('raw_materials.view')
 THEN RETURN jsonb_build_object('success',false,'error','NOT_ALLOWED'); END IF;
 IF p_branch_id IS NULL OR NOT public.user_may_access_branch(p_branch_id) THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
 SELECT * INTO r FROM private.fiscal_report_receipt_for_branch(p_branch_id);
 IF r.id IS NULL OR NOT private.fiscal_report_receipt_scope_valid(p_branch_id,r.id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_RECEIPT_REQUIRED'); END IF;
 IF p_operation_id IS NULL OR p_business_date IS NULL OR p_warehouse_id IS NULL OR p_raw_material_id IS NULL OR p_unit_id IS NULL
 OR p_expected_quantity IS NULL OR p_new_quantity IS NULL OR p_expected_quantity<0 OR p_new_quantity<0 OR p_expected_quantity=p_new_quantity
 OR p_expected_quantity>1000000 OR p_new_quantity>1000000 OR p_expected_quantity<>round(p_expected_quantity,4) OR p_new_quantity<>round(p_new_quantity,4)
 OR NOT COALESCE(p_price_source_digest~'^[0-9a-f]{32}$',false) OR NOT COALESCE(p_stock_digest~'^[0-9a-f]{32}$',false)
 OR p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 3 AND 500 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_DIRECT_INPUT_UNSUPPORTED'); END IF;
 req:=jsonb_build_object('date',p_business_date,'warehouse',p_warehouse_id,'raw',p_raw_material_id,'unit',p_unit_id,'expected',p_expected_quantity,'target',p_new_quantity,
 'price_digest',p_price_source_digest,'stock_digest',p_stock_digest,'reason',btrim(p_reason));
 locked:=private.fiscal_scope_revisions(r.organization_id,ARRAY[p_branch_id]);
 IF locked IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN'); END IF;
 PERFORM 1 FROM public.branch_settings WHERE branch_id=p_branch_id FOR SHARE;
 PERFORM 1 FROM public.business_day_state WHERE branch_id=p_branch_id FOR SHARE;
 day:=private.fiscal_stage_current_fixed_date(r.organization_id,p_branch_id);
 IF day IS NULL OR day<=r.through_date OR day IS DISTINCT FROM CURRENT_DATE OR day IS DISTINCT FROM p_business_date
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_DIRECT_DATE_UNVERIFIED'); END IF;
 PERFORM private.fiscal_assert_open_date(r.organization_id,p_branch_id,day);
 IF private.fiscal_stage_ready(r.organization_id) IS NOT TRUE OR private.fiscal_raw_direct_adjustment_ready(r.organization_id) IS NOT TRUE
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_DIRECT_NOT_READY'); END IF;
 SELECT * INTO old FROM private.fiscal_raw_direct_adjustment_receipt WHERE operation_id=p_operation_id;
 IF FOUND THEN
  IF old.receipt_id=r.id AND old.branch_id=p_branch_id AND old.actor_id=actor AND old.request=req THEN RETURN old.result||jsonb_build_object('replay',true); END IF;
  RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_DIRECT_OPERATION_CONFLICT');
 END IF;
 SELECT started_at INTO start_at FROM public.business_day_state WHERE branch_id=p_branch_id AND business_date=day;
 cutoff:=private.business_day_fixed_cutoff(p_branch_id,day);
 IF start_at IS NULL OR cutoff IS NULL OR start_at>=cutoff OR transaction_timestamp()<start_at OR statement_timestamp()>=cutoff
 OR (day=r.through_date+1 AND (NOT COALESCE(pg_input_is_valid(r.final_boundaries->p_branch_id::text->>'window_end','timestamp with time zone'),false) OR start_at IS DISTINCT FROM (r.final_boundaries->p_branch_id::text->>'window_end')::timestamptz))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_DIRECT_DATE_UNVERIFIED'); END IF;
 IF NOT public.user_may_access_branch(p_branch_id) OR NOT public.can_permission('inventory.adjust') OR NOT public.can_permission('inventory.view') OR NOT public.can_permission('raw_materials.view')
 OR NOT private.fiscal_report_receipt_scope_valid(p_branch_id,r.id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_CHANGED'); END IF;
 IF NOT pg_try_advisory_xact_lock(hashtextextended(p_raw_material_id::text||':'||p_branch_id::text,0)) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_DIRECT_STOCK_BUSY'); END IF;
 PERFORM 1 FROM public.raw_materials WHERE id=p_raw_material_id AND branch_id=p_branch_id AND is_active FOR SHARE;
 PERFORM 1 FROM public.raw_material_inventory WHERE raw_material_id=p_raw_material_id AND branch_id=p_branch_id FOR UPDATE;
 PERFORM 1 FROM public.raw_material_batches WHERE raw_material_id=p_raw_material_id AND branch_id=p_branch_id ORDER BY id FOR UPDATE;
 b:=private.fiscal_raw_direct_adjustment_basis(p_branch_id,p_warehouse_id,p_raw_material_id);
 IF b->>'success' IS DISTINCT FROM 'true' THEN RETURN b-'source'; END IF;
 IF b->>'source_digest' IS DISTINCT FROM p_price_source_digest OR b->>'batch_digest' IS DISTINCT FROM p_stock_digest
 OR (b->>'before')::numeric IS DISTINCT FROM p_expected_quantity OR b->>'unit_id' IS DISTINCT FROM p_unit_id::text
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_DIRECT_SOURCE_CHANGED'); END IF;
 delta:=p_new_quantity-p_expected_quantity;cost:=(b->>'price')::numeric;amount:=abs(delta)*cost;
 IF amount<=0 OR amount>=10000000000 OR amount IS DISTINCT FROM round(amount,2)
 OR (delta<0 AND (b->>'positive_lots')::integer<>1) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_DIRECT_AMOUNT_OR_LOT_UNSUPPORTED'); END IF;
 rm:=public.resolve_account_key(p_branch_id,'inventory_rm');variance:=public.resolve_account_key(p_branch_id,'stock_variance');
 IF rm IS NULL OR variance IS NULL OR rm=variance OR NOT EXISTS(SELECT 1 FROM public.chart_of_accounts a WHERE a.id=rm AND a.branch_id=p_branch_id AND a.code='1210' AND a.account_type='asset' AND a.is_active)
 OR NOT EXISTS(SELECT 1 FROM public.chart_of_accounts a WHERE a.id=variance AND a.branch_id=p_branch_id AND a.is_active)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_DIRECT_JOURNAL_UNVERIFIED'); END IF;
 IF EXISTS(SELECT 1 FROM public.inventory_ledger WHERE reference_type='raw_direct_adjustment' AND reference_id=p_operation_id)
 OR EXISTS(SELECT 1 FROM public.journal_entries WHERE reference_type='raw_direct_adjustment' AND reference_id=p_operation_id)
 OR EXISTS(SELECT 1 FROM public.raw_material_batches WHERE source_type='raw_direct_adjustment' AND source_id=p_operation_id)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_DIRECT_OPERATION_CONFLICT'); END IF;
 reference:='ADJ-'||p_operation_id::text;
 IF delta>0 THEN
  outcome:=private.raw_receive_approved_v2(p_raw_material_id,p_branch_id,p_warehouse_id,delta,cost,'adjustment','raw_direct_adjustment',p_operation_id,reference,actor,statement_timestamp(),transaction_timestamp(),NULL);
  IF outcome->>'success' IS DISTINCT FROM 'true' OR (outcome->>'quantity')::numeric IS DISTINCT FROM delta
  OR (outcome->>'approved_shortage_absorbed')::numeric IS DISTINCT FROM 0 OR (outcome->>'approved_price_variance_posted')::numeric IS DISTINCT FROM 0 OR outcome->>'journal_entry_id' IS NOT NULL
  THEN RAISE EXCEPTION 'FISCAL_RAW_DIRECT_CANONICAL_RECEIPT_UNVERIFIED'; END IF;
  SELECT * INTO STRICT lot FROM public.raw_material_batches WHERE source_type='raw_direct_adjustment' AND source_id=p_operation_id;
  bid:=lot.id;
  IF lot.raw_material_id<>p_raw_material_id OR lot.branch_id<>p_branch_id OR lot.warehouse_id<>p_warehouse_id OR lot.quantity<>delta OR lot.unit_cost<>cost THEN RAISE EXCEPTION 'FISCAL_RAW_DIRECT_LOT_UNVERIFIED'; END IF;
  after_digest:=private.fiscal_raw_direct_batches_digest(p_branch_id,p_raw_material_id,bid);
  IF after_digest IS DISTINCT FROM b->>'batch_digest' THEN RAISE EXCEPTION 'FISCAL_RAW_DIRECT_LOT_UNVERIFIED'; END IF;
 ELSE
  SELECT * INTO STRICT lot FROM public.raw_material_batches WHERE raw_material_id=p_raw_material_id AND branch_id=p_branch_id AND warehouse_id=p_warehouse_id AND quantity>0;
  bid:=lot.id;before_lot:=to_jsonb(lot);untouched_digest:=private.fiscal_raw_direct_batches_digest(p_branch_id,p_raw_material_id,bid);
  outcome:=private.raw_issue_approved_v2(p_raw_material_id,p_branch_id,p_warehouse_id,-delta,'adjustment','raw_direct_adjustment',p_operation_id,reference,actor,statement_timestamp(),transaction_timestamp(),NULL);
  IF outcome->>'success' IS DISTINCT FROM 'true' OR (outcome->>'removed')::numeric IS DISTINCT FROM -delta OR (outcome->>'oversold')::numeric IS DISTINCT FROM 0
  OR (outcome->>'avg_cost')::numeric IS DISTINCT FROM cost OR outcome->>'approved_price_source' IS DISTINCT FROM b->>'price_source'
  OR (outcome->>'approved_price_at')::timestamptz IS DISTINCT FROM (b->>'price_at')::timestamptz OR outcome->>'approved_price_ref' IS DISTINCT FROM b->>'price_ref'
  THEN RAISE EXCEPTION 'FISCAL_RAW_DIRECT_CANONICAL_ISSUE_UNVERIFIED'; END IF;
  SELECT * INTO STRICT lot FROM public.raw_material_batches WHERE id=bid;
  IF lot.quantity IS DISTINCT FROM (before_lot->>'quantity')::numeric+delta OR (to_jsonb(lot)-'quantity') IS DISTINCT FROM (before_lot-'quantity') OR private.fiscal_raw_direct_batches_digest(p_branch_id,p_raw_material_id,bid) IS DISTINCT FROM untouched_digest
  THEN RAISE EXCEPTION 'FISCAL_RAW_DIRECT_LOT_UNVERIFIED'; END IF;
 END IF;
 SELECT * INTO STRICT line FROM public.inventory_ledger WHERE reference_type='raw_direct_adjustment' AND reference_id=p_operation_id;
 IF line.branch_id<>p_branch_id OR line.warehouse_id<>p_warehouse_id OR line.raw_material_id<>p_raw_material_id OR line.product_id IS NOT NULL OR line.entry_type<>'adjustment'
 OR line.quantity IS DISTINCT FROM delta OR line.unit_cost IS DISTINCT FROM cost OR line.total_cost IS DISTINCT FROM delta*cost OR line.before_qty IS DISTINCT FROM p_expected_quantity OR line.after_qty IS DISTINCT FROM p_new_quantity
 OR line.batch_number IS DISTINCT FROM lot.batch_number OR line.created_by IS DISTINCT FROM actor OR line.reference_number IS DISTINCT FROM reference OR line.created_at<start_at OR line.created_at>=cutoff
 OR (delta<0 AND (line.approved_cost_basis IS DISTINCT FROM 'approved_last_known' OR line.approved_price_source IS DISTINCT FROM b->>'price_source' OR line.approved_price_at IS DISTINCT FROM (b->>'price_at')::timestamptz OR line.approved_price_ref IS DISTINCT FROM b->>'price_ref'))
 OR (delta>0 AND outcome->>'receipt_ledger_id' IS DISTINCT FROM line.id::text)
 THEN RAISE EXCEPTION 'FISCAL_RAW_DIRECT_LEDGER_UNVERIFIED'; END IF;
 IF (SELECT COALESCE(sum(quantity),0) FROM public.raw_material_warehouse_inventory WHERE raw_material_id=p_raw_material_id AND branch_id=p_branch_id AND warehouse_id=p_warehouse_id) IS DISTINCT FROM p_new_quantity
 OR (SELECT quantity FROM public.raw_material_inventory WHERE raw_material_id=p_raw_material_id AND branch_id=p_branch_id) IS DISTINCT FROM (b->>'branch_before')::numeric+delta
 OR EXISTS(SELECT 1 FROM public.raw_material_batches WHERE raw_material_id=p_raw_material_id AND branch_id=p_branch_id AND quantity<0)
 THEN RAISE EXCEPTION 'FISCAL_RAW_DIRECT_STOCK_UNVERIFIED'; END IF;
 IF private.fiscal_raw_direct_adjustment_price_source(p_branch_id,p_raw_material_id)->>'source_digest' IS DISTINCT FROM p_price_source_digest THEN RAISE EXCEPTION 'FISCAL_RAW_DIRECT_SOURCE_CHANGED'; END IF;
 lines:=jsonb_build_array(jsonb_build_object('account_key','inventory_rm','debit',greatest(delta*cost,0),'credit',greatest(-delta*cost,0),'note',btrim(p_reason)),
 jsonb_build_object('account_key','stock_variance','debit',greatest(-delta*cost,0),'credit',greatest(delta*cost,0),'note',btrim(p_reason)));
 jid:=public._post_journal_entry(p_branch_id,'raw_direct_adjustment',p_operation_id,reference,'Raw stock adjustment',lines);
 IF jid IS NULL OR NOT EXISTS(SELECT 1 FROM public.journal_entries WHERE id=jid AND reference_type='raw_direct_adjustment' AND reference_id=p_operation_id AND branch_id=p_branch_id AND entry_date=day)
 OR private.fiscal_stage_current_fixed_date(r.organization_id,p_branch_id) IS DISTINCT FROM day THEN RAISE EXCEPTION 'FISCAL_RAW_DIRECT_JOURNAL_UNVERIFIED'; END IF;
 SELECT sum(debit),sum(credit),sum(debit-credit) FILTER(WHERE account_id=rm),sum(credit-debit) FILTER(WHERE account_id=variance),md5(jsonb_agg(to_jsonb(l) ORDER BY l.id)::text)
 INTO debits,credits,rm_net,var_net,journal_lines_hash FROM public.journal_entry_lines l WHERE journal_entry_id=jid;
 IF debits IS DISTINCT FROM amount OR credits IS DISTINCT FROM amount OR rm_net IS DISTINCT FROM delta*cost OR var_net IS DISTINCT FROM delta*cost
 OR (SELECT count(*) FROM public.journal_entry_lines WHERE journal_entry_id=jid)<>2 THEN RAISE EXCEPTION 'FISCAL_RAW_DIRECT_JOURNAL_UNVERIFIED'; END IF;
 hashes:=private.fiscal_raw_direct_proof_hashes(line.id,jid);journal_hash:=hashes->>'journal';journal_lines_hash:=hashes->>'lines';
 IF hashes->>'ledger' IS NULL OR journal_hash IS NULL OR journal_lines_hash IS NULL THEN RAISE EXCEPTION 'FISCAL_RAW_DIRECT_SOURCE_UNVERIFIED'; END IF;
 rev:=(locked->>p_branch_id::text)::bigint;
 UPDATE private.fiscal_period_registry f SET evidence_revision=evidence_revision+1 WHERE f.organization_id=r.organization_id AND f.branch_id=p_branch_id AND f.evidence_revision=rev;
 GET DIAGNOSTICS affected=ROW_COUNT;IF affected<>1 THEN RAISE EXCEPTION 'FISCAL_SCOPE_UNKNOWN'; END IF;
 outcome:=jsonb_build_object('success',true,'replay',false,'operation_id',p_operation_id,'recorded_quantity',p_new_quantity,'approved_unit_cost',cost,'quantity_delta',delta,'movement_value',delta*cost,'committed_revision',rev+1);
 INSERT INTO private.fiscal_raw_direct_adjustment_receipt(operation_id,receipt_id,organization_id,branch_id,warehouse_id,raw_material_id,unit_id,actor_id,work_date,window_start,window_end,request,price_source,price_source_digest,before_batch_digest,before_quantity,after_quantity,approved_unit_cost,ledger_id,journal_id,batch_id,ledger_digest,journal_digest,journal_lines_digest,committed_revision,result)
 VALUES(p_operation_id,r.id,r.organization_id,p_branch_id,p_warehouse_id,p_raw_material_id,p_unit_id,actor,day,start_at,cutoff,req,b->'source',b->>'source_digest',b->>'batch_digest',p_expected_quantity,p_new_quantity,cost,line.id,jid,bid,hashes->>'ledger',journal_hash,journal_lines_hash,rev+1,outcome);
 RETURN outcome;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_raw_direct_adjustment_ready(uuid),private.fiscal_raw_direct_adjustment_price_source(uuid,uuid),private.fiscal_raw_direct_adjustment_basis(uuid,uuid,uuid),private.fiscal_raw_direct_batches_digest(uuid,uuid,uuid),private.fiscal_raw_direct_proof_hashes(bigint,uuid),
 public.get_fiscal_raw_direct_adjustment_state(uuid,uuid,uuid),public.process_fiscal_raw_direct_adjustment(uuid,uuid,uuid,uuid,uuid,date,numeric,numeric,text,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_fiscal_raw_direct_adjustment_state(uuid,uuid,uuid),public.process_fiscal_raw_direct_adjustment(uuid,uuid,uuid,uuid,uuid,date,numeric,numeric,text,text,text) TO authenticated;
CREATE FUNCTION private.fiscal_recorded_raw_direct_adjustments(p_receipt uuid,p_branch uuid,p_wh uuid,p_raw uuid,p_day date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
-- Preserve the canonical saved-close digest timezone; individual proof hashes normalize UTC separately.
DECLARE r private.fiscal_prospective_receipt%ROWTYPE;f private.fiscal_raw_direct_adjustment_receipt%ROWTYPE;hashes jsonb;n integer:=0;qty numeric:=0;value numeric:=0;v_start timestamptz;v_end timestamptz;
BEGIN
 IF auth.uid() IS NULL OR NOT public.can_review_fiscal_period(p_branch) OR NOT public.user_may_access_branch(p_branch) OR NOT public.can_permission('inventory.ledger.view')
 OR NOT public.can_permission('inventory.view') OR NOT public.can_permission('warehouses.view') OR NOT public.can_permission('raw_materials.view')
 OR p_wh IS NULL OR p_raw IS NULL OR p_day IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_DIRECT_REPORT_ACCESS_REQUIRED'); END IF;
 SELECT * INTO r FROM private.fiscal_prospective_receipt WHERE id=p_receipt;
 IF NOT FOUND OR NOT private.fiscal_stage_owner(r.organization_id) OR NOT private.fiscal_report_receipt_scope_valid(p_branch,r.id)
 OR p_day<>r.through_date+1 OR private.fiscal_old_daily_report_guard(p_branch,r.through_date,NULL)->>'success' IS DISTINCT FROM 'true'
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_DIRECT_REPORT_BOUNDARY_UNVERIFIED'); END IF;
 IF NOT COALESCE(pg_input_is_valid(r.final_boundaries->p_branch::text->>'window_end','timestamp with time zone'),false)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_DIRECT_REPORT_WINDOW_UNVERIFIED'); END IF;
 v_start:=(r.final_boundaries->p_branch::text->>'window_end')::timestamptz;
 SELECT min(window_end) INTO v_end FROM private.fiscal_raw_direct_adjustment_receipt WHERE receipt_id=r.id AND organization_id=r.organization_id AND branch_id=p_branch AND warehouse_id=p_wh AND raw_material_id=p_raw AND work_date=p_day;
 IF v_end IS NULL THEN
  IF EXISTS(SELECT 1 FROM public.inventory_ledger l WHERE l.branch_id=p_branch AND l.warehouse_id=p_wh AND l.raw_material_id=p_raw AND l.reference_type='raw_direct_adjustment' AND l.created_at>=v_start AND NOT EXISTS(SELECT 1 FROM private.fiscal_raw_direct_adjustment_receipt x WHERE x.ledger_id=l.id AND x.organization_id=r.organization_id AND x.branch_id=p_branch AND x.warehouse_id=p_wh AND x.raw_material_id=p_raw))
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_DIRECT_REPORT_UNBOUND_MOVEMENT'); END IF;
 ELSE
 IF v_start>=v_end OR EXISTS(SELECT 1 FROM private.fiscal_raw_direct_adjustment_receipt x WHERE x.receipt_id=r.id AND x.organization_id=r.organization_id AND x.branch_id=p_branch AND x.warehouse_id=p_wh AND x.raw_material_id=p_raw AND x.work_date=p_day AND (x.window_start<>v_start OR x.window_end<>v_end)) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_DIRECT_REPORT_WINDOW_UNVERIFIED'); END IF;
 IF EXISTS(SELECT 1 FROM public.inventory_ledger l WHERE l.branch_id=p_branch AND l.warehouse_id=p_wh AND l.raw_material_id=p_raw
 AND l.reference_type='raw_direct_adjustment' AND l.created_at>=v_start AND l.created_at<v_end
 AND NOT EXISTS(SELECT 1 FROM private.fiscal_raw_direct_adjustment_receipt x WHERE x.ledger_id=l.id AND x.receipt_id=r.id AND x.work_date=p_day))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_DIRECT_REPORT_UNBOUND_MOVEMENT'); END IF;
 END IF;
 FOR f IN SELECT * FROM private.fiscal_raw_direct_adjustment_receipt WHERE receipt_id=r.id AND organization_id=r.organization_id AND branch_id=p_branch AND warehouse_id=p_wh AND raw_material_id=p_raw AND work_date=p_day ORDER BY operation_id LOOP
  n:=n+1;IF n>500 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_DIRECT_REPORT_LIMIT'); END IF;
  hashes:=private.fiscal_raw_direct_proof_hashes(f.ledger_id,f.journal_id);
  IF md5(f.price_source::text) IS DISTINCT FROM f.price_source_digest OR f.request->>'price_digest' IS DISTINCT FROM f.price_source_digest
  OR hashes->>'ledger' IS DISTINCT FROM f.ledger_digest OR hashes->>'journal' IS DISTINCT FROM f.journal_digest OR hashes->>'lines' IS DISTINCT FROM f.journal_lines_digest
  OR NOT EXISTS(SELECT 1 FROM public.inventory_ledger l WHERE l.id=f.ledger_id AND l.reference_type='raw_direct_adjustment' AND l.reference_id=f.operation_id AND l.branch_id=p_branch AND l.warehouse_id=p_wh AND l.raw_material_id=p_raw AND l.quantity=f.after_quantity-f.before_quantity AND l.unit_cost=f.approved_unit_cost AND l.total_cost=(f.after_quantity-f.before_quantity)*f.approved_unit_cost AND l.created_at>=f.window_start AND l.created_at<f.window_end)
  OR NOT EXISTS(SELECT 1 FROM public.journal_entries j WHERE j.id=f.journal_id AND j.reference_type='raw_direct_adjustment' AND j.reference_id=f.operation_id AND j.branch_id=p_branch AND j.entry_date=p_day)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RAW_DIRECT_REPORT_SOURCE_CHANGED'); END IF;
  qty:=qty+f.after_quantity-f.before_quantity;value:=value+(f.after_quantity-f.before_quantity)*f.approved_unit_cost;
 END LOOP;
 RETURN jsonb_build_object('success',true,'recorded_adjustment_available',n>0,'recorded_adjustment_documents',n,'recorded_quantity_delta',CASE WHEN n>0 THEN qty END,
 'recorded_approved_movement_value',CASE WHEN n>0 THEN value END,'approved_price_basis',true,'opening_assessed',false,'full_balance',false);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_recorded_raw_direct_adjustments(uuid,uuid,uuid,uuid,date) FROM PUBLIC,anon,authenticated,service_role;
DO $direct_report$
DECLARE d text;anchor constant text:=$m$'recorded_raw_count_movement',CASE WHEN side='new' AND v_kind='raw' THEN proof ELSE NULL END,'full_quantity',NULL,'full_value',NULL);$m$;
BEGIN
 d:=pg_get_functiondef('public.get_fiscal_recorded_financial_archive(uuid,date,date,text,uuid,text,uuid,uuid)'::regprocedure);
 IF cardinality(string_to_array(d,anchor))<>2 THEN RAISE EXCEPTION 'FISCAL_RAW_DIRECT_REPORT_BINDING_DRIFT'; END IF;
 EXECUTE replace(d,anchor,$m$'recorded_raw_count_movement',CASE WHEN side='new' AND v_kind='raw' THEN proof ELSE NULL END,
 'recorded_raw_direct_adjustment_movement',CASE WHEN side='new' AND v_kind='raw' AND p_warehouse_id IS NOT NULL THEN private.fiscal_recorded_raw_direct_adjustments(r.id,p_branch_id,p_warehouse_id,p_item_id,p_to) ELSE NULL END,'full_quantity',NULL,'full_value',NULL);$m$);
END $direct_report$;
COMMIT;