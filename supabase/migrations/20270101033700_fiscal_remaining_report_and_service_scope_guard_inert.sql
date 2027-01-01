-- Remaining active legacy report entrypoints must not read mutable periods after an exact receipt.
-- No actual receipt, enablement, grant, or change to the no-receipt contract.
BEGIN;
CREATE OR REPLACE FUNCTION public.fiscal_legacy_report_scope_guard(p_branch_id uuid,p_kind text)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE service_context boolean:=COALESCE(current_setting('role',true),'')='service_role';
BEGIN
 IF auth.uid() IS NULL AND NOT service_context THEN RETURN true; END IF;
 -- A service role's existing global read scope cannot stand in for a scoped
 -- receipt reader. A known ordinary branch remains usable even when another
 -- organization has a receipt; NULL is the explicit all-branches legacy filter.
 IF EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt r JOIN public.branches b ON b.organization_id=r.organization_id
 WHERE (p_branch_id IS NULL OR b.id=p_branch_id) AND (service_context OR public.user_may_access_branch(b.id))) THEN
  IF p_kind='operational' THEN RAISE EXCEPTION 'FISCAL_PERIOD_OPERATIONAL_REPORT_REQUIRED'; END IF;
  RAISE EXCEPTION 'FISCAL_PERIOD_FINANCIAL_ARCHIVE_REQUIRED';
 END IF;
 RETURN true;
END; $$;
DO $guard$
DECLARE sig text;d text;body text;clean text;language_name text;mark constant text:='RAISE EXCEPTION ''BRANCH_ACCESS_DENIED'';';at_pos integer;tail text;acl jsonb;cfg jsonb;definer boolean;
BEGIN
 FOREACH sig IN ARRAY ARRAY['public.get_dashboard_sales_snapshot(uuid,timestamptz,timestamptz,timestamptz,timestamptz,text,text)','public.get_current_raw_material_valuation(uuid)','public.get_raw_material_financial_report(uuid,date,date)'] LOOP
  SELECT pg_get_functiondef(p.oid),p.prosrc,l.lanname,to_jsonb(p.proacl),to_jsonb(p.proconfig),p.prosecdef INTO d,body,language_name,acl,cfg,definer FROM pg_proc p JOIN pg_language l ON l.oid=p.prolang WHERE p.oid=sig::regprocedure;
  IF NOT FOUND OR cardinality(string_to_array(d,body))<>2 OR position('p_branch_id' IN body)=0 THEN RAISE EXCEPTION 'FISCAL_REMAINING_REPORT_SOURCE_DRIFT:%',sig; END IF;
  IF sig LIKE 'public.get_dashboard_sales_snapshot%' THEN
   IF language_name<>'sql' OR definer OR position('FROM public.sales s' IN body)=0 THEN RAISE EXCEPTION 'FISCAL_DASHBOARD_SOURCE_DRIFT'; END IF;
   clean:=regexp_replace(btrim(body,E' \n\r\t'),';$','');
   EXECUTE replace(d,body,chr(10)||'SELECT CASE WHEN public.fiscal_legacy_report_scope_guard(p_branch_id,''operational'') THEN ('||chr(10)||clean||chr(10)||') ELSE NULL::jsonb END;'||chr(10));
  ELSE
   IF language_name<>'plpgsql' OR NOT definer OR cardinality(string_to_array(d,mark))<>2 OR position('user_may_access_branch' IN d)=0 OR position('user_may_access_branch' IN d)>position(mark IN d) THEN RAISE EXCEPTION 'FISCAL_REMAINING_RAW_REPORT_SOURCE_DRIFT:%',sig; END IF;
   at_pos:=position(mark IN d)+length(mark)-1;tail:=substr(d,at_pos+1);
   IF position('END IF;' IN tail)=0 OR btrim(substr(tail,1,position('END IF;' IN tail)-1),E' \n\r\t')<>'' THEN RAISE EXCEPTION 'FISCAL_REMAINING_REPORT_AUTH_SOURCE_DRIFT:%',sig; END IF;
   at_pos:=at_pos+position('END IF;' IN tail)+length('END IF;')-1;
   EXECUTE substr(d,1,at_pos)||chr(10)||'  PERFORM public.fiscal_legacy_report_scope_guard(p_branch_id,''operational'');'||substr(d,at_pos+1);
  END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_proc p WHERE p.oid=sig::regprocedure AND to_jsonb(p.proacl) IS NOT DISTINCT FROM acl AND to_jsonb(p.proconfig) IS NOT DISTINCT FROM cfg AND p.prosecdef=definer) THEN RAISE EXCEPTION 'FISCAL_REMAINING_REPORT_AUTH_DRIFT:%',sig; END IF;
 END LOOP;
END $guard$;
COMMIT;
