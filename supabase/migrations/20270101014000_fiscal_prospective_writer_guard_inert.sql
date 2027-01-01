-- Inert shared date binding for prospective metadata, not historical seal.
-- Receipt creation remains separately hard false; no canonical stage is
-- activated, no financial/history row or registry sealed_through is altered.
BEGIN;
DO $bind$
DECLARE d text;
 marker constant text:=$m$IF sealed IS NOT NULL AND p_effective<=sealed THEN RAISE EXCEPTION 'FISCAL_PERIOD_SEALED'; END IF;$m$;
BEGIN
 d:=pg_get_functiondef('private.fiscal_assert_open_date(uuid,uuid,date)'::regprocedure);
 IF (length(d)-length(replace(d,marker,'')))/length(marker)<>1
 OR position('FOR UPDATE OF r' IN d)=0
 OR position('FISCAL_BRANCH_SCOPE_UNKNOWN' IN d)=0
 THEN RAISE EXCEPTION 'fiscal prospective shared date guard source drift'; END IF;
 -- Existing exact registry row is locked before querying the immutable
 -- prospective receipt. Confirmation takes that same ordered registry
 -- scope before committing receipt and revision. No readiness toggle may
 -- reopen a committed boundary. No receipt leaves prior behavior intact.
 d:=replace(d,marker,marker||chr(10)||$m$  IF EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt r WHERE r.organization_id=p_org
    AND NOT (r.final_boundaries ? p_branch::text))
  THEN RAISE EXCEPTION 'FISCAL_PROSPECTIVE_BRANCH_UNRESOLVED'; END IF;
  IF EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt r WHERE r.organization_id=p_org
    AND r.final_boundaries ? p_branch::text AND p_effective<=r.through_date)
  THEN RAISE EXCEPTION 'FISCAL_PROSPECTIVE_PERIOD_FROZEN'; END IF;$m$);
 EXECUTE d;
END $bind$;
-- The pre-existing helper remains a compatibility wrapper. Shared date
-- enforcement is now the sole implementation, preserving its existing ACL.
DO $wrapper$
DECLARE d text;
 marker constant text:=$m$PERFORM private.fiscal_assert_open_date(p_org,p_branch,p_date);
 IF EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt r WHERE r.organization_id=p_org
   AND r.final_boundaries ? p_branch::text AND p_date<=r.through_date)
 THEN RAISE EXCEPTION 'FISCAL_PROSPECTIVE_PERIOD_FROZEN'; END IF;$m$;
BEGIN
 d:=pg_get_functiondef('private.fiscal_prospective_assert_open_date(uuid,uuid,date)'::regprocedure);
 IF (length(d)-length(replace(d,marker,'')))/length(marker)<>1 THEN RAISE EXCEPTION 'fiscal prospective wrapper source drift'; END IF;
 EXECUTE replace(d,marker,'PERFORM private.fiscal_assert_open_date(p_org,p_branch,p_date);');
END $wrapper$;
COMMIT;
