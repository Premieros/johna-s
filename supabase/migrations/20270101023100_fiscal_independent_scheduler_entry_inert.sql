-- Private actual top-level per-branch scheduler. No pg_cron registration,
-- grants, activation or production changes. The legacy scheduler continues
-- no-receipt branches; receipt branches may never be closed in its shared
-- transaction. A future authorized deployment must register the exact CALL.
BEGIN;
CREATE TABLE private.fiscal_independent_scheduler_status(
 branch_id uuid PRIMARY KEY REFERENCES public.branches(id),
 organization_id uuid NOT NULL REFERENCES public.organizations(id),
 receipt_id uuid NOT NULL REFERENCES private.fiscal_prospective_receipt(id),
 business_date date NOT NULL,
 result_code text NOT NULL CHECK(length(result_code)<=100),
 daily_close_id uuid REFERENCES public.daily_closes(id),
 checked_at timestamptz NOT NULL
);
ALTER TABLE private.fiscal_independent_scheduler_status ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.fiscal_independent_scheduler_status FROM PUBLIC,anon,authenticated,service_role;

-- Cannot use SECURITY DEFINER or a SET clause on a transaction-controlling
-- procedure. Only its owner may call; all identifiers are schema qualified.
-- Each candidate has its own committed transaction, and a contended registry
-- is deferred rather than blocking unrelated branches. No lock is bypassed.
CREATE PROCEDURE private.run_due_fiscal_branch_closes()
LANGUAGE plpgsql AS $proc$
DECLARE c record; v_receipt private.fiscal_prospective_receipt%ROWTYPE;
 v_result jsonb; v_code text; v_close uuid; v_actual uuid[];v_expected uuid[];
BEGIN
 IF current_user IS DISTINCT FROM pg_catalog.pg_get_userbyid((SELECT proowner FROM pg_catalog.pg_proc WHERE oid='private.run_due_fiscal_branch_closes()'::regprocedure))
 OR auth.uid() IS NOT NULL THEN RAISE EXCEPTION 'FISCAL_SCHEDULER_SYSTEM_ACTOR_REQUIRED'; END IF;
 FOR c IN SELECT b.id branch_id,b.organization_id,s.business_date,r.id receipt_id
 FROM public.branches b JOIN public.business_day_state s ON s.branch_id=b.id
 JOIN public.branch_settings cfg ON cfg.branch_id=b.id AND cfg.business_day_mode='fixed_time'
 JOIN private.fiscal_prospective_receipt r ON r.organization_id=b.organization_id
 WHERE b.is_active AND r.final_boundaries ? b.id::text
 AND private.business_day_fixed_cutoff(b.id,s.business_date)<=statement_timestamp()
 ORDER BY b.id
 LOOP
  v_code:=NULL;v_close:=NULL;v_result:=NULL;
  PERFORM pg_catalog.set_config('lock_timeout','2000ms',true);
  BEGIN
   PERFORM 1 FROM private.fiscal_period_registry
    WHERE branch_id=c.branch_id AND organization_id=c.organization_id FOR UPDATE SKIP LOCKED;
   IF NOT FOUND THEN
    -- A missing or contended scope cannot be operated and does not hold
    -- another branch's transaction. Retry on the next scheduled call.
    v_code:='FISCAL_SCHEDULER_SCOPE_DEFERRED';
   ELSE
    SELECT * INTO v_receipt FROM private.fiscal_prospective_receipt WHERE id=c.receipt_id AND organization_id=c.organization_id;
    SELECT array_agg(b.id ORDER BY b.id) INTO v_actual FROM public.branches b WHERE b.organization_id=c.organization_id AND b.is_active;
    SELECT array_agg(k::uuid ORDER BY k::uuid) INTO v_expected FROM jsonb_object_keys(v_receipt.final_boundaries) k;
    IF v_receipt.id IS NULL OR v_actual IS DISTINCT FROM v_expected
     OR NOT EXISTS(SELECT 1 FROM private.fiscal_prospective_capture p WHERE p.id=v_receipt.capture_id
      AND p.organization_id=c.organization_id AND p.owner_id=v_receipt.owner_id AND p.through_date=v_receipt.through_date)
     OR c.business_date<=v_receipt.through_date THEN
     v_code:='FISCAL_SCHEDULER_RECEIPT_SCOPE_UNVERIFIED';
    ELSE
     v_result:=private.fiscal_scheduler_stage_close(c.branch_id);
     IF COALESCE((v_result->>'success')::boolean,false) THEN
      v_close:=NULLIF(v_result->>'daily_close_id','')::uuid;
      IF v_result->>'kind' NOT IN('snapshot','state_recovery') OR v_result->>'branch_id' IS DISTINCT FROM c.branch_id::text
       OR v_result->>'business_date' IS DISTINCT FROM c.business_date::text OR v_close IS NULL
       OR NOT EXISTS(SELECT 1 FROM public.daily_closes d WHERE d.id=v_close AND d.branch_id=c.branch_id AND d.business_date=c.business_date AND d.status='closed')
      THEN RAISE EXCEPTION 'FISCAL_SCHEDULER_RESULT_UNVERIFIED'; END IF;
      v_code:=CASE v_result->>'kind' WHEN 'snapshot' THEN 'FISCAL_CLOSE_COMMITTED' ELSE 'FISCAL_STATE_RECOVERY_COMMITTED' END;
     ELSE
      v_code:=COALESCE(v_result->>'error','FISCAL_SCHEDULER_WRITE_FAILED');
     END IF;
    END IF;
   END IF;
   -- Status and any successful source mutation are in the same branch
   -- subtransaction. A status failure rolls back this branch, not the call.
   IF v_code IS NOT NULL AND v_code<>'FISCAL_DAY_NOT_DUE' THEN
   INSERT INTO private.fiscal_independent_scheduler_status(branch_id,organization_id,receipt_id,business_date,result_code,daily_close_id,checked_at)
   VALUES(c.branch_id,c.organization_id,c.receipt_id,c.business_date,v_code,v_close,clock_timestamp())
   ON CONFLICT(branch_id) DO UPDATE SET organization_id=EXCLUDED.organization_id,receipt_id=EXCLUDED.receipt_id,business_date=EXCLUDED.business_date,
    result_code=EXCLUDED.result_code,daily_close_id=EXCLUDED.daily_close_id,checked_at=EXCLUDED.checked_at;
   END IF;
  EXCEPTION WHEN lock_not_available THEN RAISE LOG 'fiscal independent scheduler branch % lock deferred',c.branch_id;
  WHEN OTHERS THEN RAISE LOG 'fiscal independent scheduler branch % failed SQLSTATE %',c.branch_id,SQLSTATE;
  END;
  COMMIT AND CHAIN;
 END LOOP;
END; $proc$;
REVOKE ALL ON PROCEDURE private.run_due_fiscal_branch_closes() FROM PUBLIC,anon,authenticated,service_role;

-- Verify the actual scheduler catalogue without registering a job. Native
-- environments with no pg_cron return false. A different command/user is not ready.
CREATE FUNCTION private.fiscal_independent_scheduler_job_verified()
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE ok boolean:=false;
BEGIN
 IF to_regclass('cron.job') IS NULL THEN RETURN false; END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('cron.job') AND attname='jobname' AND attnum>0 AND NOT attisdropped) THEN RETURN false; END IF;
 EXECUTE 'SELECT EXISTS(SELECT 1 FROM cron.job WHERE jobname=$1 AND command=$2 AND schedule=$3 AND active AND database=current_database() AND username=$4)'
 INTO ok USING 'fiscal-independent-business-day-close','CALL private.run_due_fiscal_branch_closes();','* * * * *',
 pg_get_userbyid((SELECT proowner FROM pg_proc WHERE oid='private.run_due_fiscal_branch_closes()'::regprocedure));
 RETURN COALESCE(ok,false);
EXCEPTION WHEN undefined_table OR undefined_column OR insufficient_privilege THEN RETURN false;
END; $$;
REVOKE ALL ON FUNCTION private.fiscal_independent_scheduler_job_verified() FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION private.fiscal_scheduler_existing_route(p_branch uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE v_org uuid;
BEGIN
 SELECT organization_id INTO v_org FROM public.branches WHERE id=p_branch AND is_active;
 IF v_org IS NULL THEN RETURN NULL; END IF;
 IF NOT EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=v_org) THEN
  PERFORM 1 FROM private.fiscal_period_registry WHERE branch_id=p_branch AND organization_id=v_org FOR UPDATE;
  IF NOT EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt WHERE organization_id=v_org) THEN RETURN NULL; END IF;
 END IF;
 -- Never execute a receipt branch in the legacy global transaction.
 IF NOT private.fiscal_stage_ready(v_org) OR NOT private.fiscal_scheduler_stage_ready(v_org)
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_SCHEDULER_NOT_READY'); END IF;
 IF NOT private.fiscal_independent_scheduler_job_verified()
 THEN RETURN jsonb_build_object('success',false,'error','FISCAL_INDEPENDENT_SCHEDULER_REQUIRED'); END IF;
 RETURN jsonb_build_object('success',true,'kind','deferred_to_independent');
END; $$;

COMMIT;
