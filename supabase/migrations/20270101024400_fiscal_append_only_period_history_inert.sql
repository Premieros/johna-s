-- Append-only period-history foundation; late observations are never
-- represented as pre-cutoff captures. Existing legacy first receipt remains
-- compatible. Additional explicit periods and late receipts remain hard false.
BEGIN;
ALTER TABLE private.fiscal_prospective_receipt
 ADD COLUMN receipt_class text NOT NULL DEFAULT 'pre_cutoff_prospective',
 ADD COLUMN period_start date,
 ADD COLUMN receipt_scope uuid[],
 ADD COLUMN previous_receipt_id uuid REFERENCES private.fiscal_prospective_receipt(id),
 ADD COLUMN late_archive_id uuid REFERENCES private.fiscal_late_observed_archive(id),
 ADD COLUMN late_coordinate_review_id uuid REFERENCES private.fiscal_late_coordinate_review(id),
 ADD COLUMN late_coordinate_proposal_id uuid REFERENCES private.fiscal_late_coordinate_proposal(id),
 ADD COLUMN late_archive_digest text,
 ADD COLUMN late_manifest_digest text;
ALTER TABLE private.fiscal_prospective_receipt ALTER COLUMN capture_id DROP NOT NULL;
ALTER TABLE private.fiscal_prospective_receipt DROP CONSTRAINT fiscal_prospective_receipt_organization_id_key;
ALTER TABLE private.fiscal_prospective_receipt
 ADD CONSTRAINT fiscal_receipt_unique_period UNIQUE(organization_id,through_date),
 ADD CONSTRAINT fiscal_receipt_single_successor UNIQUE(previous_receipt_id),
 ADD CONSTRAINT fiscal_receipt_class_shape CHECK(
  (receipt_class='pre_cutoff_prospective' AND capture_id IS NOT NULL AND late_archive_id IS NULL AND late_coordinate_review_id IS NULL
   AND late_coordinate_proposal_id IS NULL AND late_archive_digest IS NULL AND late_manifest_digest IS NULL)
  OR (receipt_class='late_observed_incomplete' AND capture_id IS NULL AND late_archive_id IS NOT NULL AND late_coordinate_review_id IS NOT NULL
   AND late_coordinate_proposal_id IS NOT NULL AND late_archive_digest IS NOT NULL AND late_manifest_digest IS NOT NULL AND late_archive_digest~'^[0-9a-f]{32}$' AND late_manifest_digest~'^[0-9a-f]{32}$'
   AND period_start IS NOT NULL AND receipt_scope IS NOT NULL)),
 ADD CONSTRAINT fiscal_receipt_period_shape CHECK((period_start IS NULL AND receipt_scope IS NULL AND previous_receipt_id IS NULL AND receipt_class='pre_cutoff_prospective')
 OR (period_start IS NOT NULL AND period_start<=through_date AND receipt_scope IS NOT NULL AND cardinality(receipt_scope)>0
     AND array_position(receipt_scope,NULL::uuid) IS NULL AND (previous_receipt_id IS NULL OR previous_receipt_id<>id)));
CREATE FUNCTION private.fiscal_multi_period_model_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$SELECT false$$;
CREATE FUNCTION private.fiscal_late_receipt_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$SELECT false$$;
CREATE FUNCTION private.fiscal_period_current_receipt(p_org uuid) RETURNS private.fiscal_prospective_receipt LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT r.* FROM private.fiscal_prospective_receipt r WHERE r.organization_id=p_org ORDER BY r.through_date DESC,r.id LIMIT 1
$$;
CREATE FUNCTION private.fiscal_receipt_for_branch_date(p_branch uuid,p_day date) RETURNS private.fiscal_prospective_receipt LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE o uuid;latest private.fiscal_prospective_receipt%ROWTYPE;r private.fiscal_prospective_receipt%ROWTYPE;
BEGIN
 IF p_day IS NULL OR p_branch IS NULL THEN RETURN NULL; END IF;
 SELECT organization_id INTO o FROM public.branches WHERE id=p_branch;
 SELECT * INTO latest FROM private.fiscal_period_current_receipt(o);
 IF latest.id IS NULL THEN RETURN NULL; END IF;
 IF p_day>latest.through_date THEN RETURN latest; END IF;
 -- Existing single first receipt remains readable by its original rules.
 IF latest.period_start IS NULL THEN RETURN latest; END IF;
 SELECT * INTO r FROM private.fiscal_prospective_receipt WHERE organization_id=o AND period_start<=p_day AND through_date>=p_day
  AND p_branch=ANY(receipt_scope);
 IF NOT FOUND THEN RETURN NULL; END IF;
 RETURN r;
END; $$;

-- The private structural insert guard is not an owner confirmation RPC.
-- Existing single legacy test receipts are kept unchanged. Explicit new
-- classes/period histories require ordered org lock and exact predecessor.
CREATE FUNCTION private.fiscal_period_receipt_append_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE prior private.fiscal_prospective_receipt%ROWTYPE;cap private.fiscal_prospective_capture%ROWTYPE;a private.fiscal_late_observed_archive%ROWTYPE;
 review private.fiscal_late_coordinate_review%ROWTYPE;proposal private.fiscal_late_coordinate_proposal%ROWTYPE;
 scope uuid[];b uuid;c private.fiscal_late_observed_close%ROWTYPE;expected jsonb;digest text;n bigint;
BEGIN
 PERFORM 1 FROM public.organizations WHERE id=NEW.organization_id AND is_active FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_PERIOD_ORGANIZATION_UNKNOWN'; END IF;
 SELECT * INTO prior FROM private.fiscal_period_current_receipt(NEW.organization_id);
 IF NEW.period_start IS NULL THEN
  IF prior.id IS NOT NULL OR NEW.receipt_class<>'pre_cutoff_prospective' OR NEW.previous_receipt_id IS NOT NULL THEN RAISE EXCEPTION 'FISCAL_PERIOD_EXPLICIT_HISTORY_REQUIRED'; END IF;
  RETURN NEW;
 END IF;
 IF prior.id IS NULL THEN
  IF NEW.previous_receipt_id IS NOT NULL THEN RAISE EXCEPTION 'FISCAL_PERIOD_PREDECESSOR_UNKNOWN'; END IF;
 ELSE
  IF private.fiscal_multi_period_model_ready(NEW.organization_id) IS NOT TRUE THEN RAISE EXCEPTION 'FISCAL_MULTI_PERIOD_MODEL_NOT_READY'; END IF;
  IF prior.period_start IS NULL OR NEW.previous_receipt_id IS DISTINCT FROM prior.id OR NEW.period_start IS DISTINCT FROM prior.through_date+1
  OR NEW.through_date<=prior.through_date THEN RAISE EXCEPTION 'FISCAL_PERIOD_PREDECESSOR_OR_GAP'; END IF;
 END IF;
 SELECT array_agg(id ORDER BY id) INTO scope FROM public.branches WHERE organization_id=NEW.organization_id;
 IF scope IS NULL OR NEW.receipt_scope IS DISTINCT FROM scope OR cardinality(scope)>64
 OR EXISTS(SELECT 1 FROM public.branches WHERE organization_id=NEW.organization_id AND NOT is_active)
 OR (SELECT array_agg(k::uuid ORDER BY k::uuid) FROM jsonb_object_keys(NEW.final_boundaries)k) IS DISTINCT FROM scope
 OR (SELECT array_agg(k::uuid ORDER BY k::uuid) FROM jsonb_object_keys(NEW.final_revisions)k) IS DISTINCT FROM scope
 OR EXISTS(SELECT 1 FROM jsonb_each(NEW.final_revisions)x WHERE jsonb_typeof(x.value)<>'number' OR x.value::text!~'^[0-9]+$')
 THEN RAISE EXCEPTION 'FISCAL_PERIOD_RECEIPT_SCOPE_INVALID'; END IF;
 IF NEW.receipt_class='pre_cutoff_prospective' THEN
  SELECT * INTO cap FROM private.fiscal_prospective_capture WHERE id=NEW.capture_id AND organization_id=NEW.organization_id AND owner_id=NEW.owner_id AND through_date=NEW.through_date;
  IF NOT FOUND OR cap.captured_at>NEW.confirmed_at
  OR (SELECT array_agg(k::uuid ORDER BY k::uuid) FROM jsonb_object_keys(cap.boundaries)k) IS DISTINCT FROM scope
  THEN RAISE EXCEPTION 'FISCAL_PERIOD_CAPTURE_UNKNOWN'; END IF;
 ELSE
  IF private.fiscal_late_receipt_ready(NEW.organization_id) IS NOT TRUE THEN RAISE EXCEPTION 'FISCAL_LATE_RECEIPT_NOT_READY'; END IF;
  IF NEW.reporting_openings<>'{}'::jsonb THEN RAISE EXCEPTION 'FISCAL_LATE_OPENING_EVIDENCE_NOT_READY'; END IF;
  SELECT * INTO a FROM private.fiscal_late_observed_archive WHERE id=NEW.late_archive_id AND organization_id=NEW.organization_id AND owner_id=NEW.owner_id
   AND branch_scope=scope AND period_start=NEW.period_start AND through_date=NEW.through_date AND source_digest=NEW.late_archive_digest;
  IF NOT FOUND OR a.observed_at>NEW.confirmed_at THEN RAISE EXCEPTION 'FISCAL_LATE_RECEIPT_ARCHIVE_UNKNOWN'; END IF;
  SELECT * INTO review FROM private.fiscal_late_coordinate_review WHERE id=NEW.late_coordinate_review_id AND archive_id=a.id AND owner_id=NEW.owner_id
   AND archive_digest=a.source_digest AND manifest_digest=NEW.late_manifest_digest;
  IF NOT FOUND OR review.observed_at>NEW.confirmed_at OR review.manifest_digest IS DISTINCT FROM md5(jsonb_build_object(
   'archive',a.id,'archive_digest',a.source_digest,'scope',scope,'revisions',review.registry_revisions,'current_manifest',review.manifest,'summary',review.summary)::text)
  THEN RAISE EXCEPTION 'FISCAL_LATE_RECEIPT_REVIEW_UNKNOWN'; END IF;
  SELECT * INTO proposal FROM private.fiscal_late_coordinate_proposal WHERE id=NEW.late_coordinate_proposal_id AND review_id=review.id
   AND owner_id=NEW.owner_id AND manifest_digest=review.manifest_digest;
  IF NOT FOUND OR proposal.submitted_at>NEW.confirmed_at OR proposal.choices IS DISTINCT FROM NEW.choices
  OR proposal.proposal_digest IS DISTINCT FROM md5(jsonb_build_object('review',review.id,'archive',a.id,'manifest',review.manifest_digest,'base_proposal_digest',review.base_proposal_digest,
   'owner',NEW.owner_id,'choices',proposal.choices)::text)
  THEN RAISE EXCEPTION 'FISCAL_LATE_RECEIPT_PROPOSAL_UNKNOWN'; END IF;
  SELECT count(*),md5(jsonb_agg(jsonb_build_array(x.branch_id,x.business_date,x.source_id,x.source_digest,x.source_status) ORDER BY x.branch_id,x.business_date)::text)
   INTO n,digest FROM private.fiscal_late_observed_close x WHERE x.archive_id=a.id;
  IF n<>cardinality(scope)*(a.through_date-a.period_start+1) OR digest IS DISTINCT FROM a.source_digest
  OR EXISTS(SELECT 1 FROM private.fiscal_late_observed_close x WHERE x.archive_id=a.id AND x.source_status<>'missing' AND md5(x.original_row::text) IS DISTINCT FROM x.source_digest)
  THEN RAISE EXCEPTION 'FISCAL_LATE_RECEIPT_ARCHIVE_UNKNOWN'; END IF;
  FOREACH b IN ARRAY scope LOOP
   SELECT * INTO c FROM private.fiscal_late_observed_close WHERE archive_id=a.id AND branch_id=b AND business_date=a.through_date;
   IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_LATE_RECEIPT_TERMINAL_UNKNOWN'; END IF;
   expected:=jsonb_build_object('confirmed_new_start',a.through_date+1,'late_archive_id',a.id,'late_archive_digest',a.source_digest,
   'terminal_status',c.source_status,'terminal_source_id',c.source_id,'terminal_source_digest',c.source_digest);
   IF NEW.final_boundaries->b::text IS DISTINCT FROM expected THEN RAISE EXCEPTION 'FISCAL_LATE_RECEIPT_TERMINAL_UNKNOWN'; END IF;
  END LOOP;
 END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER fiscal_period_receipt_append_guard BEFORE INSERT ON private.fiscal_prospective_receipt FOR EACH ROW EXECUTE FUNCTION private.fiscal_period_receipt_append_guard();
REVOKE ALL ON FUNCTION private.fiscal_multi_period_model_ready(uuid),private.fiscal_late_receipt_ready(uuid),private.fiscal_period_current_receipt(uuid),private.fiscal_receipt_for_branch_date(uuid,date),private.fiscal_period_receipt_append_guard() FROM PUBLIC,anon,authenticated,service_role;
-- Receipt selection is explicit: current for ongoing operations, original
-- period receipt for historical dates. No replacement of prior evidence.
CREATE FUNCTION private.fiscal_receipt_history_scope_valid(p_branch uuid,p_receipt uuid)
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE;cap private.fiscal_prospective_capture%ROWTYPE;
 a private.fiscal_late_observed_archive%ROWTYPE;review private.fiscal_late_coordinate_review%ROWTYPE;proposal private.fiscal_late_coordinate_proposal%ROWTYPE;
 n bigint;digest text;
BEGIN
 SELECT * INTO r FROM private.fiscal_prospective_receipt WHERE id=p_receipt;
 IF NOT FOUND OR r.period_start IS NULL OR auth.uid() IS NULL OR NOT public.user_may_access_branch(p_branch)
 OR NOT p_branch=ANY(r.receipt_scope) OR NOT EXISTS(SELECT 1 FROM public.branches b WHERE b.id=p_branch AND b.organization_id=r.organization_id AND b.is_active)
 OR (SELECT array_agg(k::uuid ORDER BY k::uuid) FROM jsonb_object_keys(r.final_boundaries)k) IS DISTINCT FROM r.receipt_scope
 THEN RETURN false; END IF;
 IF r.receipt_class='pre_cutoff_prospective' THEN
  SELECT * INTO cap FROM private.fiscal_prospective_capture WHERE id=r.capture_id AND organization_id=r.organization_id AND owner_id=r.owner_id AND through_date=r.through_date;
  RETURN COALESCE(FOUND AND cap.captured_at<=r.confirmed_at AND (SELECT array_agg(k::uuid ORDER BY k::uuid) FROM jsonb_object_keys(cap.boundaries)k)=r.receipt_scope,false);
 END IF;
 IF r.receipt_class<>'late_observed_incomplete' THEN RETURN false; END IF;
 SELECT * INTO a FROM private.fiscal_late_observed_archive WHERE id=r.late_archive_id AND organization_id=r.organization_id AND owner_id=r.owner_id
 AND branch_scope=r.receipt_scope AND period_start=r.period_start AND through_date=r.through_date AND source_digest=r.late_archive_digest;
 IF NOT FOUND OR a.observed_at>r.confirmed_at THEN RETURN false; END IF;
 SELECT * INTO review FROM private.fiscal_late_coordinate_review WHERE id=r.late_coordinate_review_id AND archive_id=a.id AND owner_id=r.owner_id
 AND archive_digest=a.source_digest AND manifest_digest=r.late_manifest_digest;
 IF NOT FOUND OR review.observed_at>r.confirmed_at OR review.manifest_digest IS DISTINCT FROM md5(jsonb_build_object(
  'archive',a.id,'archive_digest',a.source_digest,'scope',r.receipt_scope,'revisions',review.registry_revisions,'current_manifest',review.manifest,'summary',review.summary)::text)
 THEN RETURN false; END IF;
 SELECT * INTO proposal FROM private.fiscal_late_coordinate_proposal WHERE id=r.late_coordinate_proposal_id AND review_id=review.id AND owner_id=r.owner_id AND manifest_digest=review.manifest_digest;
 IF NOT FOUND OR proposal.submitted_at>r.confirmed_at OR proposal.choices IS DISTINCT FROM r.choices
 OR proposal.proposal_digest IS DISTINCT FROM md5(jsonb_build_object('review',review.id,'archive',a.id,'manifest',review.manifest_digest,'base_proposal_digest',review.base_proposal_digest,'owner',r.owner_id,'choices',proposal.choices)::text)
 THEN RETURN false; END IF;
 SELECT count(*),md5(jsonb_agg(jsonb_build_array(x.branch_id,x.business_date,x.source_id,x.source_digest,x.source_status) ORDER BY x.branch_id,x.business_date)::text)
 INTO n,digest FROM private.fiscal_late_observed_close x WHERE x.archive_id=a.id;
 RETURN COALESCE(n=cardinality(r.receipt_scope)*(r.through_date-r.period_start+1) AND digest IS NOT DISTINCT FROM a.source_digest
 AND NOT EXISTS(SELECT 1 FROM private.fiscal_late_observed_close x WHERE x.archive_id=a.id AND x.source_status<>'missing' AND md5(x.original_row::text) IS DISTINCT FROM x.source_digest),false);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_receipt_history_scope_valid(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

DO $scope$
DECLARE d text;marker constant text:='private.fiscal_report_receipt_scope_valid(';s constant text:='private.fiscal_legacy_receipt_scope_valid(';
BEGIN
 d:=pg_get_functiondef('private.fiscal_report_receipt_scope_valid(uuid,uuid)'::regprocedure);
 IF cardinality(string_to_array(d,marker))<>2 OR position('private.fiscal_prospective_capture' IN d)=0
 OR position('public.user_may_access_branch' IN d)=0 THEN RAISE EXCEPTION 'FISCAL_LEGACY_RECEIPT_SCOPE_SOURCE_DRIFT'; END IF;
 EXECUTE replace(d,marker,s);
END $scope$;
REVOKE ALL ON FUNCTION private.fiscal_legacy_receipt_scope_valid(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
CREATE OR REPLACE FUNCTION private.fiscal_report_receipt_scope_valid(p_branch uuid,p_receipt uuid)
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE;latest private.fiscal_prospective_receipt%ROWTYPE;
BEGIN
 SELECT * INTO r FROM private.fiscal_prospective_receipt WHERE id=p_receipt;
 IF NOT FOUND THEN RETURN false; END IF;
 IF r.period_start IS NULL THEN RETURN private.fiscal_legacy_receipt_scope_valid(p_branch,p_receipt); END IF;
 IF private.fiscal_receipt_history_scope_valid(p_branch,p_receipt) IS NOT TRUE THEN RETURN false; END IF;
 SELECT * INTO latest FROM private.fiscal_period_current_receipt(r.organization_id);
 IF latest.id=r.id AND (r.receipt_scope IS DISTINCT FROM(SELECT array_agg(b.id ORDER BY b.id) FROM public.branches b WHERE b.organization_id=r.organization_id)
 OR EXISTS(SELECT 1 FROM public.branches b WHERE b.organization_id=r.organization_id AND NOT b.is_active)) THEN RETURN false; END IF;
 RETURN true;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_report_receipt_scope_valid(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
CREATE OR REPLACE FUNCTION private.fiscal_report_receipt_for_branch(p_branch uuid)
RETURNS private.fiscal_prospective_receipt LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT r.* FROM public.branches b JOIN LATERAL private.fiscal_period_current_receipt(b.organization_id) r ON r.id IS NOT NULL WHERE b.id=p_branch
$$;
REVOKE ALL ON FUNCTION private.fiscal_report_receipt_for_branch(uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Current-only staged projections, canonical admission intents and scheduler
-- never select an arbitrary prior receipt after a second immutable period.
DO $current$
DECLARE x record;d text;replacement text;new_def text;old_body text;new_body text;pin_def text;old_def_hash text;old_body_hash text;
BEGIN
 IF NOT private.fiscal_standalone_return_route_source_current() THEN RAISE EXCEPTION 'FISCAL_PERIOD_RETURN_PRIOR_SOURCE_DRIFT'; END IF;
 FOR x IN SELECT * FROM (VALUES
 ('private.fiscal_prospective_treasury_projection(uuid,uuid,date)','r','p_org',true),
 ('private.fiscal_purchase_correction_validate(uuid,uuid,text,timestamp with time zone,date,jsonb)','v_receipt','v_org',false),
 ('private.fiscal_prospective_ap_invoice_projection(uuid,uuid,uuid)','r','p_org',true),
 ('private.fiscal_prospective_employee_ar_invoice_projection(uuid,uuid,uuid)','r','p_org',true),
 ('private.fiscal_prospective_product_count_projection(uuid,uuid,uuid,uuid)','r','p_org',true),
 ('private.fiscal_prospective_product_transfer_projection(uuid,uuid,uuid,uuid,uuid)','r','p_org',true),
 ('private.fiscal_assert_transfer_request_intent_current(uuid,uuid,uuid,date)','r','p_org',false),
 ('private.fiscal_recorded_raw_count_movements(uuid,uuid,uuid,uuid,date)','r','p_org',false),
 ('private.fiscal_count_document_guard(text,uuid,uuid,uuid)','r','o',false),
 ('private.fiscal_count_document_chain_current(uuid,uuid,uuid,date)','r','p_org',false)
 ) q(sig,varname,org_expr,branch_guard) LOOP
  d:=pg_get_functiondef(x.sig::regprocedure);
  replacement:='SELECT * INTO '||x.varname||' FROM private.fiscal_prospective_receipt WHERE organization_id='||x.org_expr||CASE WHEN x.branch_guard THEN ' AND final_boundaries ? p_branch::text;' ELSE ';' END;
  IF cardinality(string_to_array(d,replacement))<>2 THEN RAISE EXCEPTION 'FISCAL_CURRENT_RECEIPT_SELECTION_SOURCE_DRIFT: %',x.sig; END IF;
  new_def:=replace(d,replacement,'SELECT * INTO '||x.varname||' FROM private.fiscal_period_current_receipt('||x.org_expr||') WHERE id IS NOT NULL'||CASE WHEN x.branch_guard THEN ' AND final_boundaries ? p_branch::text;' ELSE ';' END);
  IF x.sig='private.fiscal_purchase_correction_validate(uuid,uuid,text,timestamp with time zone,date,jsonb)' THEN
   SELECT prosrc INTO old_body FROM pg_proc WHERE oid=x.sig::regprocedure;
   IF cardinality(string_to_array(old_body,replacement))<>2 THEN RAISE EXCEPTION 'FISCAL_PERIOD_RETURN_BODY_SOURCE_DRIFT'; END IF;
   new_body:=replace(old_body,replacement,'SELECT * INTO '||x.varname||' FROM private.fiscal_period_current_receipt('||x.org_expr||') WHERE id IS NOT NULL;');
   old_def_hash:=md5(d);old_body_hash:=md5(old_body);
   pin_def:=pg_get_functiondef('private.fiscal_standalone_return_route_source_current()'::regprocedure);
   IF cardinality(string_to_array(pin_def,old_def_hash))<>3 OR cardinality(string_to_array(pin_def,old_body_hash))<>3 THEN RAISE EXCEPTION 'FISCAL_PERIOD_RETURN_PIN_SOURCE_DRIFT'; END IF;
   -- The prior complete source/ACL pin succeeded above. Derive both replacement
   -- expected hashes from the exact checked transform before executing DDL.
   EXECUTE new_def;
   IF md5(pg_get_functiondef(x.sig::regprocedure)) IS DISTINCT FROM md5(new_def)
     OR (SELECT md5(prosrc) FROM pg_proc WHERE oid=x.sig::regprocedure) IS DISTINCT FROM md5(new_body)
   THEN RAISE EXCEPTION 'FISCAL_PERIOD_RETURN_TRANSFORM_DRIFT'; END IF;
   EXECUTE replace(replace(pin_def,old_def_hash,md5(new_def)),old_body_hash,md5(new_body));
   IF NOT private.fiscal_standalone_return_route_source_current() THEN RAISE EXCEPTION 'FISCAL_PERIOD_RETURN_POST_SOURCE_DRIFT'; END IF;
  ELSE EXECUTE new_def;
  END IF;
 END LOOP;
 d:=pg_get_functiondef('private.fiscal_confirm_prospective_boundary(uuid,uuid,uuid,jsonb,jsonb)'::regprocedure);
 replacement:='SELECT * INTO prior FROM private.fiscal_prospective_receipt WHERE organization_id=p_org;';
 IF cardinality(string_to_array(d,replacement))<>2 THEN RAISE EXCEPTION 'FISCAL_PERIOD_FIRST_ONLY_SOURCE_DRIFT'; END IF;
 EXECUTE replace(d,replacement,'SELECT * INTO prior FROM private.fiscal_prospective_receipt WHERE organization_id=p_org ORDER BY (request_id=p_request) DESC,through_date DESC LIMIT 1;');
 d:=pg_get_functiondef('private.fiscal_assert_open_date(uuid,uuid,date)'::regprocedure);
 replacement:='IF EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt r WHERE r.organization_id=p_org'||chr(10)||'    AND NOT (r.final_boundaries ? p_branch::text))';
 IF cardinality(string_to_array(d,replacement))<>2 THEN RAISE EXCEPTION 'FISCAL_PERIOD_SCOPE_DATE_GUARD_DRIFT'; END IF;
 EXECUTE replace(d,replacement,'IF EXISTS(SELECT 1 FROM private.fiscal_period_current_receipt(p_org) r WHERE r.id IS NOT NULL AND NOT (r.final_boundaries ? p_branch::text))');
 d:=pg_get_functiondef('private.run_due_fiscal_branch_closes()'::regprocedure);
 replacement:='JOIN private.fiscal_prospective_receipt r ON r.organization_id=b.organization_id';
 IF cardinality(string_to_array(d,replacement))<>2 THEN RAISE EXCEPTION 'FISCAL_CURRENT_SCHEDULER_RECEIPT_DRIFT'; END IF;
 d:=replace(d,replacement,'JOIN LATERAL private.fiscal_period_current_receipt(b.organization_id) r ON r.id IS NOT NULL');
 replacement:='IF v_receipt.id IS NULL OR v_actual IS DISTINCT FROM v_expected';
 IF cardinality(string_to_array(d,replacement))<>2 THEN RAISE EXCEPTION 'FISCAL_CURRENT_SCHEDULER_RECHECK_DRIFT'; END IF;
 EXECUTE replace(d,replacement,'IF v_receipt.id IS NULL OR v_receipt.id IS DISTINCT FROM (SELECT z.id FROM private.fiscal_period_current_receipt(c.organization_id) z) OR v_actual IS DISTINCT FROM v_expected');
END $current$;
-- Historical report paths bind to the selected immutable receipt, not the
-- most recent period's source. Late rows retain missing/contradictory status.
CREATE FUNCTION private.fiscal_late_old_daily_report_guard(p_branch uuid,p_day date,p_close_id uuid,p_receipt uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE;c private.fiscal_late_observed_close%ROWTYPE;snap jsonb;
BEGIN
 SELECT * INTO r FROM private.fiscal_prospective_receipt WHERE id=p_receipt AND receipt_class='late_observed_incomplete';
 IF NOT FOUND OR NOT private.fiscal_receipt_history_scope_valid(p_branch,p_receipt) OR p_day<r.period_start OR p_day>r.through_date
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_OLD_SCOPE_UNVERIFIED'); END IF;
 SELECT * INTO c FROM private.fiscal_late_observed_close WHERE archive_id=r.late_archive_id AND branch_id=p_branch AND business_date=p_day;
 IF NOT FOUND OR c.source_status='missing' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_OLD_DAY_MISSING'); END IF;
 IF c.source_status<>'recorded_consistent' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_OLD_DAY_UNVERIFIED','source_status',c.source_status); END IF;
 IF (p_close_id IS NOT NULL AND p_close_id IS DISTINCT FROM c.source_id) OR c.source_id IS NULL
 OR md5(c.original_row::text) IS DISTINCT FROM c.source_digest OR c.original_row->>'id' IS DISTINCT FROM c.source_id::text
 OR c.original_row->>'branch_id' IS DISTINCT FROM p_branch::text OR c.original_row->>'business_date' IS DISTINCT FROM p_day::text
 OR c.original_row->>'status' IS DISTINCT FROM 'closed'
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_OLD_ORIGINAL_SOURCE_CHANGED'); END IF;
 snap:=c.original_row->'report_snapshot';
 IF jsonb_typeof(snap) IS DISTINCT FROM 'object' OR snap->>'success' IS DISTINCT FROM 'true'
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_OLD_DAY_UNVERIFIED'); END IF;
 RETURN snap||jsonb_build_object('success',true,'branch_id',p_branch,'business_date',p_day,'daily_close_status','closed','snapshot',true,'active_business_day',false,
 'fiscal_period_side','old','fiscal_source','immutable_late_archive_original','historically_certified',false,'late_observed',true);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_late_old_daily_report_guard(uuid,date,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
DO $old$
DECLARE d text;anchor constant text:='IF receipt.id IS NULL THEN RETURN NULL; END IF;';
 scope_marker constant text:=E'IF NOT private.fiscal_report_receipt_scope_valid(p_branch,receipt.id) OR p_day IS NULL\n THEN RETURN jsonb_build_object(''success'',false,''error'',''FISCAL_REPORT_SCOPE_UNVERIFIED''); END IF;';
BEGIN
 d:=pg_get_functiondef('private.fiscal_old_daily_report_guard(uuid,date,uuid)'::regprocedure);
 IF cardinality(string_to_array(d,anchor))<>2 OR cardinality(string_to_array(d,scope_marker))<>2 THEN RAISE EXCEPTION 'FISCAL_PERIOD_OLD_REPORT_SOURCE_DRIFT'; END IF;
 d:=replace(d,anchor,anchor||chr(10)||$m$ IF p_day IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REPORT_SCOPE_UNVERIFIED'); END IF;
 IF p_day<=receipt.through_date THEN
  SELECT * INTO receipt FROM private.fiscal_receipt_for_branch_date(p_branch,p_day);
  IF receipt.id IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OLD_PERIOD_UNCOVERED'); END IF;
  IF receipt.receipt_class='late_observed_incomplete' THEN RETURN private.fiscal_late_old_daily_report_guard(p_branch,p_day,p_close_id,receipt.id); END IF;
 ELSIF receipt.receipt_class='late_observed_incomplete' THEN
  IF NOT private.fiscal_report_receipt_scope_valid(p_branch,receipt.id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REPORT_SCOPE_UNVERIFIED'); END IF;
  RETURN NULL;
 END IF;$m$);
 d:=replace(d,scope_marker,$m$IF (CASE WHEN receipt.period_start IS NOT NULL AND p_day<=receipt.through_date THEN NOT private.fiscal_receipt_history_scope_valid(p_branch,receipt.id)
 ELSE NOT private.fiscal_report_receipt_scope_valid(p_branch,receipt.id) END)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REPORT_SCOPE_UNVERIFIED'); END IF;$m$);
 EXECUTE d;
END $old$;

CREATE FUNCTION private.fiscal_late_treasury_rows(p_branch uuid,p_receipt uuid,p_from date,p_to date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE;c private.fiscal_late_observed_close%ROWTYPE;d date;snap jsonb;rows jsonb:='[]'::jsonb;card jsonb;
BEGIN
 SELECT * INTO r FROM private.fiscal_prospective_receipt WHERE id=p_receipt AND receipt_class='late_observed_incomplete';
 IF NOT FOUND OR NOT private.fiscal_receipt_history_scope_valid(p_branch,p_receipt) OR p_from IS NULL OR p_to IS NULL OR p_from>p_to
 OR p_from<r.period_start OR p_to>r.through_date OR p_to-p_from>30
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_OLD_SCOPE_UNVERIFIED'); END IF;
 FOR d IN SELECT x::date FROM generate_series(p_from::timestamp,p_to::timestamp,interval '1 day')x LOOP
  SELECT * INTO c FROM private.fiscal_late_observed_close WHERE archive_id=r.late_archive_id AND branch_id=p_branch AND business_date=d;
  IF NOT FOUND THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_OLD_SOURCE_MISSING'); END IF;
  snap:=private.fiscal_late_old_daily_report_guard(p_branch,d,NULL,p_receipt);
  IF snap->>'success' IS DISTINCT FROM 'true' THEN
   rows:=rows||jsonb_build_array(jsonb_build_object('kind',CASE WHEN c.source_status='missing' THEN 'missing_close' ELSE 'unverified_close' END,
    'daily_close_id',NULL,'business_date',d,'cash',NULL,'card',NULL,'bank',NULL,'source_status',c.source_status,'fiscal_source','immutable_late_archive_original'));
  ELSE
   SELECT CASE WHEN count(*)=1 AND count(*) FILTER(WHERE jsonb_typeof(m->'sales_total')='number')=1 THEN jsonb_agg(m->'sales_total')->0 END INTO card
   FROM jsonb_array_elements(CASE WHEN jsonb_typeof(snap->'payment_methods')='array' THEN snap->'payment_methods' ELSE '[]'::jsonb END)m WHERE m->>'method'='card';
   rows:=rows||jsonb_build_array(jsonb_build_object('kind','close','daily_close_id',c.source_id,'business_date',d,
   'cash',CASE WHEN jsonb_typeof(snap->'cash_after_outflows')='number' THEN snap->'cash_after_outflows' END,
   'card',card,'bank',NULL,'source_status','recorded_consistent','fiscal_source','immutable_late_archive_original'));
  END IF;
 END LOOP;
 RETURN jsonb_build_object('success',true,'rows',rows,'period_side','old','reporting_ending',NULL);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_late_treasury_rows(uuid,uuid,date,date) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION public.get_fiscal_period_treasury_report(p_branch_id uuid,p_from date,p_to date)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE latest private.fiscal_prospective_receipt%ROWTYPE;r private.fiscal_prospective_receipt%ROWTYPE;raw jsonb;rows jsonb;
BEGIN
 IF NOT public.can_review_fiscal_period(p_branch_id) OR NOT public.can_permission('accounting.treasury.transfer')
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TREASURY_ACCESS_REQUIRED'); END IF;
 SELECT * INTO latest FROM private.fiscal_report_receipt_for_branch(p_branch_id);
 IF latest.id IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PROSPECTIVE_RECEIPT_REQUIRED'); END IF;
 IF p_from IS NULL OR p_to IS NULL OR p_from>p_to OR p_to-p_from>30 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PERIOD_RANGE_UNSUPPORTED'); END IF;
 SELECT * INTO r FROM private.fiscal_receipt_for_branch_date(p_branch_id,p_from);
 IF r.id IS NULL OR r.id IS DISTINCT FROM (SELECT z.id FROM private.fiscal_receipt_for_branch_date(p_branch_id,p_to)z)
 OR (p_from<=r.through_date AND p_to>r.through_date)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PERIOD_CROSS_CUTOFF'); END IF;
 IF (CASE WHEN r.period_start IS NOT NULL AND p_to<=r.through_date THEN NOT private.fiscal_receipt_history_scope_valid(p_branch_id,r.id)
 ELSE NOT private.fiscal_report_receipt_scope_valid(p_branch_id,r.id) END)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REPORT_SCOPE_UNVERIFIED'); END IF;
 IF r.receipt_class='late_observed_incomplete' THEN
  IF p_to>r.through_date THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_NEW_OPENING_UNVERIFIED','through_date',latest.through_date,'next_start',latest.through_date+1); END IF;
  raw:=private.fiscal_late_treasury_rows(p_branch_id,r.id,p_from,p_to);
  IF raw->>'success' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error',raw->>'error'); END IF;
  rows:=raw->'rows';
 ELSE
  raw:=private.fiscal_prospective_period_treasury_read(r.organization_id,p_branch_id,r.id,p_from,p_to);
  IF raw->>'success' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('success',false,'error',raw->>'error','through_date',latest.through_date,'next_start',latest.through_date+1); END IF;
  SELECT COALESCE(jsonb_agg(CASE WHEN raw->>'period_side'='old' THEN jsonb_build_object(
   'kind','close','daily_close_id',x->>'id','business_date',x->>'business_date',
   'cash',CASE WHEN jsonb_typeof(x->'recorded_report'->'cash_after_outflows')='number' THEN x->'recorded_report'->'cash_after_outflows' END,
   'card',CASE WHEN (SELECT count(*) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(x->'recorded_report'->'payment_methods')='array' THEN x->'recorded_report'->'payment_methods' ELSE '[]'::jsonb END) m WHERE m->>'method'='card')=1
     THEN (SELECT m->'sales_total' FROM jsonb_array_elements(x->'recorded_report'->'payment_methods') m WHERE m->>'method'='card' AND jsonb_typeof(m->'sales_total')='number') END,
   'bank',NULL)
  ELSE jsonb_build_object('kind',x->>'kind','daily_close_id',CASE WHEN x->>'kind'='close' THEN x->>'id' END,
   'business_date',x->>'business_date','cash',x->'cash_effect','card',x->'card_effect','bank',x->'bank_effect') END ORDER BY ord),'[]')
  INTO rows FROM jsonb_array_elements(raw->'rows') WITH ORDINALITY t(x,ord);
 END IF;
 RETURN jsonb_build_object('success',true,'branch_id',p_branch_id,'through_date',latest.through_date,'next_start',latest.through_date+1,
  'selected_period_end',r.through_date,'selected_period_start',r.period_start,'receipt_class',r.receipt_class,
  'period_side',raw->>'period_side','period_start',p_from,'period_end',p_to,'rows',rows,
  'reporting_ending',raw->'reporting_ending','physical_balance_verified',false,'historically_certified',false);
END; $$;
REVOKE ALL ON FUNCTION public.get_fiscal_period_treasury_report(uuid,date,date) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_fiscal_period_treasury_report(uuid,date,date) TO authenticated;

DO $ranges$
DECLARE d text;anchor constant text:='SELECT * INTO r FROM private.fiscal_report_receipt_for_branch(p_branch);';
 scope_marker constant text:='IF r.id IS DISTINCT FROM p_receipt OR NOT private.fiscal_report_receipt_scope_valid(p_branch,p_receipt) THEN';
 selector constant text:='IF NOT private.fiscal_report_receipt_scope_valid(p_branch_id,v_receipt.id) THEN RAISE EXCEPTION ''FISCAL_REPORT_SCOPE_UNVERIFIED''; END IF;';
BEGIN
 d:=pg_get_functiondef('private.fiscal_day_range_record(uuid,date,uuid)'::regprocedure);
 IF cardinality(string_to_array(d,anchor))<>2 OR cardinality(string_to_array(d,scope_marker))<>2 THEN RAISE EXCEPTION 'FISCAL_PERIOD_DAY_RANGE_SOURCE_DRIFT'; END IF;
 d:=replace(d,anchor,'SELECT * INTO r FROM private.fiscal_receipt_for_branch_date(p_branch,p_day);');
 d:=replace(d,scope_marker,'IF r.id IS DISTINCT FROM p_receipt OR (CASE WHEN r.period_start IS NOT NULL AND p_day<=r.through_date THEN NOT private.fiscal_receipt_history_scope_valid(p_branch,p_receipt) ELSE NOT private.fiscal_report_receipt_scope_valid(p_branch,p_receipt) END) THEN');
 EXECUTE d;
 d:=pg_get_functiondef('public.get_day_closing_range_report(uuid,date,date)'::regprocedure);
 IF cardinality(string_to_array(d,selector))<>2 THEN RAISE EXCEPTION 'FISCAL_PERIOD_DETAILED_RANGE_SOURCE_DRIFT'; END IF;
 EXECUTE replace(d,selector,$m$SELECT * INTO v_receipt FROM private.fiscal_receipt_for_branch_date(p_branch_id,v_from);
 IF v_receipt.id IS NULL OR v_receipt.id IS DISTINCT FROM (SELECT z.id FROM private.fiscal_receipt_for_branch_date(p_branch_id,v_to)z) THEN RAISE EXCEPTION 'FISCAL_PERIOD_CROSS_CUTOFF'; END IF;
 IF (CASE WHEN v_receipt.period_start IS NOT NULL AND v_to<=v_receipt.through_date THEN NOT private.fiscal_receipt_history_scope_valid(p_branch_id,v_receipt.id)
 ELSE NOT private.fiscal_report_receipt_scope_valid(p_branch_id,v_receipt.id) END) THEN RAISE EXCEPTION 'FISCAL_REPORT_SCOPE_UNVERIFIED'; END IF;
 IF v_receipt.receipt_class='late_observed_incomplete' AND v_to>v_receipt.through_date THEN RAISE EXCEPTION 'FISCAL_LATE_NEW_OPENING_UNVERIFIED'; END IF;$m$);
END $ranges$;
-- Existing period-aware financial report endpoints choose the exact receipt
-- for their dates. Late holdings/GL/party amounts are not reconstructed from
-- current coordinate observations. These sources remain explicitly unavailable.
DO $financial$
DECLARE d text;anchor constant text:='cutoff:=private.fiscal_old_daily_report_guard(p_branch_id,r.through_date,NULL);';
 range_anchor constant text:='IF p_from<=r.through_date AND p_to>r.through_date THEN RETURN jsonb_build_object(''success'',false,''error'',''FISCAL_PERIOD_CROSS_CUTOFF''); END IF;';
BEGIN
 d:=pg_get_functiondef('public.get_fiscal_obligation_report(uuid,date,text)'::regprocedure);
 IF cardinality(string_to_array(d,anchor))<>2 THEN RAISE EXCEPTION 'FISCAL_PERIOD_OBLIGATION_SELECTION_DRIFT'; END IF;
 EXECUTE replace(d,anchor,$m$SELECT * INTO r FROM private.fiscal_receipt_for_branch_date(p_branch_id,p_as_of);
 IF r.id IS NULL OR NOT (CASE WHEN r.period_start IS NOT NULL AND p_as_of<=r.through_date THEN private.fiscal_receipt_history_scope_valid(p_branch_id,r.id)
 ELSE private.fiscal_report_receipt_scope_valid(p_branch_id,r.id) END)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_OBLIGATION_PERIOD_UNVERIFIED'); END IF;
 IF r.receipt_class='late_observed_incomplete' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_OBLIGATION_HOLDINGS_UNVERIFIED'); END IF;
 $m$||anchor);
 d:=pg_get_functiondef('public.get_fiscal_recorded_financial_archive(uuid,date,date,text,uuid,text,uuid,uuid)'::regprocedure);
 IF cardinality(string_to_array(d,range_anchor))<>2 THEN RAISE EXCEPTION 'FISCAL_PERIOD_ARCHIVE_SELECTION_DRIFT'; END IF;
 EXECUTE replace(d,range_anchor,$m$SELECT * INTO r FROM private.fiscal_receipt_for_branch_date(p_branch_id,p_from);
 IF r.id IS NULL OR r.id IS DISTINCT FROM (SELECT z.id FROM private.fiscal_receipt_for_branch_date(p_branch_id,p_to)z)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_PERIOD_CROSS_CUTOFF'); END IF;
 IF NOT (CASE WHEN r.period_start IS NOT NULL AND p_to<=r.through_date THEN private.fiscal_receipt_history_scope_valid(p_branch_id,r.id)
 ELSE private.fiscal_report_receipt_scope_valid(p_branch_id,r.id) END)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REPORT_SCOPE_UNVERIFIED'); END IF;
 IF r.receipt_class='late_observed_incomplete' THEN RETURN jsonb_build_object('success',false,'error','FISCAL_LATE_FINANCIAL_HOLDINGS_UNVERIFIED'); END IF;
 $m$||range_anchor);
END $financial$;
COMMIT;
