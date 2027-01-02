-- Owner-entered documentary monetary amounts in exact treasury coordinates.
-- These remain unverified document candidates, never historical balances or
-- fiscal opening instructions. No new scope, grant, writer or activation.
BEGIN;
DO $owner_amount$
DECLARE d text;v record;
BEGIN
 d:=pg_get_functiondef('public.save_fiscal_owner_holdings_evidence(uuid,uuid,text,uuid,jsonb)'::regprocedure);
 FOR v IN SELECT * FROM (VALUES
 ($m$doc_date date;digest text;submitted jsonb:='{}';$m$,
 $m$doc_date date;digest text;owner_amount numeric;owner_currency text;document_amount jsonb;submitted jsonb:='{}';$m$),
 ($m$AND (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(entry.value)k)=ARRAY['document_date','mode','reference']::text[]$m$,
 $m$AND ((SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(entry.value)k)=ARRAY['document_date','mode','reference']::text[]
    OR (coord->>'kind'='treasury' AND coord->>'document_type' IN('cash_count','bank_statement')
     AND (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(entry.value)k)=ARRAY['document_amount','document_currency','document_date','mode','reference']::text[]
     AND jsonb_typeof(entry.value->'document_amount')='string' AND jsonb_typeof(entry.value->'document_currency')='string'
     AND COALESCE((entry.value->>'document_amount')~'^-?[0-9]{1,12}(\.[0-9]{1,2})?$',false)
     AND COALESCE((entry.value->>'document_currency')~'^[A-Z]{3}$',false)))$m$),
 ($m$submitted:=submitted||jsonb_build_object(entry.key,jsonb_build_object('mode','document_candidate','document_date',doc_date,'reference',btrim(entry.value->>'reference'),
    'document_date_class',CASE WHEN doc_date IN(r.through_date,r.through_date+1) THEN 'boundary_dated_candidate' ELSE 'later_document_candidate' END,'verified',false));$m$,
 $m$document_amount:='{}'::jsonb;
   IF entry.value ? 'document_amount' THEN
    owner_amount:=(entry.value->>'document_amount')::numeric;owner_currency:=entry.value->>'document_currency';
    IF abs(owner_amount)>999999999999.99 OR owner_amount<>round(owner_amount,2) OR (coord->>'document_type'='cash_count' AND owner_amount<0)
    THEN RETURN jsonb_build_object('success',false,'error','FISCAL_HOLDINGS_DOCUMENT_AMOUNT_INVALID'); END IF;
    document_amount:=jsonb_build_object('document_amount',trim_scale(owner_amount)::text,'document_currency',owner_currency,'amount_status','owner_document_candidate');
   END IF;
   submitted:=submitted||jsonb_build_object(entry.key,jsonb_build_object('mode','document_candidate','document_date',doc_date,'reference',btrim(entry.value->>'reference'),
    'document_date_class',CASE WHEN doc_date IN(r.through_date,r.through_date+1) THEN 'boundary_dated_candidate' ELSE 'later_document_candidate' END,'verified',false)||document_amount);$m$)
 )q(anchor,replacement) LOOP
  IF cardinality(string_to_array(d,v.anchor))<>2 THEN RAISE EXCEPTION 'FISCAL_HOLDINGS_DOCUMENT_AMOUNT_SOURCE_DRIFT'; END IF;
  d:=replace(d,v.anchor,v.replacement);
 END LOOP;
 EXECUTE d;
END $owner_amount$;
COMMIT;