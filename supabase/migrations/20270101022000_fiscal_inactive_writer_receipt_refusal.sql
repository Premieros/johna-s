-- Refuse disabled canonical writer paths when an actual prospective
-- receipt exists. No activation, new writer permission, or fiscal receipt.
BEGIN;
CREATE FUNCTION private.fiscal_refuse_unbound_stage_after_receipt(p_org uuid,p_branch uuid)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF p_org IS NULL OR p_branch IS NULL THEN RETURN; END IF;
 -- Existing registry row shares the confirmation lock ordering. No registry
 -- initialization or missing-row certification is done here.
 PERFORM 1 FROM private.fiscal_period_registry WHERE organization_id=p_org AND branch_id=p_branch FOR UPDATE;
 IF EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=p_org) THEN
  RAISE EXCEPTION 'FISCAL_UNBOUND_WRITER_AFTER_RECEIPT';
 END IF;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_refuse_unbound_stage_after_receipt(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
DO $patch$
DECLARE item record; d text; anchor text; refusal text;
BEGIN
 FOR item IN SELECT * FROM (VALUES
 ('private.fiscal_treasury_stage_enter(uuid,uuid)','IF NOT private.fiscal_treasury_stage_ready(v_org) OR NOT private.fiscal_stage_ready(v_org) THEN RETURN NULL; END IF;','p_branch'),
 ('private.fiscal_expense_stage_enter(uuid,uuid,date)','IF NOT private.fiscal_expense_stage_ready(v_org) OR NOT private.fiscal_stage_ready(v_org) THEN RETURN NULL; END IF;','p_branch'),
 ('private.fiscal_expense_stage_reverse_enter(uuid)','IF NOT private.fiscal_expense_stage_ready(v_org) OR NOT private.fiscal_stage_ready(v_org) THEN RETURN NULL; END IF;','v_expense.branch_id'),
 ('private.fiscal_sale_stage_enter(uuid,uuid,text,uuid,text)','IF NOT private.fiscal_sale_stage_ready(v_org) OR NOT private.fiscal_stage_ready(v_org) THEN RETURN NULL; END IF;','p_branch'),
 ('private.fiscal_manual_day_close_enter(uuid)','IF NOT FOUND OR private.fiscal_stage_ready(v_org) IS NOT TRUE OR private.fiscal_manual_day_close_ready(v_org) IS NOT TRUE THEN RETURN NULL; END IF;','p_branch'),
 ('private.fiscal_rollover_enter(uuid)','IF NOT FOUND OR private.fiscal_stage_ready(v_org) IS NOT TRUE OR private.fiscal_rollover_ready(v_org) IS NOT TRUE THEN RETURN NULL; END IF;','p_branch')
 ) t(sig,marker,branch_expr) LOOP
  SELECT pg_get_functiondef(item.sig::regprocedure) INTO d;
  anchor:=item.marker;
  IF cardinality(string_to_array(d,anchor))<>2 THEN RAISE EXCEPTION 'FISCAL_INACTIVE_WRITER_SOURCE_DRIFT: %',item.sig; END IF;
  refusal:='PERFORM private.fiscal_refuse_unbound_stage_after_receipt(v_org,'||item.branch_expr||'); RETURN NULL;';
  EXECUTE replace(d,anchor,replace(anchor,'RETURN NULL;',refusal));
 END LOOP;
 -- Both endpoints of a legacy transfer participate; acquire registry rows
 -- in consistent branch-id order and retain ordinary canonical permissions.
 SELECT pg_get_functiondef('private.fiscal_transfer_stage_enter(uuid,uuid)'::regprocedure) INTO d;
 anchor:='IF NOT private.fiscal_transfer_stage_ready(v_org) OR NOT private.fiscal_stage_ready(v_org) THEN RETURN NULL; END IF;';
 IF cardinality(string_to_array(d,anchor))<>2 THEN RAISE EXCEPTION 'FISCAL_INACTIVE_TRANSFER_SOURCE_DRIFT'; END IF;
 EXECUTE replace(d,anchor,$guard$IF NOT private.fiscal_transfer_stage_ready(v_org) OR NOT private.fiscal_stage_ready(v_org) THEN
  IF f.branch_id IS NOT NULL AND t.branch_id IS NOT NULL AND f.branch_id>t.branch_id THEN
   PERFORM private.fiscal_refuse_unbound_stage_after_receipt(t.organization_id,t.branch_id);
   PERFORM private.fiscal_refuse_unbound_stage_after_receipt(f.organization_id,f.branch_id);
  ELSE
   PERFORM private.fiscal_refuse_unbound_stage_after_receipt(f.organization_id,f.branch_id);
   PERFORM private.fiscal_refuse_unbound_stage_after_receipt(t.organization_id,t.branch_id);
  END IF;
  RETURN NULL;
 END IF;$guard$);
END $patch$;
COMMIT;
