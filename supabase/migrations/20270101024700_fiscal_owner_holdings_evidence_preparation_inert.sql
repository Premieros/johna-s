-- Owner-held documentary evidence preparation against the exact current
-- selected-period review or separate late archive observation. No balance,
-- source row, opening, period seal or readiness is changed.
BEGIN;
CREATE TABLE private.fiscal_owner_holdings_evidence_scope(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL REFERENCES public.organizations(id),
 owner_id uuid NOT NULL REFERENCES public.users(id),entry_branch_id uuid NOT NULL REFERENCES public.branches(id),
 source_class text NOT NULL CHECK(source_class IN('selected_period_review','late_coordinate_review')),
 source_review_id uuid NOT NULL,source_digest text NOT NULL CHECK(source_digest~'^[0-9a-f]{32}$'),
 period_start date NOT NULL,through_date date NOT NULL,branch_scope uuid[] NOT NULL,
 request_id uuid NOT NULL,scope_digest text NOT NULL CHECK(scope_digest~'^[0-9a-f]{32}$'),
 coordinates jsonb NOT NULL CHECK(jsonb_typeof(coordinates)='array'),observed_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 UNIQUE(source_class,source_review_id,owner_id,request_id),UNIQUE(source_class,source_review_id,owner_id,entry_branch_id,scope_digest)
);
CREATE TABLE private.fiscal_owner_holdings_evidence_submission(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),scope_id uuid NOT NULL REFERENCES private.fiscal_owner_holdings_evidence_scope(id),
 owner_id uuid NOT NULL REFERENCES public.users(id),request_id uuid NOT NULL,scope_digest text NOT NULL,
 entries jsonb NOT NULL CHECK(jsonb_typeof(entries)='object'),submission_digest text NOT NULL CHECK(submission_digest~'^[0-9a-f]{32}$'),
 submitted_at timestamptz NOT NULL DEFAULT statement_timestamp(),UNIQUE(scope_id,request_id)
);
CREATE INDEX fiscal_owner_holdings_evidence_submission_scope_lookup ON private.fiscal_owner_holdings_evidence_submission(scope_id,owner_id,submitted_at DESC,id DESC);
ALTER TABLE private.fiscal_owner_holdings_evidence_scope ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.fiscal_owner_holdings_evidence_submission ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_owner_holdings_evidence_scope,private.fiscal_owner_holdings_evidence_submission FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_owner_holdings_evidence_scope_immutable BEFORE UPDATE OR DELETE ON private.fiscal_owner_holdings_evidence_scope
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE TRIGGER fiscal_owner_holdings_evidence_submission_immutable BEFORE UPDATE OR DELETE ON private.fiscal_owner_holdings_evidence_submission
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

CREATE FUNCTION private.fiscal_owner_holdings_review_source(p_branch uuid,p_class text,p_review uuid,p_digest text)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE org uuid;scope uuid[];selected private.fiscal_selected_period_owner_review%ROWTYPE;coverage private.fiscal_whole_scope_coverage%ROWTYPE;
 late private.fiscal_late_coordinate_review%ROWTYPE;a private.fiscal_late_observed_archive%ROWTYPE;verified jsonb;seed jsonb;
 start_on date;through_on date;
BEGIN
 IF NOT public.can_review_fiscal_period(p_branch) OR NOT private.fiscal_late_coordinate_permissions() OR p_review IS NULL
 OR p_digest IS NULL OR p_digest!~'^[0-9a-f]{32}$'
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_OWNER_REQUIRED'); END IF;
 SELECT organization_id INTO org FROM public.branches WHERE id=p_branch AND is_active;
 IF org IS NULL OR NOT private.fiscal_stage_owner(org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_OWNER_REQUIRED'); END IF;
 PERFORM 1 FROM public.organizations WHERE id=org AND is_active FOR UPDATE NOWAIT;
 IF NOT FOUND OR NOT private.fiscal_stage_owner(org) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_OWNER_REQUIRED'); END IF;
 SELECT array_agg(id ORDER BY id) INTO scope FROM public.branches WHERE organization_id=org;
 IF scope IS NULL OR EXISTS(SELECT 1 FROM public.branches WHERE organization_id=org AND (is_active IS DISTINCT FROM true OR NOT public.can_review_fiscal_period(id)))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_SCOPE_UNKNOWN'); END IF;
 IF p_class='selected_period_review' THEN
  SELECT * INTO selected FROM private.fiscal_selected_period_owner_review WHERE id=p_review AND organization_id=org AND owner_id=auth.uid() AND branch_id=p_branch AND source_digest=p_digest;
  IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_REVIEW_UNKNOWN'); END IF;
  verified:=public.get_fiscal_owner_period_review(p_branch,selected.period_start,selected.through_date,p_digest);
  IF verified->>'success' IS DISTINCT FROM 'true' OR verified->>'review_reference' IS DISTINCT FROM p_review::text
  OR verified->>'coverage_rechecked' IS DISTINCT FROM 'true' OR verified->>'current_review_bound' IS DISTINCT FROM 'true'
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_REVIEW_STALE'); END IF;
  SELECT * INTO coverage FROM private.fiscal_whole_scope_coverage WHERE id=selected.coverage_id AND organization_id=org AND owner_id=auth.uid() AND coverage_digest=selected.coverage_digest;
  IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_REVIEW_STALE'); END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('kind',CASE x->>'kind' WHEN 'treasury_account' THEN 'treasury' ELSE x->>'kind' END,
   'id',x->>'id','branch_id',x->>'branch_id','digest',x->>'digest','blocker',x->>'blocker') ORDER BY x->>'kind',x->>'branch_id',x->>'id'),'[]'::jsonb)
  INTO seed FROM jsonb_array_elements(coverage.coordinate_manifest)x WHERE x->>'kind' IN('treasury_account','warehouse','customer','supplier');
  start_on:=selected.period_start;through_on:=selected.through_date;
 ELSIF p_class='late_coordinate_review' THEN
  SELECT * INTO late FROM private.fiscal_late_coordinate_review WHERE id=p_review AND owner_id=auth.uid() AND manifest_digest=p_digest;
  IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_REVIEW_UNKNOWN'); END IF;
  SELECT * INTO a FROM private.fiscal_late_observed_archive WHERE id=late.archive_id AND organization_id=org AND owner_id=auth.uid() AND source_digest=late.archive_digest AND branch_scope=scope;
  IF NOT FOUND OR (private.fiscal_late_archive_for_owner(p_branch,a.id,a.source_digest)).id IS DISTINCT FROM a.id
  OR NOT private.fiscal_period_preparation_allowed(org,a.through_date,scope,a.period_start)
  OR p_review IS DISTINCT FROM(SELECT id FROM private.fiscal_late_coordinate_review WHERE archive_id=a.id AND owner_id=auth.uid() ORDER BY observed_at DESC,id DESC LIMIT 1)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_REVIEW_UNKNOWN'); END IF;
  verified:=private.fiscal_late_coordinate_manifest(a.id,org,scope);
  IF verified->>'success' IS DISTINCT FROM 'true' OR verified->>'manifest_digest' IS DISTINCT FROM p_digest
  OR verified->'manifest' IS DISTINCT FROM late.manifest
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_REVIEW_STALE'); END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('kind',CASE WHEN x->>'group'='treasury' THEN 'treasury' ELSE x->>'kind' END,
   'id',x->>'id','branch_id',x->>'branch_id','digest',x->>'digest','blocker',x->>'blocker') ORDER BY x->>'kind',x->>'branch_id',x->>'id'),'[]'::jsonb)
  INTO seed FROM jsonb_array_elements(late.manifest)x WHERE (x->>'group'='treasury' AND x->>'kind'='account') OR x->>'kind' IN('warehouse','customer','supplier');
  start_on:=a.period_start;through_on:=a.through_date;
 ELSE RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_REVIEW_UNKNOWN'); END IF;
 RETURN jsonb_build_object('success',true,'organization_id',org,'scope',scope,'period_start',start_on,'through_date',through_on,'seed',seed);
EXCEPTION WHEN lock_not_available THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SOURCE_SCOPE_BUSY');
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_owner_holdings_review_source(uuid,text,uuid,text) FROM PUBLIC,anon,authenticated,service_role;

-- A bounded, exact current per-warehouse/per-party/per-account checklist.
-- The master coordinate and whole-source review are already revalidated.
-- Related row identity hashes are private; dates/labels/counts are shown only
-- to the owner. A count of recorded rows is never a quantity or balance.
CREATE FUNCTION private.fiscal_owner_holdings_coordinates(p_org uuid,p_scope uuid[],p_seed jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE coords jsonb;link_count bigint;masters bigint;expected_masters bigint;
BEGIN
 IF NOT private.fiscal_stage_owner(p_org) OR NOT private.fiscal_late_coordinate_permissions() OR jsonb_typeof(p_seed) IS DISTINCT FROM 'array'
 OR p_scope IS DISTINCT FROM(SELECT array_agg(id ORDER BY id) FROM public.branches WHERE organization_id=p_org)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_SCOPE_UNKNOWN'); END IF;
 WITH seed AS MATERIALIZED(SELECT * FROM jsonb_to_recordset(p_seed)x(kind text,id text,branch_id uuid,digest text,blocker text)),
 masters_raw(kind,id,branch_id,label,document_type) AS (
 SELECT 'treasury',t.id::text,t.branch_id,t.account_name,CASE t.account_type WHEN 'cash' THEN 'cash_count' WHEN 'bank' THEN 'bank_statement' ELSE 'settlement_document' END FROM public.treasury_accounts t WHERE t.branch_id=ANY(p_scope)
 UNION ALL SELECT 'warehouse',w.id::text,w.branch_id,w.name,'warehouse_count' FROM public.warehouses w WHERE w.branch_id=ANY(p_scope)
 UNION ALL SELECT 'customer',c.id::text,c.branch_id,c.name,'customer_statement' FROM public.customers c WHERE c.branch_id=ANY(p_scope)
 UNION ALL SELECT 'supplier',c.id::text,c.branch_id,c.name,'supplier_statement' FROM public.suppliers c WHERE c.branch_id=ANY(p_scope)
 ), master AS MATERIALIZED (
 SELECT m.kind,m.id,m.branch_id,CASE WHEN s.blocker NOT LIKE '%CONTRADICTION' THEN m.label END label,m.document_type,s.digest,(s.blocker NOT LIKE '%CONTRADICTION') scope_valid
 FROM masters_raw m JOIN seed s ON s.kind=m.kind AND s.id=m.id AND s.branch_id=m.branch_id
 ), links(kind,coordinate,branch_id,source_kind,source_id,source_digest) AS (
 SELECT 'warehouse',b.warehouse_id::text,b.branch_id,'product_lot',b.id::text,md5(to_jsonb(b)::text) FROM public.inventory_batches b WHERE b.branch_id=ANY(p_scope)
 UNION ALL SELECT 'warehouse',b.warehouse_id::text,b.branch_id,'raw_lot',b.id::text,md5(to_jsonb(b)::text) FROM public.raw_material_batches b WHERE b.branch_id=ANY(p_scope)
 UNION ALL SELECT 'warehouse',b.warehouse_id::text,b.branch_id,'unit_lot',b.id::text,md5(to_jsonb(b)::text) FROM public.inventory_unit_batches b WHERE b.branch_id=ANY(p_scope)
 UNION ALL SELECT 'warehouse',b.warehouse_id::text,b.branch_id,'product_mirror',b.product_id::text||':'||b.warehouse_id::text,md5(to_jsonb(b)::text) FROM public.inventory b WHERE b.branch_id=ANY(p_scope)
 UNION ALL SELECT 'warehouse',b.warehouse_id::text,b.branch_id,'raw_warehouse_mirror',b.raw_material_id::text||':'||COALESCE(b.warehouse_id::text,'unscoped'),md5(to_jsonb(b)::text) FROM public.raw_material_warehouse_inventory b WHERE b.branch_id=ANY(p_scope)
 UNION ALL SELECT 'warehouse',b.warehouse_id::text,b.branch_id,'stock_count',b.id::text,md5(to_jsonb(b)::text) FROM public.stock_counts b WHERE b.branch_id=ANY(p_scope)
 UNION ALL SELECT 'unscoped_stock','branch',b.branch_id,'raw_branch_mirror',b.raw_material_id::text,md5(to_jsonb(b)::text) FROM public.raw_material_inventory b WHERE b.branch_id=ANY(p_scope)
 UNION ALL SELECT 'unscoped_stock','branch',b.branch_id,'raw_fifo_debt',b.id::text,md5(to_jsonb(b)::text) FROM public.raw_fifo_debts b WHERE b.branch_id=ANY(p_scope)
 UNION ALL SELECT 'unscoped_stock','branch',d.branch_id,'raw_fifo_settlement',b.id::text,md5(to_jsonb(b)::text) FROM public.raw_fifo_settlements b JOIN public.raw_fifo_debts d ON d.id=b.debt_id WHERE d.branch_id=ANY(p_scope)
 UNION ALL SELECT 'customer',s.customer_id::text,s.branch_id,'sale',s.id::text,md5(to_jsonb(s)::text) FROM public.sales s WHERE s.branch_id=ANY(p_scope) AND (s.customer_id IS NOT NULL OR s.payment_method::text='credit')
 UNION ALL SELECT 'customer',s.customer_id::text,s.branch_id,'receipt',s.id::text,md5(to_jsonb(s)::text) FROM public.customer_payments s WHERE s.branch_id=ANY(p_scope)
 UNION ALL SELECT 'customer',s.customer_id::text,s.branch_id,'employee_entry',s.id::text,md5(to_jsonb(s)::text) FROM public.employee_receivable_entries s WHERE s.branch_id=ANY(p_scope)
 UNION ALL SELECT 'supplier',s.supplier_id::text,s.branch_id,'purchase',s.id::text,md5(to_jsonb(s)::text) FROM public.purchases s WHERE s.branch_id=ANY(p_scope) AND (s.supplier_id IS NOT NULL OR s.payment_method::text='credit')
 UNION ALL SELECT 'supplier',s.supplier_id::text,s.branch_id,'opening',s.id::text,md5(to_jsonb(s)::text) FROM public.supplier_opening_balances s WHERE s.branch_id=ANY(p_scope)
 UNION ALL SELECT 'supplier',s.supplier_id::text,s.branch_id,'payment',s.id::text,md5(to_jsonb(s)::text) FROM public.supplier_payments s WHERE s.branch_id=ANY(p_scope)
 UNION ALL SELECT 'supplier',s.supplier_id::text,s.branch_id,'allocation',s.id::text,md5(to_jsonb(s)::text) FROM public.supplier_payment_allocations s WHERE s.branch_id=ANY(p_scope)
 UNION ALL SELECT 'treasury',t.id::text,t.branch_id,'transaction_from',s.id::text,md5(to_jsonb(s)::text) FROM public.treasury_transactions s JOIN public.treasury_accounts t ON t.id=s.from_account_id WHERE t.branch_id=ANY(p_scope) AND t.organization_id=p_org AND s.organization_id=p_org AND s.branch_id=ANY(p_scope)
 UNION ALL SELECT 'treasury',t.id::text,t.branch_id,'transaction_to',s.id::text,md5(to_jsonb(s)::text) FROM public.treasury_transactions s JOIN public.treasury_accounts t ON t.id=s.to_account_id WHERE t.branch_id=ANY(p_scope) AND t.organization_id=p_org AND s.organization_id=p_org AND s.branch_id=ANY(p_scope)
 UNION ALL SELECT 'treasury',s.treasury_account_id::text,s.branch_id,'bank_reconciliation',s.id::text,md5(to_jsonb(s)::text) FROM public.bank_reconciliations s WHERE s.branch_id=ANY(p_scope)
 UNION ALL SELECT 'settlement','branch',s.branch_id,'direct_tender',s.id::text,md5(to_jsonb(s)::text) FROM public.sales s WHERE s.branch_id=ANY(p_scope) AND s.payment_method::text IN('card','transfer')
 UNION ALL SELECT 'settlement','branch',s.branch_id,'tender',s.id::text,md5(to_jsonb(s)::text) FROM public.sale_payments s WHERE s.branch_id=ANY(p_scope)
 UNION ALL SELECT 'settlement','branch',s.branch_id,'bank_reconciliation',s.id::text,md5(to_jsonb(s)::text) FROM public.bank_reconciliations s WHERE s.branch_id=ANY(p_scope)
 UNION ALL SELECT 'settlement','branch',r.branch_id,'bank_statement_line',s.id::text,md5(to_jsonb(s)::text) FROM public.bank_statement_lines s JOIN public.bank_reconciliations r ON r.id=s.reconciliation_id WHERE r.branch_id=ANY(p_scope)
 UNION ALL SELECT 'gl','branch',s.branch_id,'account',s.id::text,md5(to_jsonb(s)::text) FROM public.chart_of_accounts s WHERE s.branch_id=ANY(p_scope)
 UNION ALL SELECT 'gl','branch',s.branch_id,'mapping',s.semantic_key::text,md5(to_jsonb(s)::text) FROM public.account_mappings s WHERE s.branch_id=ANY(p_scope)
 UNION ALL SELECT 'open_work','branch',s.branch_id,'shift',s.id::text,md5(to_jsonb(s)::text) FROM public.shifts s WHERE s.branch_id=ANY(p_scope) AND s.status IS DISTINCT FROM 'closed'
 UNION ALL SELECT 'open_work','branch',s.branch_id,'order',s.id::text,md5(to_jsonb(s)::text) FROM public.orders s WHERE s.branch_id=ANY(p_scope) AND s.status IN('open','held')
 UNION ALL SELECT 'open_work','branch',s.branch_id,'count',s.id::text,md5(to_jsonb(s)::text) FROM public.stock_counts s WHERE s.branch_id=ANY(p_scope) AND s.status IN('draft','submitted','approved')
 UNION ALL SELECT 'open_work','branch',s.branch_id,'waste',s.id::text,md5(to_jsonb(s)::text) FROM public.waste_entries s WHERE s.branch_id=ANY(p_scope) AND s.status='pending'
 UNION ALL SELECT 'open_work','branch',s.branch_id,'approval',s.id::text,md5(to_jsonb(s)::text) FROM public.approval_requests s WHERE s.branch_id=ANY(p_scope) AND s.status IN('pending','approved')
 UNION ALL SELECT 'open_work','branch',s.branch_id,'purchase_request',s.id::text,md5(to_jsonb(s)::text) FROM public.purchase_requests s WHERE s.branch_id=ANY(p_scope) AND s.status NOT IN('ordered','rejected','cancelled')
 UNION ALL SELECT 'open_work','branch',s.branch_id,'rfq',s.id::text,md5(to_jsonb(s)::text) FROM public.rfqs s WHERE s.branch_id=ANY(p_scope) AND s.status NOT IN('awarded','cancelled')
 UNION ALL SELECT 'open_work','branch',s.branch_id,'production',s.id::text,md5(to_jsonb(s)::text) FROM public.production_orders s WHERE s.branch_id=ANY(p_scope) AND s.status IN('planned','in_progress')
 UNION ALL SELECT 'open_work','branch',s.branch_id,'purchase',s.id::text,md5(to_jsonb(s)::text) FROM public.purchases s WHERE s.branch_id=ANY(p_scope) AND s.status NOT IN('completed','returned','cancelled')
 UNION ALL SELECT 'open_work','branch',s.branch_id,'transfer',s.id::text,md5(to_jsonb(s)::text) FROM public.warehouse_transfers s WHERE s.branch_id=ANY(p_scope) AND s.status NOT IN('approved','rejected')
 ), bounded AS MATERIALIZED(SELECT * FROM links LIMIT 100001),
 placed AS (
 SELECT CASE WHEN l.kind IN('warehouse','customer','supplier','treasury') AND m.id IS NULL THEN 'unallocated' ELSE l.kind END kind,
 CASE WHEN l.kind IN('warehouse','customer','supplier','treasury') AND m.id IS NULL THEN 'branch' ELSE l.coordinate END coordinate,
 l.branch_id,l.source_kind,l.source_id,l.source_digest FROM bounded l LEFT JOIN master m ON m.kind=l.kind AND m.id=l.coordinate AND m.branch_id=l.branch_id
 ), grouped AS(
 SELECT kind,coordinate,branch_id,count(*) record_count,md5(string_agg(source_kind||':'||COALESCE(source_id,'<unknown>')||':'||COALESCE(source_digest,'<unknown>'),',' ORDER BY source_kind,source_id,source_digest)) linked_digest
 FROM placed GROUP BY kind,coordinate,branch_id
 ), all_coordinates AS (
 SELECT m.kind,m.id,m.branch_id,m.label,m.document_type,m.digest,m.scope_valid FROM master m
 UNION ALL SELECT x.kind,'branch',b.id,NULL::text,x.document_type,md5(b.id::text||':'||x.kind),x.kind<>'unallocated'
 FROM unnest(p_scope)b(id) CROSS JOIN(VALUES('settlement','settlement_document'),('unscoped_stock','unallocated_stock_review'),('gl','gl_document'),('open_work','open_work_register'),('unallocated','scope_reconciliation'))x(kind,document_type)
 ), result AS (
 SELECT c.*,COALESCE(g.record_count,0) record_count,COALESCE(g.linked_digest,md5('')) linked_digest FROM all_coordinates c LEFT JOIN grouped g ON g.kind=c.kind AND g.coordinate=c.id AND g.branch_id=c.branch_id
 WHERE c.kind<>'unallocated' OR COALESCE(g.record_count,0)>0
 )
 SELECT (SELECT count(*) FROM bounded),(SELECT count(*) FROM master),(SELECT count(*) FROM masters_raw),
 CASE WHEN (SELECT count(*) FROM bounded)<=100000 AND count(*)<=20000 THEN COALESCE(jsonb_agg(jsonb_build_object('kind',kind,'id',id,'branch_id',branch_id,'label',label,
 'document_type',document_type,'digest',digest,'scope_valid',scope_valid,'record_count',record_count,'linked_digest',linked_digest) ORDER BY branch_id,kind,label,id),'[]'::jsonb) END
 INTO link_count,masters,expected_masters,coords FROM result;
 IF coords IS NULL OR link_count>100000 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_SCOPE_LIMIT'); END IF;
 IF masters<>expected_masters OR masters<>jsonb_array_length(p_seed)
 OR EXISTS(SELECT 1 FROM jsonb_array_elements(coords)x WHERE x->>'id' IS NULL OR x->>'digest' IS NULL OR jsonb_typeof(x->'scope_valid') IS DISTINCT FROM 'boolean')
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_SCOPE_CONTRADICTION'); END IF;
 RETURN jsonb_build_object('success',true,'coordinates',coords);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_owner_holdings_coordinates(uuid,uuid[],jsonb) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.fiscal_owner_holdings_scope_digest(p_org uuid,p_owner uuid,p_branch uuid,p_class text,p_review uuid,p_digest text,p_start date,p_through date,p_scope uuid[],p_coordinates jsonb)
RETURNS text LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT md5(jsonb_build_object('organization',p_org,'owner',p_owner,'entry_branch',p_branch,'class',p_class,'review',p_review,'source_digest',p_digest,'period_start',p_start,'through',p_through,'scope',p_scope,'coordinates',p_coordinates)::text);
$$;
CREATE FUNCTION private.fiscal_owner_holdings_scope_result(r private.fiscal_owner_holdings_evidence_scope,p_replay boolean)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT jsonb_build_object('success',true,'scope_reference',r.id,'scope_digest',r.scope_digest,'source_class',r.source_class,'review_reference',r.source_review_id,'source_digest',r.source_digest,
 'period_start',r.period_start,'through_date',r.through_date,'opening_date',r.through_date+1,'observed_at',r.observed_at,'branch_scope',r.branch_scope,'coordinate_count',jsonb_array_length(r.coordinates),
 'replay',p_replay,'record_counts_not_balances',true,'known_obligations_preserved',true,'owner_documents_verified',false,'historically_certified',false,
 'whole_holdings_assessed',false,'owner_confirmation_available',false,'ready',false,'opening_applied',false,'receipt_created',false);
$$;
CREATE FUNCTION private.fiscal_owner_holdings_scope_for_owner(p_branch uuid,p_id uuid,p_digest text)
RETURNS private.fiscal_owner_holdings_evidence_scope LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_owner_holdings_evidence_scope%ROWTYPE;
BEGIN
 IF NOT public.can_review_fiscal_period(p_branch) OR NOT private.fiscal_late_coordinate_permissions() THEN RETURN NULL; END IF;
 SELECT * INTO r FROM private.fiscal_owner_holdings_evidence_scope WHERE id=p_id AND owner_id=auth.uid() AND entry_branch_id=p_branch AND scope_digest=p_digest;
 IF NOT FOUND OR NOT private.fiscal_stage_owner(r.organization_id)
 OR r.branch_scope IS DISTINCT FROM(SELECT array_agg(id ORDER BY id) FROM public.branches WHERE organization_id=r.organization_id)
 OR EXISTS(SELECT 1 FROM public.branches WHERE organization_id=r.organization_id AND (is_active IS DISTINCT FROM true OR NOT public.can_review_fiscal_period(id)))
 OR r.scope_digest IS DISTINCT FROM private.fiscal_owner_holdings_scope_digest(r.organization_id,r.owner_id,r.entry_branch_id,r.source_class,r.source_review_id,r.source_digest,r.period_start,r.through_date,r.branch_scope,r.coordinates)
 THEN RETURN NULL; END IF;
 RETURN r;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_owner_holdings_scope_digest(uuid,uuid,uuid,text,uuid,text,date,date,uuid[],jsonb),
 private.fiscal_owner_holdings_scope_result(private.fiscal_owner_holdings_evidence_scope,boolean),
 private.fiscal_owner_holdings_scope_for_owner(uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.prepare_fiscal_owner_holdings_evidence(p_branch_id uuid,p_source_class text,p_review_id uuid,p_source_digest text,p_request_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE src jsonb;materialized jsonb;org uuid;scope uuid[];start_on date;through_on date;digest text;r private.fiscal_owner_holdings_evidence_scope%ROWTYPE;
BEGIN
 IF p_request_id IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REQUEST_REQUIRED'); END IF;
 src:=private.fiscal_owner_holdings_review_source(p_branch_id,p_source_class,p_review_id,p_source_digest);
 IF src->>'success' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error',src->>'error'); END IF;
 org:=(src->>'organization_id')::uuid;start_on:=(src->>'period_start')::date;through_on:=(src->>'through_date')::date;
 SELECT array_agg(x::uuid ORDER BY x::uuid) INTO scope FROM jsonb_array_elements_text(src->'scope')x;
 materialized:=private.fiscal_owner_holdings_coordinates(org,scope,src->'seed');
 IF materialized->>'success' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error',materialized->>'error'); END IF;
 digest:=private.fiscal_owner_holdings_scope_digest(org,auth.uid(),p_branch_id,p_source_class,p_review_id,p_source_digest,start_on,through_on,scope,materialized->'coordinates');
 SELECT * INTO r FROM private.fiscal_owner_holdings_evidence_scope WHERE source_class=p_source_class AND source_review_id=p_review_id AND owner_id=auth.uid() AND request_id=p_request_id;
 IF NOT FOUND THEN SELECT * INTO r FROM private.fiscal_owner_holdings_evidence_scope WHERE source_class=p_source_class AND source_review_id=p_review_id AND owner_id=auth.uid() AND entry_branch_id=p_branch_id AND scope_digest=digest; END IF;
 IF FOUND THEN
  IF r.organization_id<>org OR r.entry_branch_id<>p_branch_id OR r.source_digest<>p_source_digest OR r.scope_digest<>digest OR r.coordinates IS DISTINCT FROM materialized->'coordinates'
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_SCOPE_CHANGED'); END IF;
  RETURN private.fiscal_owner_holdings_scope_result(r,true);
 END IF;
 INSERT INTO private.fiscal_owner_holdings_evidence_scope(organization_id,owner_id,entry_branch_id,source_class,source_review_id,source_digest,period_start,through_date,branch_scope,request_id,scope_digest,coordinates)
 VALUES(org,auth.uid(),p_branch_id,p_source_class,p_review_id,p_source_digest,start_on,through_on,scope,p_request_id,digest,materialized->'coordinates') RETURNING * INTO r;
 RETURN private.fiscal_owner_holdings_scope_result(r,false);
EXCEPTION WHEN lock_not_available THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SOURCE_SCOPE_BUSY');
WHEN OTHERS THEN RAISE LOG 'owner holdings preparation SQLSTATE %',SQLSTATE;RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_PREPARATION_FAILED');
END; $$;

-- Page reads only immutable saved observation and latest documentary candidate
-- per opaque handle. It does not rescan operational tables or claim freshness.
CREATE FUNCTION public.get_fiscal_owner_holdings_evidence_page(p_branch_id uuid,p_scope_id uuid,p_scope_digest text,p_filter_branch_id uuid,p_kind text,p_offset integer,p_limit integer)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE r private.fiscal_owner_holdings_evidence_scope%ROWTYPE;rows jsonb;total bigint;documented bigint;unavailable bigint;
BEGIN
 r:=private.fiscal_owner_holdings_scope_for_owner(p_branch_id,p_scope_id,p_scope_digest);
 IF r.id IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_SCOPE_UNKNOWN'); END IF;
 IF p_offset IS NULL OR p_offset<0 OR p_offset>20000 OR p_limit IS NULL OR p_limit<1 OR p_limit>50
 OR (p_filter_branch_id IS NOT NULL AND NOT p_filter_branch_id=ANY(r.branch_scope))
 OR (p_kind IS NOT NULL AND p_kind NOT IN('treasury','warehouse','customer','supplier','settlement','unscoped_stock','gl','open_work','unallocated'))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_PAGE_INVALID'); END IF;
 WITH coordinates AS (
 SELECT x,ord,md5(r.id::text||':'||(x->>'kind')||':'||(x->>'branch_id')||':'||(x->>'id')) key
 FROM jsonb_array_elements(r.coordinates) WITH ORDINALITY t(x,ord)
 ), latest AS (
 SELECT DISTINCT ON(e.key) e.key,e.value,s.submitted_at FROM private.fiscal_owner_holdings_evidence_submission s CROSS JOIN LATERAL jsonb_each(s.entries)e
 WHERE s.scope_id=r.id AND s.owner_id=auth.uid() AND s.scope_digest=r.scope_digest ORDER BY e.key,s.submitted_at DESC,s.id DESC
 ), filtered AS (
 SELECT c.*,l.value,l.submitted_at FROM coordinates c LEFT JOIN latest l ON l.key=c.key
 WHERE (p_filter_branch_id IS NULL OR c.x->>'branch_id'=p_filter_branch_id::text) AND (p_kind IS NULL OR c.x->>'kind'=p_kind)
 ), page AS (SELECT * FROM filtered ORDER BY ord OFFSET p_offset LIMIT p_limit)
 SELECT (SELECT count(*) FROM filtered),(SELECT count(*) FROM latest WHERE value->>'mode'='document_candidate'),
 (SELECT count(*) FROM latest WHERE value->>'mode'='unavailable'),
 COALESCE(jsonb_agg(jsonb_build_object('key',key,'branch_id',x->>'branch_id','kind',x->>'kind','label',x->>'label','document_type',x->>'document_type',
 'scope_valid',x->'scope_valid','record_count',CASE WHEN x->>'scope_valid'='true' THEN x->'record_count' END,
 'candidate',value,'submitted_at',submitted_at,'verified',false) ORDER BY ord),'[]'::jsonb) INTO total,documented,unavailable,rows FROM page;
 RETURN private.fiscal_owner_holdings_scope_result(r,true)||jsonb_build_object('rows',rows,'filtered_count',total,'document_candidate_count',documented,'unavailable_count',unavailable,
 'offset',p_offset,'limit',p_limit,'current_source_rechecked',false);
END; $$;

CREATE FUNCTION public.save_fiscal_owner_holdings_evidence(p_branch_id uuid,p_scope_id uuid,p_scope_digest text,p_request_id uuid,p_entries jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE r private.fiscal_owner_holdings_evidence_scope%ROWTYPE;prior private.fiscal_owner_holdings_evidence_submission%ROWTYPE;
 src jsonb;current_coords jsonb;entry record;coord jsonb;doc_date date;digest text;submitted jsonb:='{}';documented integer:=0;unavailable integer:=0;
BEGIN
 IF p_request_id IS NULL OR jsonb_typeof(p_entries) IS DISTINCT FROM 'object' OR octet_length(p_entries::text)>24000 OR (SELECT count(*) FROM jsonb_object_keys(p_entries)) NOT BETWEEN 1 AND 50
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_CANDIDATE_INVALID'); END IF;
 r:=private.fiscal_owner_holdings_scope_for_owner(p_branch_id,p_scope_id,p_scope_digest);
 IF r.id IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_SCOPE_UNKNOWN'); END IF;
 src:=private.fiscal_owner_holdings_review_source(p_branch_id,r.source_class,r.source_review_id,r.source_digest);
 IF src->>'success' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error',src->>'error'); END IF;
 current_coords:=private.fiscal_owner_holdings_coordinates(r.organization_id,r.branch_scope,src->'seed');
 IF current_coords->>'success' IS DISTINCT FROM 'true' OR current_coords->'coordinates' IS DISTINCT FROM r.coordinates
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_SCOPE_CHANGED'); END IF;
 FOR entry IN SELECT * FROM jsonb_each(p_entries) LOOP
  SELECT x INTO coord FROM jsonb_array_elements(r.coordinates)x WHERE md5(r.id::text||':'||(x->>'kind')||':'||(x->>'branch_id')||':'||(x->>'id'))=entry.key;
  IF NOT FOUND OR jsonb_typeof(entry.value) IS DISTINCT FROM 'object' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_CANDIDATE_INVALID'); END IF;
  IF entry.value->>'mode'='unavailable' AND (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(entry.value)k)=ARRAY['mode']::text[] THEN
   submitted:=submitted||jsonb_build_object(entry.key,jsonb_build_object('mode','unavailable','verified',false));unavailable:=unavailable+1;
  ELSIF entry.value->>'mode'='document_candidate' AND coord->>'scope_valid'='true'
   AND (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(entry.value)k)=ARRAY['document_date','mode','reference']::text[]
   AND jsonb_typeof(entry.value->'reference')='string' AND length(btrim(entry.value->>'reference')) BETWEEN 1 AND 200
   AND COALESCE((entry.value->>'document_date')~'^[0-9]{4}-[0-9]{2}-[0-9]{2}$',false) AND pg_input_is_valid(entry.value->>'document_date','date')
  THEN
   doc_date:=(entry.value->>'document_date')::date;
   IF doc_date<r.through_date OR doc_date>(statement_timestamp() AT TIME ZONE 'Africa/Cairo')::date
   THEN RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_DOCUMENT_DATE_INVALID'); END IF;
   submitted:=submitted||jsonb_build_object(entry.key,jsonb_build_object('mode','document_candidate','document_date',doc_date,'reference',btrim(entry.value->>'reference'),
    'document_date_class',CASE WHEN doc_date IN(r.through_date,r.through_date+1) THEN 'boundary_dated_candidate' ELSE 'later_document_candidate' END,'verified',false));
   documented:=documented+1;
  ELSE RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_CANDIDATE_INVALID'); END IF;
 END LOOP;
 digest:=md5(jsonb_build_object('scope',r.id,'scope_digest',r.scope_digest,'owner',auth.uid(),'entries',submitted)::text);
 SELECT * INTO prior FROM private.fiscal_owner_holdings_evidence_submission WHERE scope_id=r.id AND request_id=p_request_id;
 IF FOUND THEN
  IF prior.owner_id<>auth.uid() OR prior.scope_digest<>r.scope_digest OR prior.entries IS DISTINCT FROM submitted OR prior.submission_digest<>digest
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REQUEST_CONFLICT'); END IF;
 ELSE
  INSERT INTO private.fiscal_owner_holdings_evidence_submission(scope_id,owner_id,request_id,scope_digest,entries,submission_digest)
  VALUES(r.id,auth.uid(),p_request_id,r.scope_digest,submitted,digest) RETURNING * INTO prior;
 END IF;
 RETURN private.fiscal_owner_holdings_scope_result(r,false)||jsonb_build_object('submission_digest',digest,'submitted_at',prior.submitted_at,
 'saved_document_candidates',documented,'saved_unavailable',unavailable,'current_source_rechecked',true);
EXCEPTION WHEN OTHERS THEN RAISE LOG 'owner holdings candidate SQLSTATE %',SQLSTATE;RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_CANDIDATE_FAILED');
END; $$;
REVOKE ALL ON FUNCTION public.prepare_fiscal_owner_holdings_evidence(uuid,text,uuid,text,uuid),public.get_fiscal_owner_holdings_evidence_page(uuid,uuid,text,uuid,text,integer,integer),
 public.save_fiscal_owner_holdings_evidence(uuid,uuid,text,uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.prepare_fiscal_owner_holdings_evidence(uuid,text,uuid,text,uuid),public.get_fiscal_owner_holdings_evidence_page(uuid,uuid,text,uuid,text,integer,integer),
 public.save_fiscal_owner_holdings_evidence(uuid,uuid,text,uuid,jsonb) TO authenticated;
COMMIT;
