-- Receipt-bearing raw inventory/consumption reports cannot recompute
-- historical amounts from mutable rows. Ordinary no-receipt reports stay intact.
BEGIN;
DO $raw_guard$
DECLARE s text;d text;body text;marker constant text:='RAISE EXCEPTION ''BRANCH_ACCESS_DENIED'';';p integer;tail text;closing integer;insertion text;
BEGIN
 FOREACH s IN ARRAY ARRAY[
  'public.get_period_close_raw_report(uuid,date,date)',
  'public.get_period_close_raw_movements(uuid,date,date,text,uuid,integer,integer)',
  'public.get_raw_material_consumption_report(uuid,date,date)',
  'public.get_recorded_consumption_report(uuid,date,date,text,integer,integer)',
  'public.get_recorded_consumption_breakdown(uuid,date,date,text,text,integer,integer)'
 ] LOOP
  SELECT pg_get_functiondef(f.oid),f.prosrc INTO d,body FROM pg_proc f JOIN pg_language l ON l.oid=f.prolang WHERE f.oid=s::regprocedure AND l.lanname='plpgsql';
  p:=position(marker IN body);tail:=substring(body FROM p+length(marker));closing:=position('END IF;' IN tail);
  IF NOT FOUND OR cardinality(string_to_array(body,marker))<>2 OR position('user_may_access_branch' IN body)=0
  OR p=0 OR closing NOT BETWEEN 1 AND 25 OR cardinality(string_to_array(d,body))<>2
  THEN RAISE EXCEPTION 'FISCAL_RAW_REPORT_SOURCE_DRIFT: %',s; END IF;
  insertion:=substring(body FROM 1 FOR p+length(marker)+closing+length('END IF;')-2)||
    chr(10)||' PERFORM public.fiscal_legacy_report_scope_guard(p_branch_id,''operational'');'||
    substring(body FROM p+length(marker)+closing+length('END IF;')-1);
  EXECUTE replace(d,body,insertion);
 END LOOP;
END $raw_guard$;
COMMIT;
