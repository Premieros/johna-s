-- Inactive standalone raw credit purchase return receipt. No public signature,
-- grants, caller GUC, legacy direct route or nested correction changes.
BEGIN;
CREATE FUNCTION private.fiscal_standalone_return_ready(p_org uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT false $$;
-- Copy the exact canonical validated leaf under a private name. Public body
-- remains unchanged (including nested purchase correction). Final activation
-- requires trusted routing beyond this inert prototype.
DO $clone$
DECLARE d text; marker constant text:='CREATE OR REPLACE FUNCTION public.process_purchase_return(';
BEGIN
 d:=pg_get_functiondef('public.process_purchase_return(uuid,jsonb,text)'::regprocedure);
 IF (length(d)-length(replace(d,marker,'')))/length(marker)<>1
  OR position('BRANCH_MISMATCH' IN d)=0
  OR position('    -- ===== VALIDATION PHASE =====' IN d)=0
  OR position('RETURN_EXCEEDS_QUANTITY' IN d)=0
  OR position('_post_journal_entry' IN d)=0
  OR position('TRANSACTION_FAILED' IN d)=0
 THEN RAISE EXCEPTION 'fiscal standalone return canonical leaf drift'; END IF;
 EXECUTE replace(d,marker,'CREATE FUNCTION private.fiscal_standalone_return_leaf(');
END $clone$;
REVOKE ALL ON FUNCTION private.fiscal_standalone_return_leaf(uuid,jsonb,text)
 FROM PUBLIC,anon,authenticated,service_role;

CREATE TABLE private.fiscal_standalone_return_receipt(
 operation_id uuid PRIMARY KEY,
 organization_id uuid NOT NULL REFERENCES public.organizations(id),
 branch_id uuid NOT NULL REFERENCES public.branches(id),
 purchase_id uuid NOT NULL,
 actor_id uuid NOT NULL,
 work_date date NOT NULL,
 request jsonb NOT NULL CHECK(jsonb_typeof(request)='object'),
 result jsonb NOT NULL CHECK(jsonb_typeof(result)='object'),
 journal_id uuid NOT NULL UNIQUE,
 ledger_ids jsonb NOT NULL CHECK(jsonb_typeof(ledger_ids)='array' AND jsonb_array_length(ledger_ids)>0),
 committed_revision bigint NOT NULL CHECK(committed_revision>0),
 created_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
ALTER TABLE private.fiscal_standalone_return_receipt ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_standalone_return_receipt FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_standalone_return_receipt_immutable
 BEFORE UPDATE OR DELETE ON private.fiscal_standalone_return_receipt
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

-- Deliberately narrow: explicit unpaid credit raw return with no header tax
-- or discount, known original purchase journal, one known branch/warehouse.
-- No automatic cash movement, paid supplier release, or unsupported category.
CREATE FUNCTION private.fiscal_execute_standalone_return(p_operation uuid,p_purchase uuid,p_items jsonb,p_reason text)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE actor uuid:=auth.uid(); p public.purchases%ROWTYPE;
 org uuid; scoped_branch uuid; work_date date; locked jsonb; revision bigint;
 old private.fiscal_standalone_return_receipt%ROWTYPE; req jsonb; normalized jsonb;
 prior_j jsonb; prior_l jsonb; added_j uuid[]; added_l jsonb;
 outcome jsonb; j_date date; returned numeric; ap numeric; inventory numeric; net numeric;
 original_count integer; affected integer;
BEGIN
 IF actor IS NULL OR NOT EXISTS(SELECT 1 FROM public.users u WHERE u.id=actor AND u.is_active)
 OR NOT public.can_permission('purchases.manage') THEN RETURN jsonb_build_object('success',false,'error','NOT_ALLOWED'); END IF;
 SELECT * INTO p FROM public.purchases WHERE id=p_purchase;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','PURCHASE_NOT_FOUND'); END IF;
 IF NOT public.user_may_access_branch(p.branch_id) THEN RETURN jsonb_build_object('success',false,'error','BRANCH_MISMATCH'); END IF;
 scoped_branch:=p.branch_id;
 SELECT b.organization_id INTO org FROM public.branches b JOIN public.organizations o ON o.id=b.organization_id
 WHERE b.id=scoped_branch AND b.is_active AND o.is_active;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN'); END IF;
 IF NOT private.fiscal_stage_ready(org) OR NOT private.fiscal_standalone_return_ready(org)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_STANDALONE_RETURN_NOT_READY'); END IF;
 IF p_operation IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RETURN_OPERATION_ID_REQUIRED'); END IF;
 IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' OR jsonb_array_length(p_items)=0 OR jsonb_array_length(p_items)>1000
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_EXPLICIT_RETURN_LINES_REQUIRED'); END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_items) a WHERE jsonb_typeof(a) IS DISTINCT FROM 'object'
    OR NOT COALESCE(pg_input_is_valid(a->>'purchase_item_id','uuid'),false)
    OR jsonb_typeof(a->'quantity') IS DISTINCT FROM 'number'
    OR CASE WHEN jsonb_typeof(a->'quantity')='number' THEN (a->>'quantity')::numeric<=0 ELSE true END
    OR (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(CASE WHEN jsonb_typeof(a)='object' THEN a ELSE '{}'::jsonb END) k)
       IS DISTINCT FROM ARRAY['purchase_item_id','quantity']::text[])
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RETURN_LINES_INVALID'); END IF;
 IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_items) a GROUP BY (a->>'purchase_item_id')::uuid HAVING count(*)<>1)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RETURN_LINES_INVALID'); END IF;
 SELECT jsonb_agg(jsonb_build_object('purchase_item_id',(a->>'purchase_item_id')::uuid,'quantity',(a->>'quantity')::numeric)
  ORDER BY (a->>'purchase_item_id')::uuid) INTO normalized FROM jsonb_array_elements(p_items) a;
 req:=jsonb_build_object('items',normalized,'reason',p_reason);
 -- Ordered existing registry before settings/state and original row lock.
 locked:=private.fiscal_scope_revisions(org,ARRAY[scoped_branch]);
 IF locked IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_UNKNOWN'); END IF;
 PERFORM 1 FROM public.branch_settings WHERE branch_id=scoped_branch FOR SHARE;
 PERFORM 1 FROM public.business_day_state WHERE branch_id=scoped_branch FOR SHARE;
 work_date:=private.fiscal_stage_current_fixed_date(org,scoped_branch);
 IF work_date IS NULL OR work_date IS DISTINCT FROM CURRENT_DATE
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RETURN_DATE_UNVERIFIED'); END IF;
 PERFORM private.fiscal_assert_open_date(org,scoped_branch,work_date);
 SELECT * INTO p FROM public.purchases WHERE id=p_purchase FOR UPDATE;
 IF NOT FOUND OR p.branch_id IS DISTINCT FROM scoped_branch OR NOT public.user_may_access_branch(p.branch_id)
  OR NOT public.can_permission('purchases.manage') OR NOT EXISTS(SELECT 1 FROM public.users u WHERE u.id=actor AND u.is_active)
  OR NOT EXISTS(SELECT 1 FROM public.branches b JOIN public.organizations o ON o.id=b.organization_id
     WHERE b.id=scoped_branch AND b.organization_id=org AND b.is_active AND o.is_active)
  OR NOT private.fiscal_stage_ready(org) OR NOT private.fiscal_standalone_return_ready(org)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCOPE_CHANGED'); END IF;
 SELECT * INTO old FROM private.fiscal_standalone_return_receipt r WHERE r.operation_id=p_operation;
 IF FOUND THEN
  IF old.actor_id=actor AND old.organization_id=org AND old.branch_id=scoped_branch
   AND old.purchase_id=p_purchase AND old.request=req AND old.work_date=work_date
  THEN RETURN jsonb_build_object('success',true,'replay',true,'operation_id',old.operation_id,
     'journal_id',old.journal_id,'ledger_ids',old.ledger_ids,'result',old.result,'committed_revision',old.committed_revision); END IF;
  RETURN jsonb_build_object('success',false,'error','FISCAL_RETURN_OPERATION_CONFLICT');
 END IF;
 IF p.status IS DISTINCT FROM 'completed' OR p.payment_method IS DISTINCT FROM 'credit'
  OR p.paid_amount IS DISTINCT FROM 0 OR p.tax_amount IS DISTINCT FROM 0 OR p.discount_amount IS DISTINCT FROM 0
  OR p.total IS NULL OR p.total<=0
  OR NOT EXISTS(SELECT 1 FROM public.warehouses w WHERE w.id=p.warehouse_id AND w.branch_id=scoped_branch AND w.is_active)
  OR NOT EXISTS(SELECT 1 FROM public.suppliers s WHERE s.id=p.supplier_id AND s.branch_id=scoped_branch)
  OR EXISTS(SELECT 1 FROM public.purchase_items i WHERE i.purchase_id=p_purchase AND
     (i.product_id IS NOT NULL OR i.raw_material_id IS NULL OR NOT EXISTS(
       SELECT 1 FROM public.raw_materials m WHERE m.id=i.raw_material_id AND m.branch_id=scoped_branch)))
  OR EXISTS(SELECT 1 FROM jsonb_array_elements(normalized) a WHERE NOT EXISTS(
    SELECT 1 FROM public.purchase_items i WHERE i.id=(a->>'purchase_item_id')::uuid AND i.purchase_id=p_purchase))
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RETURN_SOURCE_UNSUPPORTED'); END IF;
 SELECT count(*) INTO original_count FROM public.journal_entries j WHERE j.branch_id=scoped_branch
   AND j.reference_type='purchase' AND j.reference_id=p_purchase;
 IF original_count<>1 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RETURN_ORIGINAL_JOURNAL_UNVERIFIED'); END IF;
 -- Current public leaf/clone must remain byte-equivalent, and journal writer
 -- must retain the verified date assignment. Any drift requires fresh review.
 IF NOT EXISTS(SELECT 1 FROM pg_proc a,pg_proc b
   WHERE a.oid='public.process_purchase_return(uuid,jsonb,text)'::regprocedure
    AND b.oid='private.fiscal_standalone_return_leaf(uuid,jsonb,text)'::regprocedure
    AND a.prosrc=b.prosrc AND a.prosecdef=b.prosecdef AND a.proconfig IS NOT DISTINCT FROM b.proconfig)
 OR position('CURRENT_DATE' IN pg_get_functiondef('public._post_journal_entry(uuid,text,uuid,text,text,jsonb)'::regprocedure))=0
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_RETURN_CANONICAL_SOURCE_DRIFT'); END IF;
 SELECT COALESCE(jsonb_agg(j.id::text),'[]'::jsonb) INTO prior_j FROM public.journal_entries j
   WHERE j.branch_id=scoped_branch AND j.reference_type='purchase_return' AND j.reference_number=p.invoice_number;
 SELECT COALESCE(jsonb_agg(l.id::text),'[]'::jsonb) INTO prior_l FROM public.inventory_ledger l
   WHERE l.branch_id=scoped_branch AND l.reference_type='purchase_return' AND l.reference_id=p_purchase;
 outcome:=private.fiscal_standalone_return_leaf(p_purchase,normalized,p_reason);
 IF outcome->>'success' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'FISCAL_RETURN_CANONICAL_FAILURE:%',outcome->>'error'; END IF;
 SELECT array_agg(j.id ORDER BY j.id) INTO added_j FROM public.journal_entries j
   WHERE j.branch_id=scoped_branch AND j.reference_type='purchase_return' AND j.reference_number=p.invoice_number AND NOT prior_j ? j.id::text;
 SELECT COALESCE(jsonb_agg(l.id::text ORDER BY l.id),'[]'::jsonb) INTO added_l FROM public.inventory_ledger l
   WHERE l.branch_id=scoped_branch AND l.reference_type='purchase_return' AND l.reference_id=p_purchase AND NOT prior_l ? l.id::text;
 IF cardinality(added_j) IS DISTINCT FROM 1 OR jsonb_array_length(added_l)=0
  OR EXISTS(SELECT 1 FROM public.inventory_ledger l WHERE added_l ? l.id::text AND
    (l.branch_id IS DISTINCT FROM scoped_branch OR l.warehouse_id IS DISTINCT FROM p.warehouse_id
     OR l.quantity>=0 OR l.product_id IS NOT NULL OR l.raw_material_id IS NULL OR NOT EXISTS(
       SELECT 1 FROM public.purchase_items i JOIN jsonb_array_elements(normalized) a ON i.id=(a->>'purchase_item_id')::uuid
       WHERE i.purchase_id=p_purchase AND i.raw_material_id=l.raw_material_id)))
 THEN RAISE EXCEPTION 'FISCAL_RETURN_EFFECT_IDENTITY_UNVERIFIED'; END IF;
 SELECT entry_date INTO j_date FROM public.journal_entries WHERE id=added_j[1];
 IF j_date IS DISTINCT FROM work_date OR private.fiscal_stage_current_fixed_date(org,scoped_branch) IS DISTINCT FROM work_date
 THEN RAISE EXCEPTION 'FISCAL_RETURN_DATE_CHANGED'; END IF;
 IF jsonb_typeof(outcome->'returned_amount') IS DISTINCT FROM 'number' THEN RAISE EXCEPTION 'FISCAL_RETURN_AMOUNT_UNKNOWN'; END IF;
 returned:=(outcome->>'returned_amount')::numeric;
 SELECT round(COALESCE(sum(l.debit-l.credit),0),2),
  round(COALESCE(sum(l.debit-l.credit) FILTER(WHERE l.account_id=public.resolve_account_key(scoped_branch,'ap')),0),2),
  round(COALESCE(sum(l.debit-l.credit) FILTER(WHERE l.account_id=public.resolve_account_key(scoped_branch,'inventory_rm')),0),2)
 INTO net,ap,inventory FROM public.journal_entry_lines l WHERE l.journal_entry_id=added_j[1];
 IF returned<=0 OR net<>0 OR ap<>returned OR inventory<>-returned OR EXISTS(
   SELECT 1 FROM public.journal_entry_lines l WHERE l.journal_entry_id=added_j[1]
   AND l.account_id NOT IN(public.resolve_account_key(scoped_branch,'ap'),public.resolve_account_key(scoped_branch,'inventory_rm')))
 THEN RAISE EXCEPTION 'FISCAL_RETURN_JOURNAL_UNVERIFIED'; END IF;
 revision:=(locked->>scoped_branch::text)::bigint;
 UPDATE private.fiscal_period_registry r SET evidence_revision=evidence_revision+1
 WHERE r.organization_id=org AND r.branch_id=scoped_branch AND r.evidence_revision=revision;
 GET DIAGNOSTICS affected=ROW_COUNT;
 IF affected<>1 THEN RAISE EXCEPTION 'FISCAL_RETURN_REVISION_CHANGED'; END IF;
 INSERT INTO private.fiscal_standalone_return_receipt(operation_id,organization_id,branch_id,purchase_id,actor_id,work_date,request,result,journal_id,ledger_ids,committed_revision)
 VALUES(p_operation,org,scoped_branch,p_purchase,actor,work_date,req,outcome,added_j[1],added_l,revision+1);
 RETURN jsonb_build_object('success',true,'replay',false,'operation_id',p_operation,'journal_id',added_j[1],
   'ledger_ids',added_l,'result',outcome,'committed_revision',revision+1);
END;
$$;
REVOKE ALL ON FUNCTION private.fiscal_standalone_return_ready(uuid),private.fiscal_execute_standalone_return(uuid,uuid,jsonb,text)
 FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
