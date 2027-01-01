-- Owner-only external unsettled card evidence candidates, separate from
-- card collection/bank book and from treasury operational balances.
BEGIN;
CREATE TABLE private.owner_period_card_settlement_candidate(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,owner_id uuid NOT NULL,entry_branch_id uuid NOT NULL,
 period_start date NOT NULL,through_date date NOT NULL,opening_date date NOT NULL,
 account_scope_digest text NOT NULL CHECK(account_scope_digest~'^[0-9a-f]{32}$'),scope_digest text NOT NULL CHECK(scope_digest~'^[0-9a-f]{32}$'),
 request_id uuid NOT NULL,scope_mode text NOT NULL CHECK(scope_mode IN('branches','organization')),choices_digest text NOT NULL CHECK(choices_digest~'^[0-9a-f]{32}$'),
 choices jsonb NOT NULL CHECK(jsonb_typeof(choices)='array'),documented_count int NOT NULL,expected_count int NOT NULL,scope_complete boolean NOT NULL,
 saved_at timestamptz NOT NULL DEFAULT statement_timestamp(),UNIQUE(organization_id,owner_id,request_id),
 CHECK(opening_date=through_date+1 AND documented_count>=0 AND documented_count<=expected_count AND scope_complete=(documented_count=expected_count))
);
ALTER TABLE private.owner_period_card_settlement_candidate ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.owner_period_card_settlement_candidate FROM PUBLIC,anon,authenticated,service_role;
CREATE INDEX owner_period_card_settlement_candidate_lookup ON private.owner_period_card_settlement_candidate(organization_id,owner_id,period_start,through_date,saved_at DESC);
CREATE TRIGGER owner_period_card_settlement_candidate_immutable BEFORE UPDATE OR DELETE ON private.owner_period_card_settlement_candidate FOR EACH ROW EXECUTE FUNCTION private.owner_period_opening_candidate_immutable();

CREATE FUNCTION private.owner_card_external_short_text(p_value text,p_max int)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
 SELECT p_value IS NOT NULL AND length(btrim(p_value)) BETWEEN 1 AND p_max AND btrim(p_value)!~'[[:cntrl:]@]' AND strpos(p_value,'://')=0 AND regexp_replace(p_value,'[[:space:]\-]','','g')!~'[0-9]{10,}'
$$;
REVOKE ALL ON FUNCTION private.owner_card_external_short_text(text,int) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.owner_period_card_settlement_scope(p_branch uuid,p_from date,p_to date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE a jsonb;org uuid;branches jsonb;orgrow jsonb;digest text;latest jsonb;n int;eligible_n int;currencies int;cur text;
BEGIN
 a:=private.owner_period_opening_candidate_scope(p_branch,p_from,p_to);
 IF a->>'success' IS DISTINCT FROM 'true' THEN RETURN a; END IF;
 org:=(a->>'org')::uuid;
 WITH scope AS (SELECT b.id,b.name,bs.currency,bs.currency~'^[A-Z]{3}$' eligible FROM public.branches b LEFT JOIN public.branch_settings bs ON bs.branch_id=b.id WHERE b.organization_id=org AND b.is_active)
 SELECT count(*)::int,count(*) FILTER(WHERE eligible)::int,count(DISTINCT currency)::int,min(currency),
  coalesce(jsonb_agg(jsonb_build_object('key',md5(org::text||':card:'||id::text),'branch_id',id,'label',name,'currency',currency,'eligible',coalesce(eligible,false)) ORDER BY name,id),'[]'::jsonb)
 INTO n,eligible_n,currencies,cur,branches FROM scope;
 IF n=0 OR n>100 THEN RETURN jsonb_build_object('success',false,'error','OWNER_CARD_SCOPE_UNKNOWN'); END IF;
 IF n=eligible_n AND currencies=1 THEN orgrow:=jsonb_build_object('key',md5(org::text||':card:organization'),'currency',cur,'eligible',true); END IF;
 digest:=md5(jsonb_build_object('account_scope',a->>'scope_digest','owner',auth.uid(),'period_from',p_from,'period_to',p_to,'branches',branches,'organization_row',orgrow)::text);
 SELECT jsonb_build_object('reference',c.id,'saved_at',c.saved_at,'scope_current',c.scope_digest=digest,'scope_mode',c.scope_mode,'scope_complete',c.scope_complete,
  'choices',CASE WHEN c.scope_digest=digest THEN c.choices ELSE '[]'::jsonb END)
 INTO latest FROM private.owner_period_card_settlement_candidate c WHERE c.organization_id=org AND c.owner_id=auth.uid() AND c.period_start=p_from AND c.through_date=p_to ORDER BY c.saved_at DESC,c.id DESC LIMIT 1;
 RETURN jsonb_build_object('success',true,'organization_id',org,'account_scope_digest',a->>'scope_digest','scope_digest',digest,'opening_date',p_to+1,
  'branches',branches,'organization_row',orgrow,'latest',latest,'provider_population_recorded_in_system',false,'proposal_only',true,
  'operational_balance_changed',false,'period_sealed',false,'historically_certified',false);
END $$;
REVOKE ALL ON FUNCTION private.owner_period_card_settlement_scope(uuid,date,date) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.get_owner_period_card_settlement_candidates(p_branch_id uuid,p_from_date date,p_to_date date)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE s jsonb;
BEGIN
 s:=private.owner_period_card_settlement_scope(p_branch_id,p_from_date,p_to_date);
 IF s->>'success' IS DISTINCT FROM 'true' THEN RETURN s; END IF;
 RETURN s-'organization_id';
END $$;
REVOKE ALL ON FUNCTION public.get_owner_period_card_settlement_candidates(uuid,date,date) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_owner_period_card_settlement_candidates(uuid,date,date) TO authenticated;

CREATE FUNCTION public.save_owner_period_card_settlement_candidates(p_branch_id uuid,p_from_date date,p_to_date date,p_scope_digest text,p_request_id uuid,p_scope_mode text,p_choices jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE s jsonb;org uuid;k text;v jsonb;coord jsonb;providers jsonb;provider jsonb;normalized_providers jsonb;normalized jsonb:='[]';amount numeric;document_date date;reference text;label text;mode text;seen text[];digest text;prior private.owner_period_card_settlement_candidate%ROWTYPE;documented int:=0;expected int;
BEGIN
 IF NOT public.can_review_fiscal_period(p_branch_id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REVIEW_OWNER_REQUIRED'); END IF;
 IF p_scope_digest IS NULL OR p_scope_digest!~'^[0-9a-f]{32}$' OR p_request_id IS NULL OR p_scope_mode IS NULL OR p_scope_mode NOT IN('branches','organization')
 OR jsonb_typeof(p_choices) IS DISTINCT FROM 'object' OR p_choices='{}'::jsonb OR octet_length(p_choices::text)>100000
 THEN RETURN jsonb_build_object('success',false,'error','OWNER_CARD_INVALID_CHOICES'); END IF;
 s:=private.owner_period_card_settlement_scope(p_branch_id,p_from_date,p_to_date);
 IF s->>'success' IS DISTINCT FROM 'true' THEN RETURN s; END IF;
 IF s->>'scope_digest' IS DISTINCT FROM p_scope_digest THEN RETURN jsonb_build_object('success',false,'error','OWNER_CARD_SCOPE_CHANGED'); END IF;
 org:=(s->>'organization_id')::uuid;
 IF p_scope_mode='organization' THEN
  IF jsonb_typeof(s->'organization_row') IS DISTINCT FROM 'object' THEN RETURN jsonb_build_object('success',false,'error','OWNER_CARD_ORGANIZATION_CURRENCY_UNKNOWN'); END IF;
  expected:=1;
 ELSE expected:=jsonb_array_length(s->'branches'); END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(org::text||':card:'||auth.uid()::text||':'||p_request_id::text,0));
 FOR k,v IN SELECT * FROM jsonb_each(p_choices) ORDER BY key LOOP
  coord:=NULL;
  IF p_scope_mode='organization' THEN
   IF s->'organization_row'->>'key'=k THEN coord:=s->'organization_row'; END IF;
  ELSE SELECT x INTO coord FROM jsonb_array_elements(s->'branches')x WHERE x->>'key'=k; END IF;
  IF coord IS NULL OR jsonb_typeof(v) IS DISTINCT FROM 'object' THEN RETURN jsonb_build_object('success',false,'error','OWNER_CARD_COORDINATE_UNKNOWN'); END IF;
  mode:=v->>'mode';reference:=NULL;document_date:=NULL;normalized_providers:='[]';seen:=ARRAY[]::text[];
  IF mode='statements' THEN
   providers:=v->'providers';
   IF jsonb_typeof(providers) IS DISTINCT FROM 'array' THEN RETURN jsonb_build_object('success',false,'error','OWNER_CARD_DOCUMENT_INVALID'); END IF;
   IF coord->>'eligible' IS DISTINCT FROM 'true' OR v->'all_providers' IS DISTINCT FROM 'true'::jsonb
    OR jsonb_typeof(providers) IS DISTINCT FROM 'array' OR jsonb_array_length(providers) NOT BETWEEN 1 AND 20
    OR (v-'mode'-'all_providers'-'providers')<>'{}'::jsonb
   THEN RETURN jsonb_build_object('success',false,'error','OWNER_CARD_DOCUMENT_INVALID'); END IF;
   FOR provider IN SELECT x FROM jsonb_array_elements(providers)x ORDER BY lower(btrim(x->>'provider_label')) LOOP
    label:=btrim(provider->>'provider_label');reference:=btrim(provider->>'reference');
    IF jsonb_typeof(provider) IS DISTINCT FROM 'object' OR jsonb_typeof(provider->'provider_label') IS DISTINCT FROM 'string'
     OR NOT private.owner_card_external_short_text(label,50) OR lower(label)=ANY(seen)
     OR jsonb_typeof(provider->'reference') IS DISTINCT FROM 'string' OR NOT private.owner_card_external_short_text(reference,80)
     OR jsonb_typeof(provider->'amount') IS DISTINCT FROM 'number' OR NOT coalesce((provider->>'document_date')~'^[0-9]{4}-[0-9]{2}-[0-9]{2}$',false)
     OR NOT coalesce(pg_input_is_valid(provider->>'document_date','date'),false)
     OR (provider-'provider_label'-'reference'-'amount'-'document_date')<>'{}'::jsonb
    THEN RETURN jsonb_build_object('success',false,'error','OWNER_CARD_DOCUMENT_INVALID'); END IF;
    amount:=(provider->>'amount')::numeric;document_date:=(provider->>'document_date')::date;
    IF document_date NOT IN(p_to_date,p_to_date+1) OR abs(amount)>999999999999.99 OR amount<>round(amount,2)
    THEN RETURN jsonb_build_object('success',false,'error','OWNER_CARD_DOCUMENT_INVALID'); END IF;
    seen:=array_append(seen,lower(label));normalized_providers:=normalized_providers||jsonb_build_array(jsonb_build_object('provider_label',label,'amount',amount,'document_date',document_date,'reference',reference));
   END LOOP;
   normalized:=normalized||jsonb_build_array(jsonb_build_object('key',k,'branch_id',coord->>'branch_id','currency',coord->>'currency','mode',mode,'all_providers',true,'providers',normalized_providers));documented:=documented+1;
  ELSIF mode='documented_none' THEN
   IF coord->>'eligible' IS DISTINCT FROM 'true' OR v->'all_providers' IS DISTINCT FROM 'true'::jsonb OR jsonb_typeof(v->'reference') IS DISTINCT FROM 'string'
    OR NOT private.owner_card_external_short_text(v->>'reference',80) OR NOT coalesce((v->>'document_date')~'^[0-9]{4}-[0-9]{2}-[0-9]{2}$',false)
    OR NOT coalesce(pg_input_is_valid(v->>'document_date','date'),false) OR (v-'mode'-'all_providers'-'reference'-'document_date')<>'{}'::jsonb
   THEN RETURN jsonb_build_object('success',false,'error','OWNER_CARD_DOCUMENT_INVALID'); END IF;
   document_date:=(v->>'document_date')::date;
   IF document_date NOT IN(p_to_date,p_to_date+1) THEN RETURN jsonb_build_object('success',false,'error','OWNER_CARD_DOCUMENT_INVALID'); END IF;
   normalized:=normalized||jsonb_build_array(jsonb_build_object('key',k,'branch_id',coord->>'branch_id','currency',coord->>'currency','mode',mode,'all_providers',true,'document_date',document_date,'reference',btrim(v->>'reference'),'proposed_unsettled_amount',0));documented:=documented+1;
  ELSIF mode='unavailable' AND v='{"mode":"unavailable"}'::jsonb THEN
   normalized:=normalized||jsonb_build_array(jsonb_build_object('key',k,'branch_id',coord->>'branch_id','currency',coord->>'currency','mode',mode));
  ELSE RETURN jsonb_build_object('success',false,'error','OWNER_CARD_INVALID_CHOICES'); END IF;
 END LOOP;
 digest:=md5(jsonb_build_object('scope_mode',p_scope_mode,'choices',normalized)::text);
 SELECT * INTO prior FROM private.owner_period_card_settlement_candidate WHERE organization_id=org AND owner_id=auth.uid() AND request_id=p_request_id;
 IF FOUND THEN
  IF prior.scope_digest IS DISTINCT FROM p_scope_digest OR prior.choices_digest IS DISTINCT FROM digest OR prior.period_start IS DISTINCT FROM p_from_date OR prior.through_date IS DISTINCT FROM p_to_date
  THEN RETURN jsonb_build_object('success',false,'error','OWNER_CARD_REQUEST_CONFLICT'); END IF;
 ELSE
  INSERT INTO private.owner_period_card_settlement_candidate(organization_id,owner_id,entry_branch_id,period_start,through_date,opening_date,account_scope_digest,scope_digest,request_id,scope_mode,choices_digest,choices,documented_count,expected_count,scope_complete)
  VALUES(org,auth.uid(),p_branch_id,p_from_date,p_to_date,p_to_date+1,s->>'account_scope_digest',p_scope_digest,p_request_id,p_scope_mode,digest,normalized,documented,expected,documented=expected) RETURNING * INTO prior;
 END IF;
 RETURN jsonb_build_object('success',true,'reference',prior.id,'scope_digest',prior.scope_digest,'documented_count',prior.documented_count,'expected_count',prior.expected_count,'scope_complete',prior.scope_complete,
  'proposal_only',true,'operational_balance_changed',false,'period_sealed',false,'historically_certified',false);
END $$;
REVOKE ALL ON FUNCTION public.save_owner_period_card_settlement_candidates(uuid,date,date,text,uuid,text,jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.save_owner_period_card_settlement_candidates(uuid,date,date,text,uuid,text,jsonb) TO authenticated;
COMMIT;
