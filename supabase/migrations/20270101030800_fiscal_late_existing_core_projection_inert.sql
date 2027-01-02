-- Existing recognized movement proof, not a new posting or opening balance.
-- Pin exact recorded balanced GL lines and signed inventory quantities only
-- where original facts match the date observation. No unknown becomes zero.
BEGIN;
CREATE TABLE private.fiscal_late_existing_core_projection(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),observation_id uuid NOT NULL REFERENCES private.fiscal_late_existing_event_observation(id),
 owner_id uuid NOT NULL,organization_id uuid NOT NULL,request_id uuid NOT NULL,observation_digest text NOT NULL,
 projection_digest text NOT NULL CHECK(projection_digest~'^[0-9a-f]{32}$'),source_count integer NOT NULL,
 verified_journal_count integer NOT NULL,verified_inventory_count integer NOT NULL,quantity_only_count integer NOT NULL,unresolved_count integer NOT NULL,
 created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 CHECK(source_count=verified_journal_count+verified_inventory_count+quantity_only_count+unresolved_count),UNIQUE(observation_id,request_id)
);
CREATE TABLE private.fiscal_late_existing_core_pin(
 projection_id uuid NOT NULL REFERENCES private.fiscal_late_existing_core_projection(id),branch_id uuid NOT NULL,
 source_kind text NOT NULL CHECK(source_kind IN('journal','inventory')),source_id text NOT NULL,effective_date date,
 source_digest text NOT NULL,proof_status text NOT NULL CHECK(proof_status IN('verified_journal','verified_inventory','quantity_only','unresolved')),
 reason text,payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='object'),pin_digest text NOT NULL CHECK(pin_digest~'^[0-9a-f]{32}$'),
 CHECK((proof_status='unresolved')=(effective_date IS NULL OR reason IS NOT NULL)),
 PRIMARY KEY(projection_id,branch_id,source_kind,source_id)
);
ALTER TABLE private.fiscal_late_existing_core_projection ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.fiscal_late_existing_core_pin ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_late_existing_core_projection,private.fiscal_late_existing_core_pin FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_late_core_projection_immutable BEFORE UPDATE OR DELETE ON private.fiscal_late_existing_core_projection FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE TRIGGER fiscal_late_core_pin_immutable BEFORE UPDATE OR DELETE ON private.fiscal_late_existing_core_pin FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

CREATE FUNCTION private.fiscal_late_existing_core_payload(o private.fiscal_late_existing_event_observation,e private.fiscal_late_existing_event)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE j public.journal_entries%ROWTYPE;l public.inventory_ledger%ROWTYPE;lines jsonb;row_count int;debits numeric;credits numeric;invalid bool;
 win jsonb;ws timestamptz;we timestamptz;digest text;payload jsonb;code text;kind text;
BEGIN
 IF e.observation_id IS DISTINCT FROM o.id OR e.source_kind NOT IN('journal','inventory') OR e.recognition_status<>'recognized_new' OR e.effective_date IS NULL
 THEN RETURN jsonb_build_object('status','unresolved','reason','DATE_UNRESOLVED','payload','{}'::jsonb); END IF;
 SELECT x INTO win FROM jsonb_array_elements(o.window_manifest)b CROSS JOIN LATERAL jsonb_array_elements(b->'windows')x
 WHERE b->>'branch'=e.branch_id::text AND x->>'digest'=e.window_digest AND x->>'date'=e.effective_date::text;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','unresolved','reason','WINDOW_UNKNOWN','payload','{}'::jsonb); END IF;
 ws:=(win->>'start')::timestamptz;we:=(win->>'end')::timestamptz;
 IF e.source_kind='journal' THEN
  SELECT * INTO j FROM public.journal_entries WHERE id=e.source_id::uuid AND branch_id=e.branch_id;
  IF NOT FOUND OR j.entry_date IS DISTINCT FROM e.effective_date OR j.created_at IS DISTINCT FROM e.event_at
  THEN RETURN jsonb_build_object('status','unresolved','reason','JOURNAL_SOURCE_CHANGED','payload','{}'::jsonb); END IF;
  SELECT md5(jsonb_build_array(to_jsonb(j),coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.id),'[]'::jsonb))::text),
   count(*)::int,sum(x.debit),sum(x.credit),
   bool_or(x.debit IS NULL OR x.credit IS NULL OR x.debit<0 OR x.credit<0 OR (x.debit>0 AND x.credit>0)
    OR (x.debit=0 AND x.credit=0) OR x.created_at IS NULL OR x.created_at<ws OR x.created_at>=we
    OR coa.id IS NULL OR coa.branch_id IS DISTINCT FROM e.branch_id
    OR (x.customer_id IS NOT NULL AND (cu.id IS NULL OR cu.branch_id IS DISTINCT FROM e.branch_id))
    OR (x.supplier_id IS NOT NULL AND (su.id IS NULL OR su.branch_id IS DISTINCT FROM e.branch_id))
    OR (x.customer_id IS NOT NULL AND x.supplier_id IS NOT NULL)),
   coalesce(jsonb_agg(jsonb_build_object('line_id',x.id,'account_id',x.account_id,'customer_id',x.customer_id,'supplier_id',x.supplier_id,'debit',x.debit,'credit',x.credit) ORDER BY x.id),'[]'::jsonb)
  INTO digest,row_count,debits,credits,invalid,lines FROM public.journal_entry_lines x
  LEFT JOIN public.chart_of_accounts coa ON coa.id=x.account_id LEFT JOIN public.customers cu ON cu.id=x.customer_id LEFT JOIN public.suppliers su ON su.id=x.supplier_id
  WHERE x.journal_entry_id=j.id;
  IF digest IS DISTINCT FROM e.source_digest THEN RETURN jsonb_build_object('status','unresolved','reason','JOURNAL_SOURCE_CHANGED','payload','{}'::jsonb); END IF;
  IF row_count<2 OR invalid IS DISTINCT FROM false OR debits IS NULL OR debits<=0 OR debits IS DISTINCT FROM credits
  THEN RETURN jsonb_build_object('status','unresolved','reason','JOURNAL_LINES_NOT_BALANCED_OR_SCOPED','payload','{}'::jsonb); END IF;
  RETURN jsonb_build_object('status','verified_journal','payload',jsonb_build_object('journal_id',j.id,'entry_date',j.entry_date,'reference_type',j.reference_type,'reference_id',j.reference_id,'debits',debits,'credits',credits,'lines',lines));
 ELSE
  SELECT * INTO l FROM public.inventory_ledger WHERE id=e.source_id::bigint AND branch_id=e.branch_id;
  IF NOT FOUND OR l.created_at IS DISTINCT FROM e.event_at OR md5(to_jsonb(l)::text) IS DISTINCT FROM e.source_digest
  THEN RETURN jsonb_build_object('status','unresolved','reason','INVENTORY_SOURCE_CHANGED','payload','{}'::jsonb); END IF;
  IF l.warehouse_id IS NULL OR NOT EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=l.warehouse_id AND w.branch_id=e.branch_id)
   OR ((l.product_id IS NULL)=(l.raw_material_id IS NULL))
   OR (l.product_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.products p WHERE p.id=l.product_id AND p.branch_id=e.branch_id))
   OR (l.raw_material_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.raw_materials p WHERE p.id=l.raw_material_id AND p.branch_id=e.branch_id))
   OR l.quantity IS NULL OR l.before_qty IS NULL OR l.after_qty IS NULL OR l.after_qty-l.before_qty IS DISTINCT FROM l.quantity
  THEN RETURN jsonb_build_object('status','unresolved','reason','INVENTORY_SIGNED_QUANTITY_OR_SCOPE_UNVERIFIED','payload','{}'::jsonb); END IF;
  kind:=CASE WHEN l.product_id IS NOT NULL THEN 'product' ELSE 'raw' END;
  payload:=jsonb_build_object('ledger_id',l.id,'kind',kind,'item_id',coalesce(l.product_id,l.raw_material_id),'warehouse_id',l.warehouse_id,'quantity',l.quantity,
   'before_quantity',l.before_qty,'after_quantity',l.after_qty,'entry_type',l.entry_type,'reference_type',l.reference_type,'reference_id',l.reference_id);
  IF l.unit_cost IS NULL OR l.unit_cost<0 OR l.total_cost IS NULL OR l.total_cost IS DISTINCT FROM l.quantity*l.unit_cost THEN
   RETURN jsonb_build_object('status','quantity_only','payload',payload||jsonb_build_object('recorded_movement_value',NULL,'unit_cost',NULL));
  END IF;
  RETURN jsonb_build_object('status','verified_inventory','payload',payload||jsonb_build_object('recorded_movement_value',l.total_cost,'unit_cost',l.unit_cost,
   'approved_cost_basis',l.approved_cost_basis,'recorded_approved_price_source',l.approved_price_source,'recorded_approved_price_at',l.approved_price_at,'approved_price_independently_verified',false));
 END IF;
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_existing_core_payload(private.fiscal_late_existing_event_observation,private.fiscal_late_existing_event) FROM PUBLIC,anon,authenticated,service_role;

-- Deterministic single observation of the exact source snapshot; all source
-- rows retained even if unresolved to make omission visible.
CREATE FUNCTION private.fiscal_late_existing_core_materialize(o private.fiscal_late_existing_event_observation)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 WITH source AS MATERIALIZED (
 SELECT e,private.fiscal_late_existing_core_payload(o,e) proof FROM private.fiscal_late_existing_event e
 WHERE e.observation_id=o.id AND e.source_kind IN('journal','inventory')
 ), pins AS MATERIALIZED (
 SELECT jsonb_build_object('branch_id',(e).branch_id,'source_kind',(e).source_kind,'source_id',(e).source_id,'effective_date',(e).effective_date,
  'source_digest',(e).source_digest,'proof_status',proof->>'status','reason',proof->>'reason','payload',proof->'payload') p
 FROM source
 ), aggregated AS (
 SELECT coalesce(jsonb_agg(p||jsonb_build_object('pin_digest',md5(p::text)) ORDER BY p->>'branch_id',p->>'source_kind',p->>'source_id'),'[]'::jsonb) rows,
  count(*)::int n,count(*) FILTER(WHERE p->>'proof_status'='verified_journal')::int j,count(*) FILTER(WHERE p->>'proof_status'='verified_inventory')::int i,
  count(*) FILTER(WHERE p->>'proof_status'='quantity_only')::int q,count(*) FILTER(WHERE p->>'proof_status'='unresolved')::int u FROM pins
 )
 SELECT jsonb_build_object('rows',rows,'source_count',n,'verified_journal_count',j,'verified_inventory_count',i,'quantity_only_count',q,'unresolved_count',u,
  'projection_digest',md5(jsonb_build_object('observation',o.id,'manifest_digest',o.manifest_digest,'rows',rows)::text)) FROM aggregated
$$;
REVOKE ALL ON FUNCTION private.fiscal_late_existing_core_materialize(private.fiscal_late_existing_event_observation) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.fiscal_prepare_late_existing_core_projection(p_branch uuid,p_observation uuid,p_request uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE o private.fiscal_late_existing_event_observation%ROWTYPE;a private.fiscal_late_observed_archive%ROWTYPE;r private.fiscal_late_existing_core_projection%ROWTYPE;m jsonb;
BEGIN
 SELECT * INTO o FROM private.fiscal_late_existing_event_observation WHERE id=p_observation AND owner_id=auth.uid();
 IF NOT FOUND OR p_request IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_CORE_ACCESS_REQUIRED'); END IF;
 a:=private.fiscal_late_archive_for_owner(p_branch,o.archive_id,o.archive_digest);
 IF a.id IS NULL OR NOT private.fiscal_late_coordinate_permissions() THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_CORE_ACCESS_REQUIRED'); END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(o.id::text||':'||p_request::text,0));
 m:=private.fiscal_late_existing_core_materialize(o);
 SELECT * INTO r FROM private.fiscal_late_existing_core_projection WHERE observation_id=o.id AND request_id=p_request;
 IF FOUND THEN
  IF r.owner_id IS DISTINCT FROM auth.uid() OR r.observation_digest IS DISTINCT FROM o.manifest_digest OR r.projection_digest IS DISTINCT FROM m->>'projection_digest'
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_CORE_SOURCE_CHANGED'); END IF;
 ELSE
  INSERT INTO private.fiscal_late_existing_core_projection(observation_id,owner_id,organization_id,request_id,observation_digest,projection_digest,source_count,verified_journal_count,verified_inventory_count,quantity_only_count,unresolved_count)
  VALUES(o.id,auth.uid(),o.organization_id,p_request,o.manifest_digest,m->>'projection_digest',(m->>'source_count')::int,(m->>'verified_journal_count')::int,
   (m->>'verified_inventory_count')::int,(m->>'quantity_only_count')::int,(m->>'unresolved_count')::int) RETURNING * INTO r;
  INSERT INTO private.fiscal_late_existing_core_pin(projection_id,branch_id,source_kind,source_id,effective_date,source_digest,proof_status,reason,payload,pin_digest)
  SELECT r.id,(x->>'branch_id')::uuid,x->>'source_kind',x->>'source_id',(x->>'effective_date')::date,x->>'source_digest',x->>'proof_status',x->>'reason',x->'payload',x->>'pin_digest'
  FROM jsonb_array_elements(m->'rows')x;
 END IF;
 RETURN jsonb_build_object('success',true,'projection_reference',r.id,'observation_reference',o.id,'projection_digest',r.projection_digest,
  'source_count',r.source_count,'verified_journal_count',r.verified_journal_count,'verified_inventory_count',r.verified_inventory_count,
  'quantity_only_count',r.quantity_only_count,'unresolved_count',r.unresolved_count,'recorded_movements_only',true,'full_balance',false,'source_financial_complete',false,'receipt_created',false,'ready',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_prepare_late_existing_core_projection(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Exact private period reader: verified recorded movements, not opening or
-- ending balances. Unresolved date sources may affect any range.
CREATE FUNCTION private.fiscal_late_existing_core_report(p_branch uuid,p_projection uuid,p_from date,p_to date,p_kind text)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_late_existing_core_projection%ROWTYPE;o private.fiscal_late_existing_event_observation%ROWTYPE;a private.fiscal_late_observed_archive%ROWTYPE;
 rows jsonb;n bigint;unknown bigint;quantity_only bigint;
BEGIN
 SELECT * INTO r FROM private.fiscal_late_existing_core_projection WHERE id=p_projection AND owner_id=auth.uid();
 IF NOT FOUND OR NOT public.can_review_fiscal_period(p_branch) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_CORE_ACCESS_REQUIRED'); END IF;
 SELECT * INTO o FROM private.fiscal_late_existing_event_observation WHERE id=r.observation_id AND owner_id=auth.uid() AND manifest_digest=r.observation_digest;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_CORE_SOURCE_CHANGED'); END IF;
 a:=private.fiscal_late_archive_for_owner(p_branch,o.archive_id,o.archive_digest);
 IF a.id IS NULL OR p_from IS NULL OR p_to IS NULL OR p_from<=a.through_date OR p_to<p_from OR p_kind IS NULL OR p_kind NOT IN('journal','inventory')
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_CORE_RANGE_UNSUPPORTED'); END IF;
 SELECT count(*) FILTER(WHERE proof_status='unresolved' AND (effective_date IS NULL OR effective_date BETWEEN p_from AND p_to)),
  count(*) FILTER(WHERE proof_status='quantity_only' AND effective_date BETWEEN p_from AND p_to),
  count(*) FILTER(WHERE proof_status IN('verified_journal','verified_inventory','quantity_only') AND effective_date BETWEEN p_from AND p_to)
 INTO unknown,quantity_only,n FROM private.fiscal_late_existing_core_pin WHERE projection_id=r.id AND branch_id=p_branch AND source_kind=p_kind;
 IF p_kind='journal' THEN
  SELECT coalesce(jsonb_agg(jsonb_build_object('account_id',account,'recorded_debit',debit,'recorded_credit',credit,'recorded_movement',debit-credit) ORDER BY account),'[]'::jsonb) INTO rows
  FROM (SELECT x->>'account_id' account,sum((x->>'debit')::numeric) debit,sum((x->>'credit')::numeric) credit
   FROM private.fiscal_late_existing_core_pin p CROSS JOIN LATERAL jsonb_array_elements(p.payload->'lines')x
   WHERE p.projection_id=r.id AND p.branch_id=p_branch AND p.source_kind='journal' AND p.proof_status='verified_journal' AND p.effective_date BETWEEN p_from AND p_to
   GROUP BY x->>'account_id')g;
 ELSE
  SELECT coalesce(jsonb_agg(jsonb_build_object('warehouse_id',wh,'kind',kind,'item_id',item,'recorded_quantity',qty,
   'recorded_movement_value',CASE WHEN missing_cost=0 THEN movement END,'missing_cost_sources',missing_cost) ORDER BY wh,kind,item),'[]'::jsonb) INTO rows
  FROM (SELECT payload->>'warehouse_id' wh,payload->>'kind' kind,payload->>'item_id' item,sum((payload->>'quantity')::numeric) qty,
   sum((payload->>'recorded_movement_value')::numeric) movement,count(*) FILTER(WHERE proof_status='quantity_only') missing_cost
   FROM private.fiscal_late_existing_core_pin p WHERE p.projection_id=r.id AND p.branch_id=p_branch AND p.source_kind='inventory' AND p.proof_status IN('verified_inventory','quantity_only')
    AND p.effective_date BETWEEN p_from AND p_to GROUP BY payload->>'warehouse_id',payload->>'kind',payload->>'item_id')g;
 END IF;
 RETURN jsonb_build_object('success',true,'rows',rows,'known_source_count',n,'unresolved_source_count',unknown,'quantity_only_count',quantity_only,
  'recorded_movements_only',true,'full_balance',false,'opening_assessed',false,'complete',false,'receipt_created',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_existing_core_report(uuid,uuid,date,date,text) FROM PUBLIC,anon,authenticated,service_role;
ALTER TABLE private.fiscal_prospective_receipt ADD COLUMN late_existing_core_projection_id uuid REFERENCES private.fiscal_late_existing_core_projection(id);
CREATE OR REPLACE FUNCTION private.fiscal_late_owner_plan_final_gate(p_branch uuid,p_plan uuid,p_digest text)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE p private.fiscal_owner_reporting_opening_plan%ROWTYPE;d private.fiscal_owner_atomic_dry_run%ROWTYPE;h private.fiscal_owner_holdings_evidence_scope%ROWTYPE;rechecked jsonb;revisions jsonb;adoption_observation uuid;core_projection uuid;
BEGIN
 SELECT * INTO p FROM private.fiscal_owner_reporting_opening_plan WHERE id=p_plan AND owner_id=auth.uid() AND line_manifest_digest=p_digest;
 IF NOT FOUND OR NOT private.fiscal_stage_owner(p.organization_id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_OWNER_PLAN_UNKNOWN'); END IF;
 SELECT * INTO d FROM private.fiscal_owner_atomic_dry_run WHERE id=p.dry_run_id AND owner_id=auth.uid() AND organization_id=p.organization_id AND manifest_digest=p.dry_run_digest;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_OWNER_PLAN_UNKNOWN'); END IF;
 h:=private.fiscal_owner_holdings_scope_for_owner(p_branch,d.scope_id,d.scope_digest);
 IF h.id IS NULL OR h.source_class<>'late_coordinate_review' OR h.branch_scope IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_OWNER_PLAN_UNKNOWN'); END IF;
 rechecked:=public.prepare_fiscal_owner_reporting_openings(p_branch,d.id,d.manifest_digest,p.request_id);
 IF rechecked->>'success' IS DISTINCT FROM 'true' OR rechecked->>'replay' IS DISTINCT FROM 'true' OR rechecked->>'plan_reference' IS DISTINCT FROM p.id::text
  OR rechecked->>'line_manifest_digest' IS DISTINCT FROM p.line_manifest_digest
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_OWNER_PLAN_STALE'); END IF;
 revisions:=private.fiscal_scope_revisions(p.organization_id,h.branch_scope);
 SELECT o.id INTO adoption_observation FROM private.fiscal_late_coordinate_review r JOIN private.fiscal_late_existing_event_observation o ON o.archive_id=r.archive_id
 WHERE r.id=p.source_review_id AND r.owner_id=auth.uid() AND o.owner_id=auth.uid() AND o.organization_id=p.organization_id
 AND o.source_financial_complete AND o.unresolved_count=0 ORDER BY o.observed_at DESC,o.id DESC LIMIT 1;
 -- Distinct true prerequisites: a late observation is not historical
 -- certification, but preserved archive sources and proven future date fences
 -- are still required. No synthetic document count confers readiness.
 SELECT c.id INTO core_projection FROM private.fiscal_late_existing_core_projection c WHERE c.observation_id=adoption_observation AND c.owner_id=auth.uid() AND c.organization_id=p.organization_id
  AND c.unresolved_count=0 AND c.quantity_only_count=0 AND c.verified_journal_count+c.verified_inventory_count=c.source_count
 ORDER BY c.created_at DESC,c.id DESC LIMIT 1;
 IF core_projection IS NULL OR adoption_observation IS NULL OR private.fiscal_late_existing_event_admission_ready(p.organization_id,p.source_review_id) IS NOT TRUE OR revisions IS NULL OR revisions IS DISTINCT FROM p.revisions
 OR d.summary->>'registry_revision_scope_complete' IS DISTINCT FROM 'true'
 OR d.summary->>'whole_holdings_assessed' IS DISTINCT FROM 'true'
 OR d.summary->>'archive_complete' IS DISTINCT FROM 'true'
 OR d.summary->>'writer_fence_complete' IS DISTINCT FROM 'true'
 OR p.unresolved_count<>0
 OR private.fiscal_stage_ready(p.organization_id) IS NOT TRUE
 OR private.fiscal_prospective_ready(p.organization_id) IS NOT TRUE
 OR private.fiscal_late_receipt_ready(p.organization_id) IS NOT TRUE
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_COMPREHENSIVE_EVIDENCE_REQUIRED','ready',false,'receipt_created',false,'opening_applied',false,'known_obligations_preserved',true); END IF;
 RETURN jsonb_build_object('success',true,'ready',true,'plan_reference',p.id,'scope_reference',h.id,'revisions',revisions,'event_observation_reference',adoption_observation,'core_projection_reference',core_projection);
END; $$;
CREATE OR REPLACE FUNCTION private.fiscal_confirm_late_owner_reporting_plan(p_branch uuid,p_plan uuid,p_digest text,p_request uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE gate jsonb;p private.fiscal_owner_reporting_opening_plan%ROWTYPE;h private.fiscal_owner_holdings_evidence_scope%ROWTYPE;
 d private.fiscal_owner_atomic_dry_run%ROWTYPE;late private.fiscal_late_coordinate_review%ROWTYPE;
 a private.fiscal_late_observed_archive%ROWTYPE;proposal private.fiscal_late_coordinate_proposal%ROWTYPE;
 prior private.fiscal_prospective_receipt%ROWTYPE;existing private.fiscal_prospective_receipt%ROWTYPE;c private.fiscal_late_observed_close%ROWTYPE;
 b uuid;boundaries jsonb:='{}';receipt_id uuid;changed integer;
BEGIN
 IF p_request IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_REQUEST_REQUIRED'); END IF;
 -- Exact committed replay is allowed after later source activity only with
 -- current real owner and historical receipt scope still authorized.
 SELECT * INTO p FROM private.fiscal_owner_reporting_opening_plan WHERE id=p_plan AND owner_id=auth.uid() AND line_manifest_digest=p_digest;
 IF NOT FOUND OR NOT private.fiscal_stage_owner(p.organization_id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_OWNER_PLAN_UNKNOWN'); END IF;
 SELECT * INTO existing FROM private.fiscal_prospective_receipt WHERE organization_id=p.organization_id AND request_id=p_request;
 IF FOUND THEN
  IF existing.owner_reporting_opening_plan_id IS DISTINCT FROM p.id OR existing.owner_id IS DISTINCT FROM auth.uid()
   OR NOT public.can_review_fiscal_period(p_branch) OR NOT private.fiscal_receipt_history_scope_valid(p_branch,existing.id)
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_REQUEST_CONFLICT'); END IF;
  RETURN jsonb_build_object('success',true,'receipt_id',existing.id,'replay',true,'historically_certified',false);
 END IF;
 gate:=private.fiscal_late_owner_plan_final_gate(p_branch,p_plan,p_digest);
 IF gate->>'success' IS DISTINCT FROM 'true' OR gate->>'ready' IS DISTINCT FROM 'true' THEN RETURN gate; END IF;
 SELECT * INTO STRICT p FROM private.fiscal_owner_reporting_opening_plan WHERE id=p_plan AND owner_id=auth.uid() AND line_manifest_digest=p_digest;
 SELECT * INTO STRICT d FROM private.fiscal_owner_atomic_dry_run WHERE id=p.dry_run_id AND owner_id=auth.uid() AND organization_id=p.organization_id;
 h:=private.fiscal_owner_holdings_scope_for_owner(p_branch,d.scope_id,d.scope_digest);
 IF h.id IS NULL OR NOT private.fiscal_stage_owner(p.organization_id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_OWNER_PLAN_UNKNOWN'); END IF;
 SELECT * INTO STRICT late FROM private.fiscal_late_coordinate_review WHERE id=p.source_review_id AND owner_id=auth.uid() AND manifest_digest=h.source_digest;
 SELECT * INTO STRICT a FROM private.fiscal_late_observed_archive WHERE id=late.archive_id AND organization_id=p.organization_id AND owner_id=auth.uid() AND source_digest=late.archive_digest AND branch_scope=h.branch_scope;
 SELECT * INTO STRICT proposal FROM private.fiscal_late_coordinate_proposal WHERE id=p.proposal_id AND review_id=late.id AND owner_id=auth.uid() AND proposal_digest=p.proposal_digest;
 SELECT * INTO prior FROM private.fiscal_period_current_receipt(p.organization_id);
 IF prior.id IS NOT NULL AND (private.fiscal_multi_period_model_ready(p.organization_id) IS NOT TRUE OR prior.period_start IS NULL OR prior.through_date+1<>p.period_start)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_PREDECESSOR_REQUIRED'); END IF;
 -- Late receipt is deliberately not a reconstructed pre-cutoff capture.
 -- Preserve exact terminal archived statuses and original immutable identities.
 FOREACH b IN ARRAY h.branch_scope LOOP
  SELECT * INTO c FROM private.fiscal_late_observed_close WHERE archive_id=a.id AND branch_id=b AND business_date=a.through_date;
  IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_TERMINAL_SOURCE_UNKNOWN'); END IF;
  boundaries:=boundaries||jsonb_build_object(b::text,jsonb_build_object('confirmed_new_start',a.through_date+1,'late_archive_id',a.id,'late_archive_digest',a.source_digest,
   'terminal_status',c.source_status,'terminal_source_id',c.source_id,'terminal_source_digest',c.source_digest));
 END LOOP;
 -- Same locked transaction as final gate. No cash, debt, inventory or GL
 -- movements are written here; new reporting openings are the separate plan.
 INSERT INTO private.fiscal_prospective_receipt(organization_id,capture_id,request_id,owner_id,through_date,final_revisions,final_boundaries,choices,reporting_openings,
  receipt_class,period_start,receipt_scope,previous_receipt_id,late_archive_id,late_coordinate_review_id,late_coordinate_proposal_id,late_archive_digest,late_manifest_digest,owner_reporting_opening_plan_id,late_existing_event_observation_id,late_existing_core_projection_id)
 VALUES(p.organization_id,NULL,p_request,auth.uid(),p.through_date,p.revisions,boundaries,proposal.choices,'{}'::jsonb,
  'late_observed_incomplete',p.period_start,h.branch_scope,prior.id,a.id,late.id,proposal.id,a.source_digest,late.manifest_digest,p.id,(gate->>'event_observation_reference')::uuid,(gate->>'core_projection_reference')::uuid) RETURNING id INTO receipt_id;
 UPDATE private.fiscal_period_registry r SET evidence_revision=evidence_revision+1 WHERE r.organization_id=p.organization_id AND r.branch_id=ANY(h.branch_scope)
 AND r.evidence_revision=(p.revisions->>r.branch_id::text)::bigint;
 GET DIAGNOSTICS changed=ROW_COUNT;
 IF changed<>cardinality(h.branch_scope) THEN RAISE EXCEPTION 'FISCAL_FINAL_REVISION_CHANGED'; END IF;
 RETURN jsonb_build_object('success',true,'receipt_id',receipt_id,'replay',false,'historically_certified',false,'operational_balance_changed',false);
EXCEPTION WHEN OTHERS THEN RAISE LOG 'late owner reporting confirmation SQLSTATE %',SQLSTATE;RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_OWNER_CONFIRM_FAILED');
END; $$;


CREATE FUNCTION private.fiscal_late_core_receipt_binding_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF NEW.owner_reporting_opening_plan_id IS NULL AND NEW.late_existing_core_projection_id IS NULL THEN RETURN NEW; END IF;
 IF NEW.owner_reporting_opening_plan_id IS NULL OR NEW.late_existing_core_projection_id IS NULL OR NOT EXISTS(
 SELECT 1 FROM private.fiscal_late_existing_core_projection p WHERE p.id=NEW.late_existing_core_projection_id AND p.organization_id=NEW.organization_id
 AND p.owner_id=NEW.owner_id AND p.observation_id=NEW.late_existing_event_observation_id AND p.unresolved_count=0 AND p.quantity_only_count=0
 AND p.verified_journal_count+p.verified_inventory_count=p.source_count)
 THEN RAISE EXCEPTION 'FISCAL_LATE_CORE_RECEIPT_BINDING_REQUIRED'; END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_core_receipt_binding_guard() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_late_core_receipt_binding_guard BEFORE INSERT ON private.fiscal_prospective_receipt FOR EACH ROW EXECUTE FUNCTION private.fiscal_late_core_receipt_binding_guard();
CREATE FUNCTION private.fiscal_late_existing_core_receipt_report(p_branch uuid,p_receipt uuid,p_from date,p_to date,p_kind text)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE;
BEGIN
 SELECT * INTO r FROM private.fiscal_prospective_receipt WHERE id=p_receipt AND late_existing_core_projection_id IS NOT NULL;
 IF NOT FOUND OR NOT private.fiscal_receipt_history_scope_valid(p_branch,r.id) OR NOT private.fiscal_stage_owner(r.organization_id)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_CORE_RECEIPT_REQUIRED'); END IF;
 RETURN private.fiscal_late_existing_core_report(p_branch,r.late_existing_core_projection_id,p_from,p_to,p_kind);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_existing_core_receipt_report(uuid,uuid,date,date,text) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
