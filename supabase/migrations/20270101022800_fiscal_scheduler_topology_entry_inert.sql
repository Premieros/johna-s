-- Private draft: actual existing scheduler routes receipt branches through
-- the single-date staged worker. Unbound shift overrides/topology changes
-- refuse; old normal operation stays unchanged. No new grants or activation.
BEGIN;
CREATE FUNCTION private.fiscal_scheduler_existing_route(p_branch uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid;
BEGIN
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 IF v_org IS NULL THEN RETURN NULL; END IF;
 PERFORM 1 FROM private.fiscal_period_registry WHERE branch_id=p_branch AND organization_id=v_org FOR UPDATE;
 IF NOT EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=v_org) THEN RETURN NULL; END IF;
 RETURN private.fiscal_scheduler_stage_close(p_branch);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_scheduler_existing_route(uuid) FROM PUBLIC,anon,authenticated,service_role;
DO $scheduler$
DECLARE d text;decl constant text:='v_branch record;';marker constant text:=$m$PERFORM pg_advisory_xact_lock(hashtextextended('auto_business_day_close:'||v_branch.branch_id::text,0));$m$;
BEGIN
 d:=pg_get_functiondef('private.run_due_business_day_closes()'::regprocedure);
 IF cardinality(string_to_array(d,decl))<>2 OR cardinality(string_to_array(d,marker))<>2 OR position('v_errors:=v_errors' IN d)=0 THEN RAISE EXCEPTION 'FISCAL_SCHEDULER_ENTRY_SOURCE_DRIFT'; END IF;
 d:=replace(d,decl,decl||chr(10)||'  v_fiscal_route jsonb;');
 EXECUTE replace(d,marker,$m$v_fiscal_route:=private.fiscal_scheduler_existing_route(v_branch.branch_id);
      IF v_fiscal_route IS NOT NULL THEN
       IF COALESCE((v_fiscal_route->>'success')::boolean,false) THEN
        IF v_fiscal_route->>'kind'='snapshot' THEN
         v_closed_count:=v_closed_count+1;
         v_closed:=v_closed||jsonb_build_array(jsonb_build_object('branch_id',v_branch.branch_id,'business_date',v_fiscal_route->'business_date','closed_at',v_fiscal_route->'closed_at','daily_close_id',v_fiscal_route->'daily_close_id'));
        END IF;
       ELSIF v_fiscal_route->>'error' IS DISTINCT FROM 'FISCAL_DAY_NOT_DUE' THEN
        v_errors:=v_errors||jsonb_build_array(jsonb_build_object('branch_id',v_branch.branch_id,'error',COALESCE(v_fiscal_route->>'error','FISCAL_SCHEDULER_WRITE_FAILED')));
       END IF;
       CONTINUE;
      END IF;$m$||chr(10)||'      '||marker);
END $scheduler$;
-- These alternate shift paths lack the counted/uncounted receipt evidence
-- of the actual staged canonical close. Do not silently fall through.
CREATE FUNCTION private.fiscal_refuse_unbound_shift_override(p_shift uuid,p_kind text)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE s public.shifts%ROWTYPE;v_org uuid;
BEGIN
 IF auth.uid() IS NULL THEN RETURN; END IF;
 SELECT * INTO s FROM public.shifts WHERE id=p_shift;
 IF NOT FOUND OR s.status<>'open' OR NOT public.user_may_access_branch(s.branch_id) THEN RETURN; END IF;
 IF p_kind='force' AND NOT (public.can_permission('approvals.override') OR s.cashier_id=auth.uid()) THEN RETURN; END IF;
 IF p_kind='open_orders' AND NOT (public.is_pos_admin() OR (public.can_permission('shifts.close') AND public.can_permission('shifts.close_with_open_orders') AND (s.cashier_id=auth.uid() OR public.can_permission('shifts.manage')))) THEN RETURN; END IF;
 SELECT organization_id INTO v_org FROM public.branches WHERE id=s.branch_id AND is_active;
 PERFORM private.fiscal_refuse_unbound_stage_after_receipt(v_org,s.branch_id);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_refuse_unbound_shift_override(uuid,text) FROM PUBLIC,anon,authenticated,service_role;
DO $shift$
DECLARE d text;i record;marker text;
BEGIN
 FOR i IN SELECT * FROM (VALUES
  ('public.force_close_shift(uuid,numeric,text)', 'force', 'SELECT s.id, s.branch_id, s.cashier_id, s.opening_amount, s.status, s.notes'),
  ('public.close_shift_with_open_orders(uuid,numeric,text)','open_orders','SELECT s.*')
 ) a(sig,kind,marker) LOOP
  d:=pg_get_functiondef(i.sig::regprocedure);marker:=i.marker;
  IF cardinality(string_to_array(d,marker))<>2 THEN RAISE EXCEPTION 'FISCAL_SHIFT_OVERRIDE_SOURCE_DRIFT: %',i.sig; END IF;
  EXECUTE replace(d,marker,'PERFORM private.fiscal_refuse_unbound_shift_override(p_shift_id,'||quote_literal(i.kind)||');'||chr(10)||'  '||marker);
 END LOOP;
 d:=pg_get_functiondef('public.try_auto_close_branch_shift(uuid)'::regprocedure);
 marker:='SELECT * INTO v_shift';
 IF cardinality(string_to_array(d,marker))<>2 OR position('AUTO_CLOSE_FIXED_TIME_ONLY' IN d)=0 THEN RAISE EXCEPTION 'FISCAL_AUTO_SHIFT_SOURCE_DRIFT'; END IF;
 EXECUTE replace(d,marker,$m$BEGIN PERFORM private.fiscal_refuse_unbound_stage_after_receipt(
  (SELECT organization_id FROM public.branches WHERE id=p_branch_id AND is_active),p_branch_id);
 EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object('success',false,'closed',false,'error',SQLERRM); END;$m$||chr(10)||'  '||marker);
END $shift$;

-- The current receipt reader binds exact active branch membership. Until
-- versioned topology is implemented, changing membership cannot invalidate
-- old reports. Acquire organization then registry locks, before row writes.
CREATE FUNCTION private.fiscal_org_topology_locked(p_org uuid)
RETURNS boolean LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF p_org IS NULL THEN RETURN false; END IF;
 PERFORM 1 FROM public.organizations WHERE id=p_org FOR UPDATE;
 PERFORM branch_id FROM private.fiscal_period_registry WHERE organization_id=p_org ORDER BY branch_id FOR UPDATE;
 RETURN EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=p_org);
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_org_topology_locked(uuid) FROM PUBLIC,anon,authenticated,service_role;
DO $topology$
DECLARE d text;marker text;
BEGIN
 d:=pg_get_functiondef('public.create_organization_branch(uuid,text,text,text,text)'::regprocedure);
 marker:='v_result:=private.seed_organization_branch(p_organization_id,p_name,p_name_en,p_address,p_phone);';
 IF cardinality(string_to_array(d,marker))<>2 OR position('branches.manage' IN d)=0 THEN RAISE EXCEPTION 'FISCAL_BRANCH_CREATE_SOURCE_DRIFT'; END IF;
 EXECUTE replace(d,marker,$m$IF private.fiscal_org_topology_locked(p_organization_id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_TOPOLOGY_VERSION_REQUIRED'); END IF;$m$||chr(10)||' '||marker);
 d:=pg_get_functiondef('public.update_branch(uuid,text,text,text,text,boolean)'::regprocedure);
 marker:='UPDATE public.branches';
 IF cardinality(string_to_array(d,marker))<>2 OR position('branches.manage' IN d)=0 THEN RAISE EXCEPTION 'FISCAL_BRANCH_UPDATE_SOURCE_DRIFT'; END IF;
 EXECUTE replace(d,marker,$m$IF p_is_active IS NOT NULL AND p_is_active IS DISTINCT FROM (SELECT is_active FROM public.branches WHERE id=p_branch_id)
  AND private.fiscal_org_topology_locked((SELECT organization_id FROM public.branches WHERE id=p_branch_id)) THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_TOPOLOGY_VERSION_REQUIRED');
 END IF;$m$||chr(10)||'  '||marker);
 d:=pg_get_functiondef('public.deactivate_branch(uuid)'::regprocedure);
 IF cardinality(string_to_array(d,marker))<>2 OR position('branches.manage' IN d)=0 THEN RAISE EXCEPTION 'FISCAL_BRANCH_DEACTIVATE_SOURCE_DRIFT'; END IF;
 EXECUTE replace(d,marker,$m$IF EXISTS(SELECT 1 FROM public.branches WHERE id=p_branch_id AND is_active)
  AND private.fiscal_org_topology_locked((SELECT organization_id FROM public.branches WHERE id=p_branch_id)) THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_TOPOLOGY_VERSION_REQUIRED');
 END IF;$m$||chr(10)||'  '||marker);
 d:=pg_get_functiondef('public.delete_branch_cascade(uuid)'::regprocedure);
 marker:='SELECT organization_id INTO v_org';
 IF cardinality(string_to_array(d,marker))<>2 OR position('branches.manage' IN d)=0 THEN RAISE EXCEPTION 'FISCAL_BRANCH_DELETE_SOURCE_DRIFT'; END IF;
 EXECUTE replace(d,marker,$m$IF (public.is_pos_admin() OR public.user_may_access_branch(p_branch_id))
  AND private.fiscal_org_topology_locked((SELECT organization_id FROM public.branches WHERE id=p_branch_id)) THEN
   RETURN jsonb_build_object('success',false,'error','FISCAL_TOPOLOGY_VERSION_REQUIRED');
 END IF;$m$||chr(10)||'  '||marker);
END $topology$;
-- Direct settings/topology writes also need a common committed boundary.
-- NOWAIT avoids inverse row->registry lock deadlocks with trusted writers;
-- contention fails closed. No effect on branch name or unrelated settings.
CREATE FUNCTION private.fiscal_direct_topology_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid;b uuid;v_org uuid;
BEGIN
 IF TG_OP='UPDATE' AND OLD.organization_id IS NOT DISTINCT FROM NEW.organization_id
 AND OLD.is_active IS NOT DISTINCT FROM NEW.is_active THEN RETURN NEW; END IF;
 a:=CASE WHEN TG_OP='INSERT' THEN NEW.organization_id ELSE OLD.organization_id END;
 b:=CASE WHEN TG_OP='DELETE' THEN OLD.organization_id ELSE NEW.organization_id END;
 FOR v_org IN SELECT DISTINCT id FROM unnest(ARRAY[a,b]) t(id) WHERE id IS NOT NULL ORDER BY id LOOP
  PERFORM 1 FROM public.organizations WHERE id=v_org FOR UPDATE NOWAIT;
  PERFORM branch_id FROM private.fiscal_period_registry WHERE organization_id=v_org ORDER BY branch_id FOR UPDATE NOWAIT;
  IF EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=v_org)
  THEN RAISE EXCEPTION 'FISCAL_TOPOLOGY_VERSION_REQUIRED'; END IF;
 END LOOP;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
END; $$;
CREATE FUNCTION private.fiscal_direct_business_settings_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a uuid;b uuid;v_org uuid;
BEGIN
 IF TG_OP='UPDATE' AND OLD.branch_id IS NOT DISTINCT FROM NEW.branch_id
 AND OLD.business_day_mode IS NOT DISTINCT FROM NEW.business_day_mode
 AND OLD.business_day_start IS NOT DISTINCT FROM NEW.business_day_start
 AND OLD.business_day_end IS NOT DISTINCT FROM NEW.business_day_end THEN RETURN NEW; END IF;
 a:=CASE WHEN TG_OP='INSERT' THEN NEW.branch_id ELSE OLD.branch_id END;
 b:=CASE WHEN TG_OP='DELETE' THEN OLD.branch_id ELSE NEW.branch_id END;
 FOR v_org IN SELECT DISTINCT organization_id FROM public.branches WHERE id=ANY(ARRAY[a,b]) AND organization_id IS NOT NULL ORDER BY organization_id LOOP
  PERFORM 1 FROM public.organizations WHERE id=v_org FOR UPDATE NOWAIT;
  PERFORM branch_id FROM private.fiscal_period_registry WHERE organization_id=v_org ORDER BY branch_id FOR UPDATE NOWAIT;
  IF EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=v_org) THEN
   -- A settings upsert with an existing key may change only unrelated fields.
   -- The actual UPDATE trigger below checks the resulting date fields; a
   -- genuine missing-row INSERT still refuses.
   IF TG_OP='INSERT' AND EXISTS(SELECT 1 FROM public.branch_settings WHERE branch_id=NEW.branch_id) THEN CONTINUE; END IF;
   RAISE EXCEPTION 'FISCAL_BUSINESS_DAY_CONFIG_VERSION_REQUIRED';
  END IF;
 END LOOP;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_direct_topology_guard(),private.fiscal_direct_business_settings_guard() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER fiscal_direct_topology_guard BEFORE INSERT OR DELETE OR UPDATE OF organization_id,is_active ON public.branches
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_direct_topology_guard();
CREATE TRIGGER fiscal_direct_business_settings_guard BEFORE INSERT OR DELETE OR UPDATE OF branch_id,business_day_mode,business_day_start,business_day_end ON public.branch_settings
 FOR EACH ROW EXECUTE FUNCTION private.fiscal_direct_business_settings_guard();
COMMIT;
