-- Actual immutable per-account reporting-opening materialization for late
-- review: no posting, no historical reconstruction, no operational reset.
-- The real receipt remains hard-disabled until all mandatory source and
-- writer/archive gates are proven; only explicit matching owner choices bind.
BEGIN;
CREATE TABLE private.fiscal_owner_reporting_opening_plan(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL REFERENCES public.organizations(id),owner_id uuid NOT NULL REFERENCES public.users(id),
 dry_run_id uuid NOT NULL REFERENCES private.fiscal_owner_atomic_dry_run(id),scope_id uuid NOT NULL REFERENCES private.fiscal_owner_holdings_evidence_scope(id),
 dry_run_digest text NOT NULL CHECK(dry_run_digest~'^[0-9a-f]{32}$'),request_id uuid NOT NULL,source_review_id uuid NOT NULL,
 proposal_id uuid NOT NULL REFERENCES private.fiscal_late_coordinate_proposal(id),proposal_digest text NOT NULL CHECK(proposal_digest~'^[0-9a-f]{32}$'),
 period_start date NOT NULL,through_date date NOT NULL,opening_date date NOT NULL,
 revisions jsonb NOT NULL CHECK(jsonb_typeof(revisions)='object'),line_manifest_digest text NOT NULL CHECK(line_manifest_digest~'^[0-9a-f]{32}$'),
 line_count integer NOT NULL CHECK(line_count>0),unresolved_count integer NOT NULL CHECK(unresolved_count>=0),
 materialized_at timestamptz NOT NULL DEFAULT statement_timestamp(),UNIQUE(dry_run_id,request_id),CHECK(opening_date=through_date+1)
);
CREATE TABLE private.fiscal_owner_reporting_opening_plan_line(
 plan_id uuid NOT NULL REFERENCES private.fiscal_owner_reporting_opening_plan(id),treasury_account_id uuid NOT NULL,
 branch_id uuid NOT NULL REFERENCES public.branches(id),coordinate_key text NOT NULL CHECK(coordinate_key~'^[0-9a-f]{32}$'),
 account_digest text NOT NULL CHECK(account_digest~'^[0-9a-f]{32}$'),account_label text NOT NULL CHECK(NULLIF(btrim(account_label),'') IS NOT NULL),
 account_type text NOT NULL CHECK(account_type IN('cash','bank')),currency text NOT NULL CHECK(currency~'^[A-Z]{3}$'),
 opening_date date NOT NULL,reporting_amount numeric(18,2) NOT NULL,
 source_mode text NOT NULL CHECK(source_mode IN('owner_document_reporting_opening','owner_missing_terminal_reporting_zero')),
 submission_id uuid NOT NULL REFERENCES private.fiscal_owner_holdings_evidence_submission(id),submission_digest text NOT NULL CHECK(submission_digest~'^[0-9a-f]{32}$'),
 choice_digest text NOT NULL CHECK(choice_digest~'^[0-9a-f]{32}$'),line_digest text NOT NULL CHECK(line_digest~'^[0-9a-f]{32}$'),
 PRIMARY KEY(plan_id,treasury_account_id),UNIQUE(plan_id,coordinate_key),
 CHECK(source_mode<>'owner_missing_terminal_reporting_zero' OR (account_type='cash' AND reporting_amount=0)),
 CHECK(account_type<>'cash' OR reporting_amount>=0)
);
ALTER TABLE private.fiscal_owner_reporting_opening_plan ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.fiscal_owner_reporting_opening_plan_line ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_owner_reporting_opening_plan,private.fiscal_owner_reporting_opening_plan_line FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_owner_reporting_opening_plan_immutable BEFORE UPDATE OR DELETE ON private.fiscal_owner_reporting_opening_plan FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();
CREATE TRIGGER fiscal_owner_reporting_opening_line_immutable BEFORE UPDATE OR DELETE ON private.fiscal_owner_reporting_opening_plan_line FOR EACH ROW EXECUTE FUNCTION private.fiscal_stage_immutable();

CREATE FUNCTION private.fiscal_owner_reporting_account_digest(p_account uuid)
RETURNS text LANGUAGE sql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$SELECT md5(to_jsonb(t)::text) FROM public.treasury_accounts t WHERE id=p_account$$;
REVOKE ALL ON FUNCTION private.fiscal_owner_reporting_account_digest(uuid) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.fiscal_owner_reporting_opening_result(p private.fiscal_owner_reporting_opening_plan,p_replay boolean)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT jsonb_build_object('success',true,'plan_reference',p.id,'dry_run_reference',p.dry_run_id,'dry_run_digest',p.dry_run_digest,
  'opening_date',p.opening_date,'line_manifest_digest',p.line_manifest_digest,'line_count',p.line_count,'unresolved_count',p.unresolved_count,
  'replay',p_replay,'materialized_at',p.materialized_at,'reporting_openings_materialized',true,'historical_amounts_verified',false,
  'operational_balance_changed',false,'known_obligations_preserved',true,'whole_holdings_assessed',false,'archive_complete',false,'writer_fence_complete',false,
  'owner_confirmation_available',false,'ready',false,'opening_applied',false,'receipt_created',false)
  ||jsonb_build_object('rows',COALESCE((SELECT jsonb_agg(jsonb_build_object('branch_id',l.branch_id,'account_label',l.account_label,'account_type',l.account_type,
    'amount',l.reporting_amount,'currency',l.currency,'source_mode',l.source_mode)
    ORDER BY l.branch_id,l.account_label,l.treasury_account_id) FROM private.fiscal_owner_reporting_opening_plan_line l WHERE l.plan_id=p.id),'[]'::jsonb))
$$;
REVOKE ALL ON FUNCTION private.fiscal_owner_reporting_opening_result(private.fiscal_owner_reporting_opening_plan,boolean) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.prepare_fiscal_owner_reporting_openings(p_branch_id uuid,p_dry_run_id uuid,p_dry_run_digest text,p_request_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE d private.fiscal_owner_atomic_dry_run%ROWTYPE;h private.fiscal_owner_holdings_evidence_scope%ROWTYPE;late private.fiscal_late_coordinate_review%ROWTYPE;
 proposal private.fiscal_late_coordinate_proposal%ROWTYPE;prior private.fiscal_owner_reporting_opening_plan%ROWTYPE;
 source_check jsonb;coord jsonb;acceptance jsonb;proof_ref jsonb;candidate jsonb;decision jsonb;sub private.fiscal_owner_holdings_evidence_submission%ROWTYPE;
 account public.treasury_accounts%ROWTYPE;cur text;opening_amount numeric;mode text;line jsonb;lines jsonb:='[]';digest text;count_bound integer:=0;unresolved integer;
BEGIN
 IF p_request_id IS NULL OR p_dry_run_digest IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_PLAN_REQUEST_REQUIRED'); END IF;
 IF NOT public.can_review_fiscal_period(p_branch_id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_SCOPE_UNKNOWN'); END IF;
 SELECT * INTO d FROM private.fiscal_owner_atomic_dry_run WHERE id=p_dry_run_id AND owner_id=auth.uid() AND manifest_digest=p_dry_run_digest;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_DRY_RUN_UNKNOWN'); END IF;
 h:=private.fiscal_owner_holdings_scope_for_owner(p_branch_id,d.scope_id,d.scope_digest);
 IF h.id IS NULL OR NOT private.fiscal_stage_owner(d.organization_id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_SCOPE_UNKNOWN'); END IF;
 IF d.source_class<>'late_coordinate_review' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_PER_ACCOUNT_CHOICES_REQUIRED'); END IF;
 -- Same transaction, same exact immutable dry-run request, organization and
 -- available registry locks. Any changed source/owner evidence must refuse.
 source_check:=public.prepare_fiscal_owner_atomic_dry_run(p_branch_id,d.scope_id,d.scope_digest,d.request_id);
 IF source_check->>'success' IS DISTINCT FROM 'true' OR source_check->>'replay' IS DISTINCT FROM 'true'
 OR source_check->>'dry_run_reference' IS DISTINCT FROM d.id::text OR source_check->>'dry_run_digest' IS DISTINCT FROM d.manifest_digest
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_DRY_RUN_STALE'); END IF;
 SELECT * INTO late FROM private.fiscal_late_coordinate_review WHERE id=d.source_review_id AND owner_id=auth.uid() AND manifest_digest=h.source_digest;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_DRY_RUN_STALE'); END IF;
 SELECT * INTO proposal FROM private.fiscal_late_coordinate_proposal WHERE review_id=late.id AND owner_id=auth.uid() AND proposal_digest=d.proposal_digest
  ORDER BY submitted_at DESC,id DESC LIMIT 1;
 IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_DRY_RUN_STALE'); END IF;
 FOR acceptance IN SELECT x FROM jsonb_array_elements(d.coordinate_acceptances)x
   WHERE x->>'source_status' IN('owner_reporting_document_bound_unverified','owner_reporting_zero_bound_unverified') ORDER BY x->>'branch_id',x->>'key' LOOP
  SELECT x INTO coord FROM jsonb_array_elements(h.coordinates)x WHERE md5(h.id::text||':'||(x->>'kind')||':'||(x->>'branch_id')||':'||(x->>'id'))=acceptance->>'key';
  IF NOT FOUND OR coord->>'kind'<>'treasury' OR coord->>'scope_valid' IS DISTINCT FROM 'true'
   OR coord->>'digest' IS DISTINCT FROM acceptance->>'coordinate_digest'
  THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_COORDINATE_UNKNOWN'); END IF;
  SELECT * INTO account FROM public.treasury_accounts WHERE id=(coord->>'id')::uuid AND branch_id=(coord->>'branch_id')::uuid
   AND is_active AND scope='branch' AND account_type IN('cash','bank') FOR SHARE;
  IF NOT FOUND OR private.fiscal_owner_reporting_account_digest(account.id) IS DISTINCT FROM coord->>'digest'
   OR NULLIF(btrim(account.account_name),'') IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_ACCOUNT_SOURCE_CHANGED'); END IF;
  SELECT bs.currency INTO cur FROM public.branch_settings bs WHERE bs.branch_id=account.branch_id FOR SHARE;
  IF NOT FOUND OR cur IS NULL OR cur!~'^[A-Z]{3}$' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_CURRENCY_UNVERIFIED'); END IF;
  SELECT x INTO proof_ref FROM jsonb_array_elements(d.evidence_refs)x WHERE x->>'coordinate'=acceptance->>'key';
  IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_EVIDENCE_UNKNOWN'); END IF;
  SELECT * INTO sub FROM private.fiscal_owner_holdings_evidence_submission WHERE id=(proof_ref->>'submission')::uuid AND scope_id=h.id AND owner_id=auth.uid()
    AND scope_digest=h.scope_digest AND submission_digest=proof_ref->>'digest';
  IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_EVIDENCE_UNKNOWN'); END IF;
  candidate:=sub.entries->(acceptance->>'key');
  decision:=proposal.choices->'accounts'->md5(late.id::text||':'||(coord->>'branch_id')||':'||(coord->>'id'));
  IF acceptance->>'source_status'='owner_reporting_document_bound_unverified' THEN
   IF candidate->>'mode' IS DISTINCT FROM 'document_candidate' OR candidate->>'document_date' IS DISTINCT FROM (d.through_date+1)::text
   OR candidate->>'document_currency' IS DISTINCT FROM cur OR NOT COALESCE(pg_input_is_valid(candidate->>'document_amount','numeric'),false)
   OR decision->>'mode' IS DISTINCT FROM 'owner_document_candidate' OR jsonb_typeof(decision->'amount') IS DISTINCT FROM 'number'
   OR decision->>'opening_date' IS DISTINCT FROM (d.through_date+1)::text OR candidate->>'reference' IS DISTINCT FROM btrim(decision->>'reference')
   THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_DOCUMENT_CONFLICT'); END IF;
   opening_amount:=(candidate->>'document_amount')::numeric;
   IF opening_amount IS DISTINCT FROM (decision->>'amount')::numeric OR abs(opening_amount)>999999999999.99
    OR opening_amount<>round(opening_amount,2) OR (account.account_type='cash' AND opening_amount<0)
   THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_DOCUMENT_CONFLICT'); END IF;
   mode:='owner_document_reporting_opening';
  ELSE
   IF account.account_type<>'cash' OR candidate->>'mode' IS DISTINCT FROM 'unavailable'
    OR decision->>'mode' IS DISTINCT FROM 'default_zero_unverified' OR decision->'amount' IS DISTINCT FROM '0'::jsonb
    OR NOT EXISTS(SELECT 1 FROM private.fiscal_late_observed_close c WHERE c.archive_id=late.archive_id AND c.branch_id=account.branch_id AND c.business_date=d.through_date AND c.source_status='missing')
   THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_ZERO_NOT_ALLOWED'); END IF;
   opening_amount:=0;mode:='owner_missing_terminal_reporting_zero';
  END IF;
  line:=jsonb_build_object('account_id',account.id,'branch_id',account.branch_id,'coordinate_key',acceptance->>'key',
   'account_digest',coord->>'digest','account_label',account.account_name,'account_type',account.account_type,'currency',cur,'opening_date',d.through_date+1,
   'amount',opening_amount,'source_mode',mode,'submission_id',sub.id,'submission_digest',sub.submission_digest,'choice_digest',md5(decision::text));
  lines:=lines||jsonb_build_array(line||jsonb_build_object('line_digest',md5(line::text)));
  count_bound:=count_bound+1;
  IF count_bound>2000 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_SCOPE_REQUIRES_REVIEW'); END IF;
 END LOOP;
 IF count_bound=0 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_NO_BOUND_ACCOUNT_EVIDENCE'); END IF;
 IF count_bound<>(d.summary->>'owner_reporting_document_choices_bound')::integer+(d.summary->>'owner_reporting_zero_choices_bound')::integer
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_COUNT_MISMATCH'); END IF;
 unresolved:=jsonb_array_length(h.coordinates)-count_bound;
 digest:=md5(jsonb_build_object('dry_run',d.id,'digest',d.manifest_digest,'owner',auth.uid(),'proposal',proposal.proposal_digest,'revisions',d.revisions,'lines',lines)::text);
 SELECT * INTO prior FROM private.fiscal_owner_reporting_opening_plan WHERE dry_run_id=d.id AND request_id=p_request_id;
 IF FOUND THEN
  IF prior.owner_id<>auth.uid() OR prior.dry_run_digest<>d.manifest_digest OR prior.line_manifest_digest<>digest THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_PLAN_STALE'); END IF;
  RETURN private.fiscal_owner_reporting_opening_result(prior,true);
 END IF;
 INSERT INTO private.fiscal_owner_reporting_opening_plan(organization_id,owner_id,dry_run_id,scope_id,dry_run_digest,request_id,source_review_id,proposal_id,proposal_digest,
  period_start,through_date,opening_date,revisions,line_manifest_digest,line_count,unresolved_count)
 VALUES(d.organization_id,auth.uid(),d.id,h.id,d.manifest_digest,p_request_id,late.id,proposal.id,proposal.proposal_digest,d.period_start,d.through_date,d.through_date+1,d.revisions,digest,count_bound,unresolved)
 RETURNING * INTO prior;
 INSERT INTO private.fiscal_owner_reporting_opening_plan_line(plan_id,treasury_account_id,branch_id,coordinate_key,account_digest,account_label,account_type,currency,opening_date,reporting_amount,source_mode,submission_id,submission_digest,choice_digest,line_digest)
 SELECT prior.id,(x->>'account_id')::uuid,(x->>'branch_id')::uuid,x->>'coordinate_key',x->>'account_digest',x->>'account_label',x->>'account_type',x->>'currency',
 (x->>'opening_date')::date,(x->>'amount')::numeric,x->>'source_mode',(x->>'submission_id')::uuid,x->>'submission_digest',x->>'choice_digest',x->>'line_digest'
 FROM jsonb_array_elements(lines)x;
 RETURN private.fiscal_owner_reporting_opening_result(prior,false);
EXCEPTION WHEN lock_not_available THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SOURCE_SCOPE_BUSY');
WHEN OTHERS THEN RAISE LOG 'fiscal owner reporting opening materialization SQLSTATE %',SQLSTATE;RETURN jsonb_build_object('success',false,'error','FISCAL_OPENING_PLAN_MATERIALIZATION_FAILED');
END; $$;
REVOKE ALL ON FUNCTION public.prepare_fiscal_owner_reporting_openings(uuid,uuid,text,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.prepare_fiscal_owner_reporting_openings(uuid,uuid,text,uuid) TO authenticated;
-- Explicit future late owner receipt path. The old synthetic legacy receipt
-- shape remains readable, but this new path can never bypass exact materialized
-- owner openings, all source evidence, and committed date/reader readiness.
ALTER TABLE private.fiscal_prospective_receipt
 ADD COLUMN owner_reporting_opening_plan_id uuid UNIQUE REFERENCES private.fiscal_owner_reporting_opening_plan(id);
CREATE FUNCTION private.fiscal_late_owner_plan_final_gate(p_branch uuid,p_plan uuid,p_digest text)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE p private.fiscal_owner_reporting_opening_plan%ROWTYPE;d private.fiscal_owner_atomic_dry_run%ROWTYPE;h private.fiscal_owner_holdings_evidence_scope%ROWTYPE;rechecked jsonb;revisions jsonb;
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
 -- Distinct true prerequisites: a late observation is not historical
 -- certification, but preserved archive sources and proven future date fences
 -- are still required. No synthetic document count confers readiness.
 IF revisions IS NULL OR revisions IS DISTINCT FROM p.revisions
 OR d.summary->>'registry_revision_scope_complete' IS DISTINCT FROM 'true'
 OR d.summary->>'whole_holdings_assessed' IS DISTINCT FROM 'true'
 OR d.summary->>'archive_complete' IS DISTINCT FROM 'true'
 OR d.summary->>'writer_fence_complete' IS DISTINCT FROM 'true'
 OR p.unresolved_count<>0
 OR private.fiscal_stage_ready(p.organization_id) IS NOT TRUE
 OR private.fiscal_prospective_ready(p.organization_id) IS NOT TRUE
 OR private.fiscal_late_receipt_ready(p.organization_id) IS NOT TRUE
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_COMPREHENSIVE_EVIDENCE_REQUIRED','ready',false,'receipt_created',false,'opening_applied',false,'known_obligations_preserved',true); END IF;
 RETURN jsonb_build_object('success',true,'ready',true,'plan_reference',p.id,'scope_reference',h.id,'revisions',revisions);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_late_owner_plan_final_gate(uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.fiscal_confirm_late_owner_reporting_plan(p_branch uuid,p_plan uuid,p_digest text,p_request uuid)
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
  receipt_class,period_start,receipt_scope,previous_receipt_id,late_archive_id,late_coordinate_review_id,late_coordinate_proposal_id,late_archive_digest,late_manifest_digest,owner_reporting_opening_plan_id)
 VALUES(p.organization_id,NULL,p_request,auth.uid(),p.through_date,p.revisions,boundaries,proposal.choices,'{}'::jsonb,
  'late_observed_incomplete',p.period_start,h.branch_scope,prior.id,a.id,late.id,proposal.id,a.source_digest,late.manifest_digest,p.id) RETURNING id INTO receipt_id;
 UPDATE private.fiscal_period_registry r SET evidence_revision=evidence_revision+1 WHERE r.organization_id=p.organization_id AND r.branch_id=ANY(h.branch_scope)
 AND r.evidence_revision=(p.revisions->>r.branch_id::text)::bigint;
 GET DIAGNOSTICS changed=ROW_COUNT;
 IF changed<>cardinality(h.branch_scope) THEN RAISE EXCEPTION 'FISCAL_FINAL_REVISION_CHANGED'; END IF;
 RETURN jsonb_build_object('success',true,'receipt_id',receipt_id,'replay',false,'historically_certified',false,'operational_balance_changed',false);
EXCEPTION WHEN OTHERS THEN RAISE LOG 'late owner reporting confirmation SQLSTATE %',SQLSTATE;RETURN jsonb_build_object('success',false,'error','FISCAL_FINAL_OWNER_CONFIRM_FAILED');
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_confirm_late_owner_reporting_plan(uuid,uuid,text,uuid) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.fiscal_owner_plan_receipt_binding_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE p private.fiscal_owner_reporting_opening_plan%ROWTYPE;h private.fiscal_owner_holdings_evidence_scope%ROWTYPE;gate jsonb;
BEGIN
 IF NEW.owner_reporting_opening_plan_id IS NULL THEN RETURN NEW; END IF;
 SELECT * INTO p FROM private.fiscal_owner_reporting_opening_plan WHERE id=NEW.owner_reporting_opening_plan_id;
 IF NOT FOUND OR NEW.owner_id IS DISTINCT FROM auth.uid() OR p.owner_id IS DISTINCT FROM NEW.owner_id
 OR NEW.organization_id IS DISTINCT FROM p.organization_id OR NEW.period_start IS DISTINCT FROM p.period_start OR NEW.through_date IS DISTINCT FROM p.through_date
 OR NEW.final_revisions IS DISTINCT FROM p.revisions OR NEW.receipt_class<>'late_observed_incomplete' OR NEW.late_coordinate_proposal_id IS DISTINCT FROM p.proposal_id
 THEN RAISE EXCEPTION 'FISCAL_OWNER_PLAN_RECEIPT_BINDING_MISMATCH'; END IF;
 SELECT * INTO h FROM private.fiscal_owner_holdings_evidence_scope WHERE id=p.scope_id AND owner_id=auth.uid();
 IF NOT FOUND OR h.branch_scope IS DISTINCT FROM NEW.receipt_scope THEN RAISE EXCEPTION 'FISCAL_OWNER_PLAN_RECEIPT_SCOPE_MISMATCH'; END IF;
 gate:=private.fiscal_late_owner_plan_final_gate(h.entry_branch_id,p.id,p.line_manifest_digest);
 IF gate->>'success' IS DISTINCT FROM 'true' OR gate->>'ready' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'FISCAL_FINAL_COMPREHENSIVE_EVIDENCE_REQUIRED'; END IF;
 RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_owner_plan_receipt_binding_guard() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_owner_plan_receipt_binding_guard BEFORE INSERT ON private.fiscal_prospective_receipt FOR EACH ROW EXECUTE FUNCTION private.fiscal_owner_plan_receipt_binding_guard();

-- Private selector for the new account-specific reporting opening. Only an
-- actual linked receipt is eligible, never the staged plan alone.
CREATE FUNCTION private.fiscal_receipt_account_reporting_opening(p_branch uuid,p_receipt uuid,p_account uuid,p_opening date)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT jsonb_build_object('account_id',l.treasury_account_id,'reporting_opening',l.reporting_amount,'currency',l.currency,'source_mode',l.source_mode,
  'historical_amount_verified',false,'operational_balance_changed',false)
 FROM private.fiscal_prospective_receipt r JOIN private.fiscal_owner_reporting_opening_plan p ON p.id=r.owner_reporting_opening_plan_id
 JOIN private.fiscal_owner_reporting_opening_plan_line l ON l.plan_id=p.id
 WHERE r.id=p_receipt AND r.through_date+1=p_opening AND l.opening_date=p_opening AND l.branch_id=p_branch AND l.treasury_account_id=p_account
 AND private.fiscal_receipt_history_scope_valid(p_branch,r.id) AND private.fiscal_stage_owner(r.organization_id) AND public.can_review_fiscal_period(p_branch)
$$;
REVOKE ALL ON FUNCTION private.fiscal_receipt_account_reporting_opening(uuid,uuid,uuid,date) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
