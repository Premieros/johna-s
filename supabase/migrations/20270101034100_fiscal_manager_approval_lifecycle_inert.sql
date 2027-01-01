-- Standalone authorization lifecycle. No downstream financial authorization or seal.
BEGIN;
CREATE FUNCTION private.fiscal_manager_approval_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$SELECT false$$;
CREATE TABLE private.fiscal_manager_approval_event(
 event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(), request_id uuid NOT NULL REFERENCES public.approval_requests(id),
 receipt_id uuid NOT NULL REFERENCES private.fiscal_prospective_receipt(id), organization_id uuid NOT NULL REFERENCES public.organizations(id), branch_id uuid NOT NULL REFERENCES public.branches(id),
 actor_id uuid NOT NULL, work_date date NOT NULL, window_start timestamptz NOT NULL, window_end timestamptz NOT NULL CHECK(window_start<window_end),
 previous_status text, status text NOT NULL CHECK(status IN('pending','approved','rejected','expired','consumed')),
 previous_digest text, source_digest text NOT NULL, committed_revision bigint NOT NULL CHECK(committed_revision>=0),
 UNIQUE(organization_id,branch_id,committed_revision), UNIQUE(request_id,status), CHECK((previous_status IS NULL)=(previous_digest IS NULL))
);
ALTER TABLE private.fiscal_manager_approval_event ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.fiscal_manager_approval_event FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION private.fiscal_manager_approval_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$BEGIN RAISE EXCEPTION 'FISCAL_MANAGER_APPROVAL_EVENT_IMMUTABLE'; END$$;
CREATE TRIGGER fiscal_manager_approval_immutable BEFORE UPDATE OR DELETE ON private.fiscal_manager_approval_event FOR EACH ROW EXECUTE FUNCTION private.fiscal_manager_approval_immutable();
CREATE FUNCTION private.fiscal_manager_approval_event_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE b uuid;org uuid;r private.fiscal_prospective_receipt%ROWTYPE;actor uuid:=auth.uid();day date;start_at timestamptz;end_at timestamptz;prior private.fiscal_manager_approval_event%ROWTYPE;revision bigint;old_digest text;new_digest text;
BEGIN
 IF TG_OP='UPDATE' AND NEW.branch_id IS DISTINCT FROM OLD.branch_id AND EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt sr JOIN public.branches br ON br.organization_id=sr.organization_id WHERE br.id IN(OLD.branch_id,NEW.branch_id)) THEN RAISE EXCEPTION 'FISCAL_MANAGER_APPROVAL_SCOPE_UNKNOWN'; END IF;
 b:=CASE WHEN TG_OP='DELETE' THEN OLD.branch_id ELSE NEW.branch_id END;
 SELECT organization_id INTO org FROM public.branches WHERE id=b;
 IF org IS NULL THEN RAISE EXCEPTION 'FISCAL_MANAGER_APPROVAL_SCOPE_UNKNOWN'; END IF;
 -- Canonical RPC may already lock the source row. Never wait behind a seal.
 PERFORM 1 FROM public.organizations WHERE id=org FOR KEY SHARE NOWAIT;
 SELECT * INTO r FROM private.fiscal_report_receipt_for_branch(b);
 IF r.id IS NULL THEN
  IF EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt s WHERE s.organization_id=org) THEN RAISE EXCEPTION 'FISCAL_MANAGER_APPROVAL_SCOPE_UNKNOWN'; END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
 END IF;
 IF TG_OP='DELETE' OR actor IS NULL OR NOT public.user_may_access_branch(b) OR NOT private.fiscal_report_receipt_scope_valid(b,r.id) OR NOT private.fiscal_stage_ready(org) OR NOT private.fiscal_manager_approval_ready(org) THEN RAISE EXCEPTION 'FISCAL_MANAGER_APPROVAL_NOT_READY'; END IF;
 SELECT evidence_revision INTO revision FROM private.fiscal_period_registry WHERE organization_id=org AND branch_id=b FOR UPDATE NOWAIT;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_MANAGER_APPROVAL_SCOPE_UNKNOWN'; END IF;
 PERFORM 1 FROM public.branch_settings WHERE branch_id=b FOR SHARE NOWAIT;
 PERFORM 1 FROM public.business_day_state WHERE branch_id=b FOR SHARE NOWAIT;
 day:=private.fiscal_stage_current_fixed_date(org,b);
 IF day IS NULL OR day<=r.through_date THEN RAISE EXCEPTION 'FISCAL_MANAGER_APPROVAL_DATE_UNVERIFIED'; END IF;
 PERFORM private.fiscal_assert_open_date(org,b,day);
 SELECT started_at INTO start_at FROM public.business_day_state WHERE branch_id=b AND business_date=day;
 end_at:=private.business_day_fixed_cutoff(b,day);
 IF start_at IS NULL OR end_at IS NULL OR start_at>=end_at OR clock_timestamp()<start_at OR clock_timestamp()>=end_at OR (day=r.through_date+1 AND (NOT COALESCE(pg_input_is_valid(r.final_boundaries->b::text->>'window_end','timestamp with time zone'),false) OR start_at IS DISTINCT FROM (r.final_boundaries->b::text->>'window_end')::timestamptz)) THEN RAISE EXCEPTION 'FISCAL_MANAGER_APPROVAL_DATE_UNVERIFIED'; END IF;
 new_digest:=md5(to_jsonb(NEW)::text);
 IF TG_OP='INSERT' THEN
  IF NEW.status<>'pending' OR NEW.requester_id IS DISTINCT FROM actor OR NEW.created_at<start_at OR NEW.created_at>=end_at OR NEW.decided_at IS NOT NULL OR NEW.approver_id IS NOT NULL OR NEW.decision_note IS NOT NULL OR NEW.consumed_at IS NOT NULL THEN RAISE EXCEPTION 'FISCAL_MANAGER_APPROVAL_SOURCE_UNVERIFIED'; END IF;
 ELSE
  SELECT * INTO prior FROM private.fiscal_manager_approval_event WHERE request_id=OLD.id ORDER BY committed_revision DESC LIMIT 1;
  old_digest:=md5(to_jsonb(OLD)::text);
  IF prior.event_id IS NULL OR prior.receipt_id IS DISTINCT FROM r.id OR prior.branch_id IS DISTINCT FROM b OR prior.work_date IS DISTINCT FROM day OR prior.window_start IS DISTINCT FROM start_at OR prior.window_end IS DISTINCT FROM end_at OR prior.source_digest IS DISTINCT FROM old_digest OR prior.status IS DISTINCT FROM OLD.status OR OLD.created_at<start_at OR OLD.created_at>=end_at OR to_jsonb(OLD)-ARRAY['status','approver_id','decision_note','decided_at','consumed_at'] IS DISTINCT FROM to_jsonb(NEW)-ARRAY['status','approver_id','decision_note','decided_at','consumed_at'] THEN RAISE EXCEPTION 'FISCAL_MANAGER_APPROVAL_SOURCE_UNVERIFIED'; END IF;
  IF OLD.status='pending' AND NEW.status IN('approved','rejected') THEN
   IF NEW.approver_id IS DISTINCT FROM actor OR NEW.decided_at IS NULL OR NEW.decided_at<start_at OR NEW.decided_at>=end_at OR NEW.consumed_at IS NOT NULL THEN RAISE EXCEPTION 'FISCAL_MANAGER_APPROVAL_TRANSITION_UNVERIFIED'; END IF;
  ELSIF OLD.status IN('pending','approved') AND NEW.status='expired' THEN
   IF OLD.expires_at>now() OR NEW.decided_at IS NULL OR NEW.decided_at<start_at OR NEW.decided_at>=end_at OR NEW.approver_id IS DISTINCT FROM OLD.approver_id OR NEW.decision_note IS DISTINCT FROM OLD.decision_note OR NEW.consumed_at IS DISTINCT FROM OLD.consumed_at THEN RAISE EXCEPTION 'FISCAL_MANAGER_APPROVAL_TRANSITION_UNVERIFIED'; END IF;
  ELSIF OLD.status='approved' AND NEW.status='consumed' THEN
   IF OLD.requester_id IS DISTINCT FROM actor OR OLD.expires_at<=now() OR NEW.consumed_at IS NULL OR NEW.consumed_at<start_at OR NEW.consumed_at>=end_at OR NEW.approver_id IS DISTINCT FROM OLD.approver_id OR NEW.decided_at IS DISTINCT FROM OLD.decided_at OR NEW.decision_note IS DISTINCT FROM OLD.decision_note THEN RAISE EXCEPTION 'FISCAL_MANAGER_APPROVAL_TRANSITION_UNVERIFIED'; END IF;
  ELSE RAISE EXCEPTION 'FISCAL_MANAGER_APPROVAL_TRANSITION_UNVERIFIED'; END IF;
 END IF;
 UPDATE private.fiscal_period_registry SET evidence_revision=revision+1 WHERE organization_id=org AND branch_id=b AND evidence_revision=revision;
 IF NOT FOUND THEN RAISE EXCEPTION 'FISCAL_MANAGER_APPROVAL_REVISION_CHANGED'; END IF;
 INSERT INTO private.fiscal_manager_approval_event(request_id,receipt_id,organization_id,branch_id,actor_id,work_date,window_start,window_end,previous_status,status,previous_digest,source_digest,committed_revision)
 VALUES(NEW.id,r.id,org,b,actor,day,start_at,end_at,CASE WHEN TG_OP='UPDATE' THEN OLD.status END,NEW.status,old_digest,new_digest,revision+1);
 RETURN NEW;
END $$;
CREATE TRIGGER fiscal_manager_approval_event_guard AFTER INSERT OR UPDATE OR DELETE ON public.approval_requests FOR EACH ROW EXECUTE FUNCTION private.fiscal_manager_approval_event_guard();
REVOKE ALL ON FUNCTION private.fiscal_manager_approval_ready(uuid),private.fiscal_manager_approval_immutable(),private.fiscal_manager_approval_event_guard() FROM PUBLIC,anon,authenticated,service_role;
-- Canonical duplicate is a read-only replay, but must not present an old token
-- as a current authorization. Preserve the original exact RPC and ACL.
CREATE FUNCTION private.fiscal_manager_approval_duplicate_guard(p_request uuid,p_branch uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE r private.fiscal_prospective_receipt%ROWTYPE;a public.approval_requests%ROWTYPE;p private.fiscal_manager_approval_event%ROWTYPE;d date;org uuid;
BEGIN
 SELECT organization_id INTO org FROM public.branches WHERE id=p_branch;
 PERFORM 1 FROM public.organizations WHERE id=org FOR KEY SHARE NOWAIT;
 SELECT * INTO r FROM private.fiscal_report_receipt_for_branch(p_branch);
 IF r.id IS NULL THEN
  IF EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt s WHERE s.organization_id=org) THEN RAISE EXCEPTION 'FISCAL_MANAGER_APPROVAL_SCOPE_UNKNOWN'; END IF; RETURN;
 END IF;
 IF auth.uid() IS NULL OR NOT public.user_may_access_branch(p_branch) OR NOT private.fiscal_report_receipt_scope_valid(p_branch,r.id) OR NOT private.fiscal_stage_ready(org) OR NOT private.fiscal_manager_approval_ready(org) THEN RAISE EXCEPTION 'FISCAL_MANAGER_APPROVAL_NOT_READY'; END IF;
 SELECT * INTO a FROM public.approval_requests WHERE id=p_request AND branch_id=p_branch AND requester_id=auth.uid() FOR SHARE NOWAIT;
 SELECT * INTO p FROM private.fiscal_manager_approval_event WHERE request_id=p_request ORDER BY committed_revision DESC LIMIT 1;
 d:=private.fiscal_stage_current_fixed_date(org,p_branch);
 IF a.id IS NULL OR a.status<>'pending' OR a.expires_at<=now() OR p.event_id IS NULL OR p.receipt_id IS DISTINCT FROM r.id OR p.branch_id IS DISTINCT FROM p_branch OR p.work_date IS DISTINCT FROM d OR p.status<>'pending' OR p.source_digest IS DISTINCT FROM md5(to_jsonb(a)::text) THEN RAISE EXCEPTION 'FISCAL_MANAGER_APPROVAL_SOURCE_UNVERIFIED'; END IF;
END $$;
REVOKE ALL ON FUNCTION private.fiscal_manager_approval_duplicate_guard(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
DO $patch$
DECLARE f regprocedure:='public.request_manager_approval(text,text,uuid,jsonb,text)'::regprocedure; original text; updated text;old_marker text:='IF v_req_id IS NOT NULL THEN RETURN jsonb_build_object';new_marker text:='IF v_req_id IS NOT NULL THEN PERFORM private.fiscal_manager_approval_duplicate_guard(v_req_id,v_branch); RETURN jsonb_build_object';
BEGIN
 SELECT pg_get_functiondef(f) INTO original;
 IF md5(original)<>'bacf3147c65f3560aedc418088d05291' OR (length(original)-length(replace(original,old_marker,'')))/length(old_marker)<>1 THEN RAISE EXCEPTION 'FISCAL_APPROVAL_CANONICAL_DRIFT';END IF;
 updated:=replace(original,old_marker,new_marker);
 EXECUTE updated;
 IF replace(pg_get_functiondef(f),new_marker,old_marker) IS DISTINCT FROM original THEN RAISE EXCEPTION 'FISCAL_APPROVAL_CANONICAL_DRIFT';END IF;
END $patch$;
COMMIT;
