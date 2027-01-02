-- Rollback-only inverse of the unapplied 20270101022700 direct offline
-- admission marker. Existing exact historical inverse hashes run afterwards.
BEGIN;
DO $offline_inverse$
DECLARE s text;d text;marker constant text:=$m$
  BEGIN PERFORM private.fiscal_refuse_offline_new_sale(p_branch_id,p_invoice_number); EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object('success',false,'error',SQLERRM); END;$m$;
BEGIN
 FOREACH s IN ARRAY ARRAY[
 'public.process_sale(text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,numeric,text,text,jsonb,uuid,text,uuid,uuid,integer)',
 'public.process_sale_split(text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,jsonb,text,jsonb,uuid,text,uuid,uuid,integer)'
 ] LOOP
  d:=pg_get_functiondef(s::regprocedure);
  IF cardinality(string_to_array(d,marker))<>2 THEN RAISE EXCEPTION 'FISCAL_OFFLINE_INVERSE_SOURCE_DRIFT: %',s; END IF;
  EXECUTE replace(d,marker,'');
 END LOOP;
END $offline_inverse$;
COMMIT;
