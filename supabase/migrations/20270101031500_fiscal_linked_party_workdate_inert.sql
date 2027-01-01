-- Resolve only exact source-linked native calendar labels. No old ledger rewrite or seal.
BEGIN;
CREATE FUNCTION private.fiscal_late_payment_linked_workdate(o private.fiscal_late_existing_event_observation)
RETURNS TABLE(id text,proof jsonb) LANGUAGE sql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
 WITH conflicts AS MATERIALIZED (
 SELECT e,j.reference_type,j.reference_id,j.reference_number,j.created_at,j.entry_date
 FROM private.fiscal_late_existing_event e JOIN public.journal_entries j ON j.id::text=e.source_id AND j.branch_id=e.branch_id
 WHERE e.observation_id=o.id AND e.source_kind='journal' AND e.recognition_status IN('date_conflict','late_old_effective_date')
 AND j.reference_type IN('payment','employee_receivable_payment','supplier_payment') AND j.created_at=e.event_at AND j.entry_date=e.declared_date
 AND j.entry_date IN((j.created_at AT TIME ZONE 'UTC')::date,(j.created_at AT TIME ZONE 'Africa/Cairo')::date)
 ), documents AS MATERIALIZED (
 SELECT x.e,x.reference_type,x.reference_number,x.created_at,x.entry_date,p.id document_id,p.customer_id party_id,p.amount,md5(to_jsonb(p)::text) document_digest,'customer_payment' family,'ar' semantic
 FROM conflicts x JOIN public.customer_payments p ON p.id=x.reference_id AND p.branch_id=(x.e).branch_id AND p.created_at=x.created_at AND p.reference_number IS NOT DISTINCT FROM x.reference_number
 JOIN public.customers cu ON cu.id=p.customer_id AND cu.branch_id=p.branch_id
 WHERE x.reference_type='payment' OR (x.reference_type='employee_receivable_payment' AND cu.customer_type='employee' AND p.sale_id IS NULL)
 UNION ALL
 SELECT x.e,x.reference_type,x.reference_number,x.created_at,x.entry_date,p.id,p.supplier_id,p.amount,md5(to_jsonb(p)::text),'supplier_payment','ap'
 FROM conflicts x JOIN public.supplier_payments p ON p.id=x.reference_id AND p.branch_id=(x.e).branch_id AND p.created_at=x.created_at AND p.reference_number IS NOT DISTINCT FROM x.reference_number
 JOIN public.suppliers su ON su.id=p.supplier_id AND su.branch_id=p.branch_id
 WHERE x.reference_type='supplier_payment' AND p.allocation_mode IN('managed','legacy')
 AND (SELECT coalesce(sum(CASE z.event_type WHEN 'apply' THEN z.amount ELSE -z.amount END),0) FROM public.supplier_payment_allocations z WHERE z.supplier_payment_id=p.id) BETWEEN 0 AND p.amount
 ), proven AS (
 SELECT d.*,p.window_digest,p.effective_date
 FROM documents d JOIN private.fiscal_late_existing_event p ON p.observation_id=o.id AND p.branch_id=(d.e).branch_id AND p.source_kind=d.family AND p.source_id=d.document_id::text AND p.source_role='document' AND p.recognition_status='recognized_lifecycle' AND p.source_digest=d.document_digest AND p.event_at=d.created_at AND p.recorded_at=d.created_at
 JOIN public.account_mappings m ON m.branch_id=(d.e).branch_id AND m.semantic_key=d.semantic
 WHERE d.amount>0 AND p.effective_date<>d.entry_date
 AND (SELECT count(*) FROM public.journal_entries j WHERE j.branch_id=(d.e).branch_id AND j.reference_id=d.document_id AND j.created_at=d.created_at AND j.reference_number IS NOT DISTINCT FROM d.reference_number AND j.reference_type IN('payment','employee_receivable_payment','supplier_payment'))=1
 AND (SELECT sum(CASE WHEN d.semantic='ar' THEN l.credit-l.debit ELSE l.debit-l.credit END) FROM public.journal_entry_lines l WHERE l.journal_entry_id=(d.e).source_id::uuid AND l.account_id=m.account_id AND CASE WHEN d.semantic='ar' THEN l.customer_id=d.party_id AND l.supplier_id IS NULL ELSE l.supplier_id=d.party_id AND l.customer_id IS NULL END)=d.amount
 )
 SELECT (e).source_id,jsonb_build_object('journal_id',(e).source_id,'source_digest',(e).source_digest,'declared_entry_date',entry_date,'work_date',effective_date,'window_digest',window_digest,'date_resolution','linked_native_calendar_date_not_work_date','source_family',family,'source_document_id',document_id,'source_document_digest',document_digest)
 FROM proven
$$;
REVOKE ALL ON FUNCTION private.fiscal_late_payment_linked_workdate(private.fiscal_late_existing_event_observation) FROM PUBLIC,anon,authenticated,service_role;
CREATE OR REPLACE FUNCTION private.fiscal_late_existing_core_materialize(o private.fiscal_late_existing_event_observation)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 WITH cash AS MATERIALIZED (
 SELECT private.fiscal_late_cash_reconciliation_materialize(o) proof
 WHERE EXISTS(SELECT 1 FROM private.fiscal_late_existing_event e WHERE e.observation_id=o.id AND e.source_kind='journal' AND e.recognition_status IN('date_conflict','late_old_effective_date'))
 ), linked_candidates AS MATERIALIZED (
 SELECT j->>'journal_id' id,j proof FROM cash CROSS JOIN LATERAL jsonb_array_elements(cash.proof->'rows')p
 CROSS JOIN LATERAL jsonb_array_elements(p->'payload'->'journals')j
 WHERE p->>'status'='verified' AND j->>'date_resolution'='linked_native_calendar_date_not_work_date'
 UNION ALL SELECT id,proof FROM private.fiscal_late_payment_linked_workdate(o)
 ), linked AS MATERIALIZED (
 SELECT id,(jsonb_agg(proof)->0) proof FROM linked_candidates GROUP BY id HAVING count(*)=1
 ), source AS MATERIALIZED (
 SELECT e,CASE WHEN l.proof IS NULL THEN private.fiscal_late_existing_core_payload(o,e) ELSE private.fiscal_late_existing_core_bound_payload(o,e,l.proof) END proof FROM private.fiscal_late_existing_event e LEFT JOIN linked l ON e.source_kind='journal' AND e.source_id=l.id
 WHERE e.observation_id=o.id AND e.source_kind IN('journal','inventory')
 ), pins AS MATERIALIZED (
 SELECT jsonb_build_object('branch_id',(e).branch_id,'source_kind',(e).source_kind,'source_id',(e).source_id,'effective_date',CASE WHEN proof->>'status'='verified_journal' AND proof->'payload'->>'effective_work_date' IS NOT NULL THEN (proof->'payload'->>'effective_work_date')::date ELSE (e).effective_date END,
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

CREATE OR REPLACE FUNCTION private.fiscal_late_party_journal_fact(o private.fiscal_late_existing_event_observation,c private.fiscal_late_existing_core_projection,p_branch uuid,p_journal uuid,p_cutoff timestamptz,p_through date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE j public.journal_entries%ROWTYPE;k private.fiscal_late_existing_core_pin%ROWTYPE;digest text;lines jsonb;n int;dr numeric;cr numeric;bad boolean;status text;
BEGIN
 SELECT * INTO j FROM public.journal_entries WHERE id=p_journal AND branch_id=p_branch;
 IF NOT FOUND OR j.created_at IS NULL OR j.entry_date IS NULL OR p_cutoff IS NULL THEN RETURN NULL; END IF;
 SELECT md5(jsonb_build_array(to_jsonb(j),coalesce(jsonb_agg(to_jsonb(l) ORDER BY l.id),'[]'::jsonb))::text),
  count(*)::int,sum(l.debit),sum(l.credit),
  bool_or(l.debit IS NULL OR l.credit IS NULL OR l.debit<0 OR l.credit<0 OR (l.debit>0 AND l.credit>0) OR (l.debit=0 AND l.credit=0)
   OR l.created_at IS DISTINCT FROM j.created_at OR a.id IS NULL OR a.branch_id IS DISTINCT FROM p_branch
   OR (l.customer_id IS NOT NULL AND (cu.id IS NULL OR cu.branch_id IS DISTINCT FROM p_branch))
   OR (l.supplier_id IS NOT NULL AND (su.id IS NULL OR su.branch_id IS DISTINCT FROM p_branch))
   OR (l.customer_id IS NOT NULL AND l.supplier_id IS NOT NULL)),
  coalesce(jsonb_agg(jsonb_build_object('line_id',l.id,'account_id',l.account_id,'customer_id',l.customer_id,'supplier_id',l.supplier_id,'debit',l.debit,'credit',l.credit) ORDER BY l.id),'[]'::jsonb)
 INTO digest,n,dr,cr,bad,lines FROM public.journal_entry_lines l
 LEFT JOIN public.chart_of_accounts a ON a.id=l.account_id LEFT JOIN public.customers cu ON cu.id=l.customer_id LEFT JOIN public.suppliers su ON su.id=l.supplier_id WHERE l.journal_entry_id=j.id;
 IF n<2 OR bad IS DISTINCT FROM false OR dr IS NULL OR dr<=0 OR dr IS DISTINCT FROM cr THEN RETURN NULL; END IF;
 IF j.created_at<p_cutoff AND j.entry_date<=p_through THEN status:='old_recorded_book';
 ELSIF j.created_at>=p_cutoff AND j.created_at<=o.observed_at THEN
  SELECT * INTO k FROM private.fiscal_late_existing_core_pin WHERE projection_id=c.id AND branch_id=p_branch AND source_kind='journal' AND source_id=j.id::text;
  IF NOT FOUND OR k.proof_status<>'verified_journal' OR k.source_digest IS DISTINCT FROM digest OR k.effective_date IS NULL OR k.effective_date<=p_through OR (k.effective_date IS DISTINCT FROM j.entry_date AND (k.payload->'linked_date_proof'->>'declared_entry_date' IS DISTINCT FROM j.entry_date::text OR k.payload->'linked_date_proof'->>'work_date' IS DISTINCT FROM k.effective_date::text OR k.payload->'linked_date_proof'->>'date_resolution' IS DISTINCT FROM 'linked_native_calendar_date_not_work_date')) THEN RETURN NULL; END IF;
  status:='new_verified_movement';
 ELSE RETURN NULL; END IF;
 RETURN jsonb_build_object('journal_id',j.id,'source_digest',digest,'class',status,'declared_date',j.entry_date,'lines',lines);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_party_journal_fact(private.fiscal_late_existing_event_observation,private.fiscal_late_existing_core_projection,uuid,uuid,timestamptz,date) FROM PUBLIC,anon,authenticated,service_role;

COMMIT;
