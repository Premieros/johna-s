-- Exact date/source recognition for already-recorded new-period events.
-- No replay, journal or stock mutation, no report/account balance rewrite.
-- Date recognition is deliberately not financial/writer completeness.
BEGIN;
CREATE TABLE private.fiscal_late_existing_event_observation(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),archive_id uuid NOT NULL REFERENCES private.fiscal_late_observed_archive(id),
 organization_id uuid NOT NULL,owner_id uuid NOT NULL,request_id uuid NOT NULL,archive_digest text NOT NULL,
 observed_at timestamptz NOT NULL,window_manifest jsonb NOT NULL CHECK(jsonb_typeof(window_manifest)='array'),
 manifest_digest text NOT NULL CHECK(manifest_digest~'^[0-9a-f]{32}$'),
 event_count integer NOT NULL,recognized_count integer NOT NULL,unresolved_count integer NOT NULL,
 historical_omitted_count integer NOT NULL,source_financial_complete boolean NOT NULL DEFAULT false CHECK(NOT source_financial_complete),
 CHECK(event_count=recognized_count+unresolved_count),UNIQUE(archive_id,request_id)
);
CREATE TABLE private.fiscal_late_existing_event(
 observation_id uuid NOT NULL REFERENCES private.fiscal_late_existing_event_observation(id),branch_id uuid NOT NULL,
 source_kind text NOT NULL,source_id text NOT NULL,source_role text NOT NULL,
 event_at timestamptz,recorded_at timestamptz,declared_date date,effective_date date,
 source_digest text NOT NULL CHECK(source_digest~'^[0-9a-f]{32}$'),window_digest text,
 recognition_status text NOT NULL CHECK(recognition_status IN('recognized_new','recognized_lifecycle','unresolved_terminal','unresolved_window','overlapping_windows','late_old_effective_date','date_conflict','unresolved_scope','cross_boundary_open_work','retired_source')),
 CHECK((recognition_status IN('recognized_new','recognized_lifecycle'))=(effective_date IS NOT NULL AND window_digest IS NOT NULL)),
 PRIMARY KEY(observation_id,branch_id,source_kind,source_id,source_role)
);
ALTER TABLE private.fiscal_late_existing_event_observation ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.fiscal_late_existing_event ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_late_existing_event_observation,private.fiscal_late_existing_event FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_late_existing_observation_immutable BEFORE UPDATE OR DELETE ON private.fiscal_late_existing_event_observation FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE TRIGGER fiscal_late_existing_event_immutable BEFORE UPDATE OR DELETE ON private.fiscal_late_existing_event FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

-- Saved close windows use original row identity, date, and explicit timezone.
-- Current open window is eligible only from actual business_day_state plus
-- unchanged fixed branch settings. We never infer a historical date from UTC.
CREATE FUNCTION private.fiscal_late_existing_windows(a private.fiscal_late_observed_archive,p_observed timestamptz)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE b uuid;t private.fiscal_late_observed_close%ROWTYPE;c public.daily_closes%ROWTYPE;
 cfg public.branch_settings%ROWTYPE;st public.business_day_state%ROWTYPE;ws timestamptz;we timestamptz;
 cutoff timestamptz;prior_end timestamptz;digest text;windows jsonb;result jsonb:='[]';bad int;terminal_valid boolean;
 iso constant text:='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$';
BEGIN
 FOREACH b IN ARRAY a.branch_scope LOOP
  cutoff:=NULL;prior_end:=NULL;windows:='[]';bad:=0;terminal_valid:=false;
  SELECT * INTO t FROM private.fiscal_late_observed_close WHERE archive_id=a.id AND branch_id=b AND business_date=a.through_date;
  IF FOUND AND t.source_status='recorded_consistent' AND t.original_row->'report_snapshot'->>'business_day_mode'='fixed_time' AND t.source_digest=md5(t.original_row::text)
   AND COALESCE((t.original_row->'report_snapshot'->>'window_end')~iso,false)
   AND pg_input_is_valid(t.original_row->'report_snapshot'->>'window_end','timestamp with time zone')
   AND EXISTS(SELECT 1 FROM public.daily_closes d WHERE d.id=t.source_id AND d.branch_id=b AND d.business_date=a.through_date AND md5(to_jsonb(d)::text)=t.source_digest)
  THEN cutoff:=(t.original_row->'report_snapshot'->>'window_end')::timestamptz;prior_end:=cutoff;terminal_valid:=true; END IF;
  FOR c IN SELECT * FROM public.daily_closes d WHERE d.branch_id=b AND d.business_date>a.through_date AND d.business_date<=(p_observed AT TIME ZONE 'Africa/Cairo')::date ORDER BY d.business_date,d.id LOOP
   IF c.status IS DISTINCT FROM 'closed' OR c.report_snapshot->>'business_day_mode' IS DISTINCT FROM 'fixed_time'
    OR NOT COALESCE((c.report_snapshot->>'window_start')~iso,false) OR NOT COALESCE((c.report_snapshot->>'window_end')~iso,false)
    OR NOT pg_input_is_valid(c.report_snapshot->>'window_start','timestamp with time zone') OR NOT pg_input_is_valid(c.report_snapshot->>'window_end','timestamp with time zone')
    OR c.closed_at IS NULL OR c.created_at IS NULL OR (SELECT count(*) FROM public.daily_closes d WHERE d.branch_id=b AND d.business_date=c.business_date)<>1
   THEN bad:=bad+1;CONTINUE; END IF;
   ws:=(c.report_snapshot->>'window_start')::timestamptz;we:=(c.report_snapshot->>'window_end')::timestamptz;
   IF ws>=we OR (ws AT TIME ZONE 'Africa/Cairo')::date IS DISTINCT FROM c.business_date OR (we AT TIME ZONE 'Africa/Cairo')::date>c.business_date+1
    OR c.closed_at<we OR c.created_at<we OR c.closed_at>p_observed OR we>p_observed OR (prior_end IS NOT NULL AND ws<prior_end)
   THEN bad:=bad+1;CONTINUE; END IF;
   digest:=md5(jsonb_build_array(c.id,md5(to_jsonb(c)::text),ws,we,c.business_date)::text);
   windows:=windows||jsonb_build_array(jsonb_build_object('date',c.business_date,'start',ws,'end',we,'source','saved_daily_close','source_id',c.id,'digest',digest));
   prior_end:=we;
  END LOOP;
  SELECT * INTO st FROM public.business_day_state WHERE branch_id=b;
  SELECT * INTO cfg FROM public.branch_settings WHERE branch_id=b;
  IF st.business_date>a.through_date AND st.started_at IS NOT NULL AND st.started_at<=p_observed
   AND cfg.business_day_mode='fixed_time' AND cfg.updated_at IS NOT NULL AND cfg.updated_at<=st.started_at
   AND st.updated_at<=p_observed AND NOT EXISTS(SELECT 1 FROM public.daily_closes d WHERE d.branch_id=b AND d.business_date=st.business_date AND d.status='closed')
  THEN
   ws:=st.started_at;we:=private.business_day_fixed_cutoff(b,st.business_date);
   IF we IS NOT NULL AND ws<we AND (ws AT TIME ZONE 'Africa/Cairo')::date=st.business_date AND (prior_end IS NULL OR ws>=prior_end)
   THEN
    digest:=md5(jsonb_build_array(to_jsonb(st),md5(to_jsonb(cfg)::text),ws,we)::text);
    windows:=windows||jsonb_build_array(jsonb_build_object('date',st.business_date,'start',ws,'end',we,'source','current_business_day_state','digest',digest));
   ELSE bad:=bad+1; END IF;
  END IF;
  result:=result||jsonb_build_array(jsonb_build_object('branch',b,'terminal_valid',terminal_valid,'cutoff',cutoff,'terminal_digest',CASE WHEN terminal_valid THEN t.source_digest END,
   'invalid_windows',bad,'windows',windows));
 END LOOP;
 RETURN result;
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_existing_windows(private.fiscal_late_observed_archive,timestamptz) FROM PUBLIC,anon,authenticated,service_role;

-- Exact row identity and source digest only, no names, amounts or raw customer
-- payload exposed. Core financial movements are distinguished from document
-- observations; a document date never duplicates its journal/stock/drawer event.
CREATE FUNCTION private.fiscal_late_existing_source_rows(p_org uuid,p_branch uuid,p_scope uuid[],p_from timestamptz,p_to timestamptz,p_through date)
RETURNS TABLE(source_kind text,source_id text,source_role text,event_at timestamptz,recorded_at timestamptz,declared_date date,origin_at timestamptz,lifecycle boolean,spanning boolean,scope_ok boolean,source_digest text)
LANGUAGE sql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
 SELECT 'journal',j.id::text,'entry',j.created_at,j.created_at,j.entry_date,j.created_at,false,false,true,
  md5(jsonb_build_array(to_jsonb(j),(SELECT coalesce(jsonb_agg(to_jsonb(l) ORDER BY l.id),'[]'::jsonb) FROM public.journal_entry_lines l WHERE l.journal_entry_id=j.id))::text)
 FROM public.journal_entries j WHERE j.branch_id=p_branch AND (j.created_at BETWEEN p_from AND p_to OR (j.entry_date>p_through AND j.created_at<=p_to))
 UNION ALL SELECT 'drawer',o.id::text,'operation',o.created_at,o.created_at,NULL::date,o.created_at,false,false,(sh.opened_at IS NOT NULL AND o.created_at>=sh.opened_at AND (sh.closed_at IS NULL OR o.created_at<=sh.closed_at)),md5(to_jsonb(o)::text)
 FROM public.shift_operations o JOIN public.shifts sh ON sh.id=o.shift_id WHERE sh.branch_id=p_branch AND o.created_at BETWEEN p_from AND p_to
 UNION ALL SELECT 'inventory',l.id::text,'ledger',l.created_at,l.created_at,NULL::date,l.created_at,false,false,
  (l.warehouse_id IS NOT NULL AND EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=l.warehouse_id AND w.branch_id=p_branch)),md5(to_jsonb(l)::text)
 FROM public.inventory_ledger l WHERE l.branch_id=p_branch AND l.created_at BETWEEN p_from AND p_to
 UNION ALL SELECT 'treasury',t.id::text,v.role,t.created_at,t.created_at,NULL::date,t.created_at,v.role='record',false,
  (t.organization_id IS NOT DISTINCT FROM p_org AND t.branch_id=ANY(p_scope)
   AND (t.from_account_id IS NOT NULL OR t.to_account_id IS NOT NULL)
   AND (t.from_account_id IS NULL OR (fa.branch_id=t.from_branch_id AND fa.organization_id=p_org AND t.from_branch_id=ANY(p_scope)))
   AND (t.to_account_id IS NULL OR (ta.branch_id=t.to_branch_id AND ta.organization_id=p_org AND t.to_branch_id=ANY(p_scope)))),
  md5(jsonb_build_array(to_jsonb(t),to_jsonb(fa),to_jsonb(ta))::text)
 FROM public.treasury_transactions t LEFT JOIN public.treasury_accounts fa ON fa.id=t.from_account_id LEFT JOIN public.treasury_accounts ta ON ta.id=t.to_account_id
 CROSS JOIN LATERAL(VALUES('record',t.branch_id),('out',t.from_branch_id),('in',t.to_branch_id))v(role,bid)
 WHERE v.bid=p_branch AND t.created_at BETWEEN p_from AND p_to
 UNION ALL SELECT 'sale',s.id::text,'document',s.created_at,s.created_at,NULL::date,s.created_at,true,false,(s.warehouse_id IS NULL OR EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=s.warehouse_id AND w.branch_id=p_branch)),
  md5(jsonb_build_array(to_jsonb(s),(SELECT coalesce(jsonb_agg(to_jsonb(i) ORDER BY i.id),'[]'::jsonb) FROM public.sale_items i WHERE i.sale_id=s.id))::text)
 FROM public.sales s WHERE s.branch_id=p_branch AND s.created_at BETWEEN p_from AND p_to
 UNION ALL SELECT 'sale_payment',p.id::text,'tender',p.created_at,p.created_at,NULL::date,p.created_at,true,false,
  EXISTS(SELECT 1 FROM public.sales s WHERE s.id=p.sale_id AND s.branch_id=p_branch),md5(to_jsonb(p)::text)
 FROM public.sale_payments p WHERE p.branch_id=p_branch AND p.created_at BETWEEN p_from AND p_to
 UNION ALL SELECT 'expense',e.id::text,'document',e.created_at,e.created_at,e.expense_date,e.created_at,true,false,
  (e.shift_id IS NULL OR EXISTS(SELECT 1 FROM public.shifts s WHERE s.id=e.shift_id AND s.branch_id=p_branch)),md5(to_jsonb(e)::text)
 FROM public.expenses e WHERE e.branch_id=p_branch AND (e.created_at BETWEEN p_from AND p_to OR (e.expense_date>p_through AND e.created_at<=p_to))
 UNION ALL SELECT 'customer_payment',p.id::text,'document',p.created_at,p.created_at,NULL::date,p.created_at,true,false,EXISTS(SELECT 1 FROM public.customers c WHERE c.id=p.customer_id AND c.branch_id=p_branch),md5(to_jsonb(p)::text)
 FROM public.customer_payments p WHERE p.branch_id=p_branch AND p.created_at BETWEEN p_from AND p_to
 UNION ALL SELECT 'supplier_payment',p.id::text,'document',p.created_at,p.created_at,NULL::date,p.created_at,true,false,EXISTS(SELECT 1 FROM public.suppliers c WHERE c.id=p.supplier_id AND c.branch_id=p_branch),md5(to_jsonb(p)::text)
 FROM public.supplier_payments p WHERE p.branch_id=p_branch AND p.created_at BETWEEN p_from AND p_to
 UNION ALL SELECT 'purchase',p.id::text,'document',coalesce(p.approved_at,p.created_at),greatest(p.approved_at,p.created_at),NULL::date,p.created_at,true,false,((p.warehouse_id IS NULL OR EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=p.warehouse_id AND w.branch_id=p_branch)) AND EXISTS(SELECT 1 FROM public.suppliers c WHERE c.id=p.supplier_id AND c.branch_id=p_branch)),md5(to_jsonb(p)::text)
 FROM public.purchases p WHERE p.branch_id=p_branch AND (p.created_at BETWEEN p_from AND p_to OR p.approved_at BETWEEN p_from AND p_to)
 UNION ALL SELECT 'purchase_receipt',p.id::text,'receipt',p.received_at,p.created_at,NULL::date,p.created_at,true,false,
  (EXISTS(SELECT 1 FROM public.purchases d WHERE d.id=p.purchase_id AND d.branch_id=p_branch) AND (p.warehouse_id IS NULL OR EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=p.warehouse_id AND w.branch_id=p_branch))),md5(to_jsonb(p)::text)
 FROM public.purchase_receipts p WHERE p.branch_id=p_branch AND (p.received_at BETWEEN p_from AND p_to OR p.created_at BETWEEN p_from AND p_to)
 UNION ALL SELECT 'warehouse_transfer',t.id::text,v.role,coalesce(t.approved_at,t.requested_at,t.created_at),greatest(t.updated_at,t.approved_at,t.created_at),NULL::date,t.created_at,true,
  t.approved_at IS NULL,(t.branch_id=ANY(p_scope) AND t.to_branch_id=ANY(p_scope)
   AND EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=t.from_warehouse_id AND w.branch_id=t.branch_id)
   AND EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=t.to_warehouse_id AND w.branch_id=t.to_branch_id)),md5(to_jsonb(t)::text)
 FROM public.warehouse_transfers t CROSS JOIN LATERAL(VALUES('source',t.branch_id),('destination',t.to_branch_id))v(role,bid)
 WHERE v.bid=p_branch AND (t.created_at BETWEEN p_from AND p_to OR t.approved_at BETWEEN p_from AND p_to OR t.updated_at BETWEEN p_from AND p_to)
 UNION ALL SELECT 'stock_count',d.id::text,'document',coalesce(d.applied_at,d.approved_at,d.submitted_at,d.created_at),greatest(d.applied_at,d.approved_at,d.submitted_at,d.created_at),NULL::date,d.created_at,true,d.applied_at IS NULL,
  EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=d.warehouse_id AND w.branch_id=p_branch),md5(to_jsonb(d)::text)
 FROM public.stock_counts d WHERE d.branch_id=p_branch AND (d.created_at BETWEEN p_from AND p_to OR d.applied_at BETWEEN p_from AND p_to OR d.approved_at BETWEEN p_from AND p_to OR d.submitted_at BETWEEN p_from AND p_to)
 UNION ALL SELECT 'waste',d.id::text,'document',coalesce(d.approved_at,d.created_at),greatest(d.approved_at,d.updated_at,d.created_at),NULL::date,d.created_at,true,d.approved_at IS NULL,
  (d.warehouse_id IS NOT NULL AND EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=d.warehouse_id AND w.branch_id=p_branch)),md5(to_jsonb(d)::text)
 FROM public.waste_entries d WHERE d.branch_id=p_branch AND (d.created_at BETWEEN p_from AND p_to OR d.approved_at BETWEEN p_from AND p_to OR d.updated_at BETWEEN p_from AND p_to)
 UNION ALL SELECT 'order',o.id::text,CASE WHEN o.status='open' THEN 'open_document' ELSE 'observed_document' END,greatest(o.updated_at,o.created_at),greatest(o.updated_at,o.created_at),NULL::date,o.created_at,true,true,true,
  md5(jsonb_build_array(to_jsonb(o),(SELECT coalesce(jsonb_agg(to_jsonb(i) ORDER BY i.id),'[]'::jsonb) FROM public.order_items i WHERE i.order_id=o.id))::text)
 FROM public.orders o WHERE o.branch_id=p_branch AND (o.created_at BETWEEN p_from AND p_to OR o.updated_at BETWEEN p_from AND p_to OR o.status='open')
 UNION ALL SELECT 'shift',s.id::text,CASE WHEN s.status='open' THEN 'open_document' ELSE 'observed_document' END,coalesce(s.closed_at,s.opened_at,s.created_at),greatest(s.closed_at,s.opened_at,s.created_at),NULL::date,s.opened_at,true,true,true,md5(to_jsonb(s)::text)
 FROM public.shifts s WHERE s.branch_id=p_branch AND (s.opened_at BETWEEN p_from AND p_to OR s.closed_at BETWEEN p_from AND p_to OR s.status='open')
 UNION ALL SELECT 'bank_reconciliation',r.id::text,CASE WHEN r.status='open' THEN 'open_statement' ELSE 'statement' END,coalesce(r.closed_at,r.created_at),greatest(r.closed_at,r.created_at),r.statement_date,r.created_at,true,true,
  EXISTS(SELECT 1 FROM public.treasury_accounts t WHERE t.id=r.treasury_account_id AND t.branch_id=p_branch AND t.organization_id=p_org AND t.account_type='bank'),md5(to_jsonb(r)::text)
 FROM public.bank_reconciliations r WHERE r.branch_id=p_branch AND (r.created_at BETWEEN p_from AND p_to OR r.closed_at BETWEEN p_from AND p_to OR r.status='open')
 UNION ALL SELECT 'retired_production',d.id::text,'document',greatest(d.created_at,d.updated_at),greatest(d.created_at,d.updated_at),NULL::date,d.created_at,true,true,true,md5(to_jsonb(d)::text)
 FROM public.production_orders d WHERE d.branch_id=p_branch AND (d.created_at BETWEEN p_from AND p_to OR d.updated_at BETWEEN p_from AND p_to)
 UNION ALL SELECT 'retired_production_waste',d.id::text,'document',d.created_at,d.created_at,NULL::date,d.created_at,true,false,true,md5(to_jsonb(d)::text)
 FROM public.production_waste d WHERE d.branch_id=p_branch AND d.created_at BETWEEN p_from AND p_to
$$;
REVOKE ALL ON FUNCTION private.fiscal_late_existing_source_rows(uuid,uuid,uuid[],timestamptz,timestamptz,date) FROM PUBLIC,anon,authenticated,service_role;
-- One stable MVCC observation; bounded source identities only. No old rows
-- copied merely because their original timestamp is in the scan safety margin.
CREATE FUNCTION private.fiscal_late_existing_event_manifest(a private.fiscal_late_observed_archive,p_observed timestamptz)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE windows jsonb;events jsonb;n bigint;historical bigint;recognized bigint;unresolved bigint;digest text;
BEGIN
 IF a.id IS NULL OR a.owner_id IS DISTINCT FROM auth.uid() OR NOT private.fiscal_stage_owner(a.organization_id)
  OR NOT private.fiscal_late_coordinate_permissions() OR cardinality(a.branch_scope)>20
  OR p_observed IS NULL OR p_observed<a.observed_at OR p_observed>a.observed_at+interval '31 days'
  OR (p_observed AT TIME ZONE 'Africa/Cairo')::date-a.through_date>31
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_EVENT_RANGE_UNSUPPORTED'); END IF;
 windows:=private.fiscal_late_existing_windows(a,p_observed);
 WITH branches AS MATERIALIZED (SELECT w,(w->>'branch')::uuid bid,(w->>'cutoff')::timestamptz cutoff FROM jsonb_array_elements(windows)w),
 source_rows AS MATERIALIZED (
  SELECT b.bid,b.cutoff,b.w,s.*
  FROM branches b CROSS JOIN LATERAL private.fiscal_late_existing_source_rows(a.organization_id,b.bid,a.branch_scope,
    (a.through_date::timestamp AT TIME ZONE 'Africa/Cairo'),p_observed,a.through_date)s
  LIMIT 50001
 ), dates AS (
  SELECT s.*,m.n_windows,m.work_date,m.window_digest FROM source_rows s
  LEFT JOIN LATERAL(SELECT count(*) n_windows,min((x->>'date')::date) work_date,min(x->>'digest') window_digest
   FROM jsonb_array_elements(s.w->'windows')x WHERE s.event_at>=(x->>'start')::timestamptz AND s.event_at<(x->>'end')::timestamptz)m ON true
 ), classified AS MATERIALIZED (
  SELECT d.*,CASE
   WHEN d.w->>'terminal_valid' IS DISTINCT FROM 'true' OR d.cutoff IS NULL THEN 'unresolved_terminal'
   WHEN d.event_at IS NULL OR d.recorded_at IS NULL OR d.event_at>p_observed OR d.recorded_at>p_observed THEN 'unresolved_window'
   WHEN d.spanning AND d.origin_at<d.cutoff AND (d.event_at>=d.cutoff OR d.recorded_at>=d.cutoff OR d.source_role IN('open_document','open_statement')) THEN 'cross_boundary_open_work'
   WHEN d.event_at<d.cutoff AND d.declared_date>a.through_date THEN 'date_conflict'
   WHEN d.event_at<d.cutoff AND d.recorded_at>=d.cutoff THEN 'late_old_effective_date'
   WHEN d.event_at<d.cutoff THEN 'historical_omitted'
   WHEN d.scope_ok IS DISTINCT FROM true THEN 'unresolved_scope'
   WHEN d.declared_date<=a.through_date THEN 'late_old_effective_date'
   WHEN d.source_kind IN('retired_production','retired_production_waste') THEN 'retired_source'
   WHEN d.n_windows=0 THEN 'unresolved_window'
   WHEN d.n_windows>1 THEN 'overlapping_windows'
   WHEN d.declared_date IS NOT NULL AND d.declared_date IS DISTINCT FROM d.work_date THEN 'date_conflict'
   WHEN d.lifecycle THEN 'recognized_lifecycle'
   ELSE 'recognized_new' END status
  FROM dates d
 )
 SELECT count(*),count(*) FILTER(WHERE status='historical_omitted'),
  count(*) FILTER(WHERE status IN('recognized_new','recognized_lifecycle')),
  count(*) FILTER(WHERE status NOT IN('recognized_new','recognized_lifecycle','historical_omitted')),
  coalesce(jsonb_agg(jsonb_build_object('branch_id',bid,'source_kind',source_kind,'source_id',source_id,'source_role',source_role,
    'event_at',event_at,'recorded_at',recorded_at,'declared_date',declared_date,
    'effective_date',CASE WHEN status IN('recognized_new','recognized_lifecycle') THEN work_date END,'source_digest',source_digest,
    'window_digest',CASE WHEN status IN('recognized_new','recognized_lifecycle') THEN window_digest END,'recognition_status',status)
    ORDER BY bid,source_kind,source_id,source_role) FILTER(WHERE status<>'historical_omitted'),'[]'::jsonb)
 INTO n,historical,recognized,unresolved,events FROM classified;
 IF n>50000 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_EVENT_LIMIT'); END IF;
 digest:=md5(jsonb_build_object('archive',a.id,'archive_digest',a.source_digest,'observed_at',p_observed,'windows',windows,'events',events)::text);
 RETURN jsonb_build_object('success',true,'observed_at',p_observed,'window_manifest',windows,'events',events,'manifest_digest',digest,
  'event_count',n-historical,'historical_omitted_count',historical,'recognized_count',recognized,'unresolved_count',unresolved);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_existing_event_manifest(private.fiscal_late_observed_archive,timestamptz) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.fiscal_prepare_late_existing_event_observation(p_branch uuid,p_archive uuid,p_digest text,p_request uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE a private.fiscal_late_observed_archive%ROWTYPE;r private.fiscal_late_existing_event_observation%ROWTYPE;m jsonb;summary jsonb;
BEGIN
 a:=private.fiscal_late_archive_for_owner(p_branch,p_archive,p_digest);
 IF a.id IS NULL OR p_request IS NULL OR NOT private.fiscal_late_coordinate_permissions()
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_EVENT_ACCESS_REQUIRED'); END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(a.id::text||':'||p_request::text,0));
 SELECT * INTO r FROM private.fiscal_late_existing_event_observation WHERE archive_id=a.id AND request_id=p_request;
 IF FOUND THEN
  IF r.owner_id IS DISTINCT FROM auth.uid() OR r.archive_digest IS DISTINCT FROM a.source_digest
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REQUEST_CONFLICT'); END IF;
 ELSE
  m:=private.fiscal_late_existing_event_manifest(a,statement_timestamp());
  IF m->>'success' IS DISTINCT FROM 'true' THEN RETURN m; END IF;
  INSERT INTO private.fiscal_late_existing_event_observation(archive_id,organization_id,owner_id,request_id,archive_digest,observed_at,window_manifest,manifest_digest,event_count,recognized_count,unresolved_count,historical_omitted_count)
  VALUES(a.id,a.organization_id,auth.uid(),p_request,a.source_digest,(m->>'observed_at')::timestamptz,m->'window_manifest',m->>'manifest_digest',
   (m->>'event_count')::int,(m->>'recognized_count')::int,(m->>'unresolved_count')::int,(m->>'historical_omitted_count')::int) RETURNING * INTO r;
  INSERT INTO private.fiscal_late_existing_event(observation_id,branch_id,source_kind,source_id,source_role,event_at,recorded_at,declared_date,effective_date,source_digest,window_digest,recognition_status)
  SELECT r.id,(x->>'branch_id')::uuid,x->>'source_kind',x->>'source_id',x->>'source_role',(x->>'event_at')::timestamptz,(x->>'recorded_at')::timestamptz,
   (x->>'declared_date')::date,(x->>'effective_date')::date,x->>'source_digest',x->>'window_digest',x->>'recognition_status'
  FROM jsonb_array_elements(m->'events')x;
 END IF;
 SELECT coalesce(jsonb_object_agg(source_kind,stats),'{}'::jsonb) INTO summary FROM(
  SELECT e.source_kind,jsonb_build_object('total',count(*),'recognized',count(*) FILTER(WHERE recognition_status IN('recognized_new','recognized_lifecycle')),
    'unresolved',count(*) FILTER(WHERE recognition_status NOT IN('recognized_new','recognized_lifecycle'))) stats
  FROM private.fiscal_late_existing_event e WHERE e.observation_id=r.id GROUP BY e.source_kind
 )q;
 RETURN jsonb_build_object('success',true,'observation_reference',r.id,'archive_reference',r.archive_id,'manifest_digest',r.manifest_digest,'observed_at',r.observed_at,
  'event_count',r.event_count,'recognized_count',r.recognized_count,'unresolved_count',r.unresolved_count,'historical_omitted_count',r.historical_omitted_count,
  'source_summary',summary,'date_recognition_only',true,'source_financial_complete',false,'recorded_events_replayed',false,'operational_balance_changed',false,'ready',false,'receipt_created',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_prepare_late_existing_event_observation(uuid,uuid,text,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Actual private date selector for existing records. A recognized lifecycle
-- row is never presented as a financial movement. No old-period window here.
CREATE FUNCTION private.fiscal_late_existing_event_date_read(p_branch uuid,p_observation uuid,p_kind text,p_id text,p_role text,p_from date,p_to date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_late_existing_event_observation%ROWTYPE;a private.fiscal_late_observed_archive%ROWTYPE;e private.fiscal_late_existing_event%ROWTYPE;
BEGIN
 SELECT * INTO r FROM private.fiscal_late_existing_event_observation WHERE id=p_observation AND owner_id=auth.uid();
 IF NOT FOUND OR NOT public.can_review_fiscal_period(p_branch) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_EVENT_ACCESS_REQUIRED'); END IF;
 a:=private.fiscal_late_archive_for_owner(p_branch,r.archive_id,r.archive_digest);
 IF a.id IS NULL OR p_from IS NULL OR p_to IS NULL OR p_from<=a.through_date OR p_to<p_from THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_EVENT_RANGE_UNSUPPORTED'); END IF;
 SELECT * INTO e FROM private.fiscal_late_existing_event WHERE observation_id=r.id AND branch_id=p_branch AND source_kind=p_kind AND source_id=p_id AND source_role=p_role;
 IF NOT FOUND OR e.recognition_status NOT IN('recognized_new','recognized_lifecycle') OR e.effective_date NOT BETWEEN p_from AND p_to
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_EVENT_DATE_UNKNOWN'); END IF;
 RETURN jsonb_build_object('success',true,'date',e.effective_date,'source_digest',e.source_digest,'window_digest',e.window_digest,
  'recognition_status',e.recognition_status,'lifecycle_only',e.recognition_status='recognized_lifecycle','financial_amount_certified',false,'receipt_created',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_existing_event_date_read(uuid,uuid,text,text,text,date,date) FROM PUBLIC,anon,authenticated,service_role;
-- A date observation cannot satisfy the actual final seal. This condition
-- requires a separate financial/source admission proof and stays impossible.
CREATE FUNCTION private.fiscal_late_existing_event_admission_ready(p_org uuid,p_late_review uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT COALESCE((SELECT o.source_financial_complete AND o.unresolved_count=0 AND o.owner_id=auth.uid()
  FROM private.fiscal_late_coordinate_review r JOIN private.fiscal_late_existing_event_observation o ON o.archive_id=r.archive_id
  WHERE r.id=p_late_review AND r.owner_id=auth.uid() AND o.organization_id=p_org ORDER BY o.observed_at DESC,o.id DESC LIMIT 1),false)
$$;
REVOKE ALL ON FUNCTION private.fiscal_late_existing_event_admission_ready(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
ALTER TABLE private.fiscal_prospective_receipt ADD COLUMN late_existing_event_observation_id uuid REFERENCES private.fiscal_late_existing_event_observation(id);
CREATE OR REPLACE FUNCTION private.fiscal_late_owner_plan_final_gate(p_branch uuid,p_plan uuid,p_digest text)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE p private.fiscal_owner_reporting_opening_plan%ROWTYPE;d private.fiscal_owner_atomic_dry_run%ROWTYPE;h private.fiscal_owner_holdings_evidence_scope%ROWTYPE;rechecked jsonb;revisions jsonb;adoption_observation uuid;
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
 IF adoption_observation IS NULL OR private.fiscal_late_existing_event_admission_ready(p.organization_id,p.source_review_id) IS NOT TRUE OR revisions IS NULL OR revisions IS DISTINCT FROM p.revisions
 OR d.summary->>'registry_revision_scope_complete' IS DISTINCT FROM 'true'
 OR d.summary->>'whole_holdings_assessed' IS DISTINCT FROM 'true'
 OR d.summary->>'archive_complete' IS DISTINCT FROM 'true'
 OR d.summary->>'writer_fence_complete' IS DISTINCT FROM 'true'
 OR p.unresolved_count<>0
 OR private.fiscal_stage_ready(p.organization_id) IS NOT TRUE
 OR private.fiscal_prospective_ready(p.organization_id) IS NOT TRUE
 OR private.fiscal_late_receipt_ready(p.organization_id) IS NOT TRUE
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_COMPREHENSIVE_EVIDENCE_REQUIRED','ready',false,'receipt_created',false,'opening_applied',false,'known_obligations_preserved',true); END IF;
 RETURN jsonb_build_object('success',true,'ready',true,'plan_reference',p.id,'scope_reference',h.id,'revisions',revisions,'event_observation_reference',adoption_observation);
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
  receipt_class,period_start,receipt_scope,previous_receipt_id,late_archive_id,late_coordinate_review_id,late_coordinate_proposal_id,late_archive_digest,late_manifest_digest,owner_reporting_opening_plan_id,late_existing_event_observation_id)
 VALUES(p.organization_id,NULL,p_request,auth.uid(),p.through_date,p.revisions,boundaries,proposal.choices,'{}'::jsonb,
  'late_observed_incomplete',p.period_start,h.branch_scope,prior.id,a.id,late.id,proposal.id,a.source_digest,late.manifest_digest,p.id,(gate->>'event_observation_reference')::uuid) RETURNING id INTO receipt_id;
 UPDATE private.fiscal_period_registry r SET evidence_revision=evidence_revision+1 WHERE r.organization_id=p.organization_id AND r.branch_id=ANY(h.branch_scope)
 AND r.evidence_revision=(p.revisions->>r.branch_id::text)::bigint;
 GET DIAGNOSTICS changed=ROW_COUNT;
 IF changed<>cardinality(h.branch_scope) THEN RAISE EXCEPTION 'FISCAL_FINAL_REVISION_CHANGED'; END IF;
 RETURN jsonb_build_object('success',true,'receipt_id',receipt_id,'replay',false,'historically_certified',false,'operational_balance_changed',false);
EXCEPTION WHEN OTHERS THEN RAISE LOG 'late owner reporting confirmation SQLSTATE %',SQLSTATE;RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_OWNER_CONFIRM_FAILED');
END; $$;

CREATE FUNCTION private.fiscal_late_event_receipt_binding_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF NEW.owner_reporting_opening_plan_id IS NULL AND NEW.late_existing_event_observation_id IS NULL THEN RETURN NEW; END IF;
 IF NEW.owner_reporting_opening_plan_id IS NULL OR NEW.late_existing_event_observation_id IS NULL OR NOT EXISTS(
 SELECT 1 FROM private.fiscal_late_existing_event_observation o WHERE o.id=NEW.late_existing_event_observation_id AND o.organization_id=NEW.organization_id
  AND o.owner_id=NEW.owner_id AND o.archive_id=NEW.late_archive_id AND o.archive_digest=NEW.late_archive_digest AND o.source_financial_complete AND o.unresolved_count=0)
 THEN RAISE EXCEPTION 'FISCAL_LATE_EVENT_RECEIPT_BINDING_REQUIRED'; END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_event_receipt_binding_guard() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_late_event_receipt_binding_guard BEFORE INSERT ON private.fiscal_prospective_receipt FOR EACH ROW EXECUTE FUNCTION private.fiscal_late_event_receipt_binding_guard();
CREATE FUNCTION private.fiscal_late_existing_event_receipt_date_read(p_branch uuid,p_receipt uuid,p_kind text,p_id text,p_role text,p_from date,p_to date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE;
BEGIN
 SELECT * INTO r FROM private.fiscal_prospective_receipt WHERE id=p_receipt AND late_existing_event_observation_id IS NOT NULL;
 IF NOT FOUND OR NOT private.fiscal_receipt_history_scope_valid(p_branch,r.id) OR NOT private.fiscal_stage_owner(r.organization_id)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_EVENT_RECEIPT_REQUIRED'); END IF;
 RETURN private.fiscal_late_existing_event_date_read(p_branch,r.late_existing_event_observation_id,p_kind,p_id,p_role,p_from,p_to);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_existing_event_receipt_date_read(uuid,uuid,text,text,text,date,date) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
