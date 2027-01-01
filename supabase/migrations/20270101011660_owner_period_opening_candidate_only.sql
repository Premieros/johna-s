-- Scoped owner-only evidence candidates. No financial/operational effects,
-- no period or posting locks, no historical certification.
BEGIN;
CREATE TABLE private.owner_period_opening_candidate(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 organization_id uuid NOT NULL,owner_id uuid NOT NULL,entry_branch_id uuid NOT NULL,
 period_start date NOT NULL,through_date date NOT NULL,opening_date date NOT NULL,
 scope_digest text NOT NULL CHECK(scope_digest~'^[0-9a-f]{32}$'),
 request_id uuid NOT NULL,choices_digest text NOT NULL CHECK(choices_digest~'^[0-9a-f]{32}$'),
 choices jsonb NOT NULL CHECK(jsonb_typeof(choices)='array'),
 saved_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 UNIQUE(organization_id,owner_id,request_id),CHECK(opening_date=through_date+1)
);
ALTER TABLE private.owner_period_opening_candidate ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.owner_period_opening_candidate FROM PUBLIC,anon,authenticated,service_role;
CREATE INDEX owner_period_opening_candidate_lookup ON private.owner_period_opening_candidate(organization_id,owner_id,period_start,through_date,saved_at DESC);
CREATE FUNCTION private.owner_period_opening_candidate_immutable()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN RAISE EXCEPTION 'OWNER_OPENING_CANDIDATE_IMMUTABLE'; END $$;
REVOKE ALL ON FUNCTION private.owner_period_opening_candidate_immutable() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER owner_period_opening_candidate_immutable BEFORE UPDATE OR DELETE ON private.owner_period_opening_candidate FOR EACH ROW EXECUTE FUNCTION private.owner_period_opening_candidate_immutable();

-- Scope derives from current actual account identity, never entered by owner.
-- Unknown account/currency/scope stays uncovered. No account number returned.
CREATE FUNCTION private.owner_period_opening_candidate_scope(p_branch uuid,p_from date,p_to date)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE org uuid;review jsonb;branch_scope uuid[];rows jsonb;latest jsonb;digest text;uncovered int;opening date;
BEGIN
 IF NOT public.can_review_fiscal_period(p_branch) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REVIEW_OWNER_REQUIRED'); END IF;
 IF p_to IS NULL OR p_to>=(statement_timestamp() AT TIME ZONE 'Africa/Cairo')::date THEN RETURN jsonb_build_object('success',false,'error','OWNER_OPENING_PERIOD_NOT_ELAPSED'); END IF;
 review:=public.get_fiscal_owner_saved_period_review(p_branch,p_from,p_to);
 IF review->>'success' IS DISTINCT FROM 'true' THEN RETURN review; END IF;
 SELECT organization_id INTO org FROM public.branches WHERE id=p_branch AND is_active;
 SELECT array_agg(id ORDER BY id) INTO branch_scope FROM public.branches WHERE organization_id=org AND is_active;
 IF org IS NULL OR branch_scope IS NULL THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REVIEW_SCOPE_UNKNOWN'); END IF;
 opening:=p_to+1;
 -- Refuse large account populations rather than truncating.
 IF (SELECT count(*) FROM public.treasury_accounts t WHERE t.is_active AND (t.branch_id=ANY(branch_scope) OR t.organization_id=org))>500 THEN
  RETURN jsonb_build_object('success',false,'error','OWNER_OPENING_SCOPE_TOO_LARGE'); END IF;
 WITH candidates AS MATERIALIZED (
  SELECT t.id,t.account_id,t.branch_id,t.account_name,t.account_type,t.scope,t.kind,t.opening_balance,b.name branch_name,bs.currency,
   md5(jsonb_build_array(to_jsonb(t),to_jsonb(coa))::text) account_digest,
   CASE WHEN t.branch_id=ANY(branch_scope) AND t.organization_id=org AND t.account_type IN('cash','bank') AND nullif(btrim(t.account_name),'') IS NOT NULL
    AND coa.is_active AND coa.branch_id=t.branch_id AND coa.account_type='asset' AND bs.currency~'^[A-Z]{3}$'
    AND ((t.scope='branch' AND ((t.account_type='cash' AND t.kind='branch_cash') OR (t.account_type='bank' AND t.kind='bank')))
      OR (t.scope='organization' AND ((t.account_type='cash' AND t.kind='main_cash') OR (t.account_type='bank' AND t.kind='bank'))
        AND NOT EXISTS(SELECT 1 FROM unnest(branch_scope) s(id) LEFT JOIN public.branch_settings other ON other.branch_id=s.id WHERE other.currency IS DISTINCT FROM bs.currency)))
    THEN true ELSE false END eligible
  FROM public.treasury_accounts t LEFT JOIN public.branches b ON b.id=t.branch_id LEFT JOIN public.branch_settings bs ON bs.branch_id=t.branch_id LEFT JOIN public.chart_of_accounts coa ON coa.id=t.account_id
  WHERE t.is_active AND (t.branch_id=ANY(branch_scope) OR t.organization_id=org)
 ), allowed AS (
  SELECT c.*,CASE WHEN c.scope='branch' AND c.kind='branch_cash' AND c.account_type='cash' AND c.opening_balance=0 AND c.account_id IS NOT NULL
    -- Deliberately narrow: missing branch history, no existing cash account
    -- posting/movement or sales anywhere (incl subsequent observations).
    AND NOT EXISTS(SELECT 1 FROM public.daily_closes d WHERE d.branch_id=c.branch_id)
    AND NOT EXISTS(SELECT 1 FROM public.sales s WHERE s.branch_id=c.branch_id)
    AND NOT EXISTS(SELECT 1 FROM public.journal_entry_lines j WHERE j.account_id=c.account_id)
    AND NOT EXISTS(SELECT 1 FROM public.treasury_transactions t WHERE t.from_account_id=c.id OR t.to_account_id=c.id)
   THEN true ELSE false END zero_eligible
  FROM candidates c WHERE c.eligible
 )
 SELECT coalesce((SELECT jsonb_agg(jsonb_build_object('key',md5(org::text||':'||a.id::text),'account_id',a.id,'account_digest',a.account_digest,
  'branch_id',a.branch_id,'branch_name',a.branch_name,'account_label',a.account_name,'account_type',a.account_type,'account_scope',a.scope,'currency',a.currency,
  'zero_eligible',a.zero_eligible) ORDER BY a.branch_id,a.account_name,a.id) FROM allowed a),'[]'::jsonb),
  (SELECT count(*) FROM candidates WHERE NOT eligible) INTO rows,uncovered;
 -- Review is exact sanitized original saved report evidence; source hash
 -- additionally binds the native saved row IDs/digests without exposing raw rows.
 digest:=md5(jsonb_build_object('org',org,'owner',auth.uid(),'scope',branch_scope,'from',p_from,'through',p_to,'review',review,'rows',rows,
  'source_ids',(SELECT coalesce(jsonb_agg(jsonb_build_array(d.id,md5(to_jsonb(d)::text)) ORDER BY d.id),'[]'::jsonb)
    FROM public.daily_closes d WHERE d.branch_id=ANY(branch_scope) AND d.business_date BETWEEN p_from AND p_to))::text);
 SELECT jsonb_build_object('reference',c.id,'saved_at',c.saved_at,'scope_current',c.scope_digest=digest,
   'choices',CASE WHEN c.scope_digest=digest THEN (SELECT coalesce(jsonb_agg(x-'account_id'-'account_digest' ORDER BY x->>'key'),'[]'::jsonb) FROM jsonb_array_elements(c.choices)x) ELSE '[]'::jsonb END)
 INTO latest FROM private.owner_period_opening_candidate c WHERE c.organization_id=org AND c.owner_id=auth.uid()
   AND c.period_start=p_from AND c.through_date=p_to ORDER BY c.saved_at DESC,c.id DESC LIMIT 1;
 RETURN jsonb_build_object('success',true,'scope_digest',digest,'opening_date',opening,'org',org,'uncovered_accounts',uncovered,
  'rows',rows,'latest',latest,'proposal_only',true,'operational_balance_changed',false,'period_sealed',false,'historically_certified',false);
END $$;
REVOKE ALL ON FUNCTION private.owner_period_opening_candidate_scope(uuid,date,date) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.get_owner_period_opening_candidates(p_branch_id uuid,p_from_date date,p_to_date date)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE s jsonb;
BEGIN
 s:=private.owner_period_opening_candidate_scope(p_branch_id,p_from_date,p_to_date);
 IF s->>'success' IS DISTINCT FROM 'true' THEN RETURN s; END IF;
 RETURN (s-'org'-'rows')||jsonb_build_object('rows',(SELECT coalesce(jsonb_agg(x-'account_id'-'account_digest'),'[]'::jsonb) FROM jsonb_array_elements(s->'rows')x));
END $$;
REVOKE ALL ON FUNCTION public.get_owner_period_opening_candidates(uuid,date,date) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.get_owner_period_opening_candidates(uuid,date,date) TO authenticated;

CREATE FUNCTION public.save_owner_period_opening_candidates(p_branch_id uuid,p_from_date date,p_to_date date,p_scope_digest text,p_request_id uuid,p_choices jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public,pg_temp AS $$
DECLARE s jsonb;org uuid;k text;v jsonb;acct jsonb;mode text;amount numeric;document_date date;reference text;normalized jsonb:='[]';item jsonb;prior private.owner_period_opening_candidate%ROWTYPE;digest text;
BEGIN
 IF NOT public.can_review_fiscal_period(p_branch_id) THEN RETURN jsonb_build_object('success',false,'error','FISCAL_REVIEW_OWNER_REQUIRED'); END IF;
 IF p_scope_digest IS NULL OR p_scope_digest!~'^[0-9a-f]{32}$' OR p_request_id IS NULL OR jsonb_typeof(p_choices) IS DISTINCT FROM 'object' OR p_choices='{}'::jsonb OR octet_length(p_choices::text)>100000 THEN
  RETURN jsonb_build_object('success',false,'error','OWNER_OPENING_INVALID_CHOICES'); END IF;
 s:=private.owner_period_opening_candidate_scope(p_branch_id,p_from_date,p_to_date);
 IF s->>'success' IS DISTINCT FROM 'true' THEN RETURN s; END IF;
 IF s->>'scope_digest' IS DISTINCT FROM p_scope_digest THEN RETURN jsonb_build_object('success',false,'error','OWNER_OPENING_SCOPE_CHANGED'); END IF;
 org:=(s->>'org')::uuid;
 PERFORM pg_advisory_xact_lock(hashtextextended(org::text||':'||auth.uid()::text||':'||p_request_id::text,0));
 FOR k,v IN SELECT * FROM jsonb_each(p_choices) ORDER BY key LOOP
  SELECT x INTO acct FROM jsonb_array_elements(s->'rows')x WHERE x->>'key'=k;
  IF NOT FOUND OR jsonb_typeof(v) IS DISTINCT FROM 'object' THEN RETURN jsonb_build_object('success',false,'error','OWNER_OPENING_ACCOUNT_UNKNOWN'); END IF;
  mode:=v->>'mode';amount:=NULL;document_date:=NULL;reference:=NULL;
  IF mode='document_candidate' THEN
   IF jsonb_typeof(v->'amount') IS DISTINCT FROM 'number' OR (v->>'document_date')!~'^[0-9]{4}-[0-9]{2}-[0-9]{2}$' OR NOT coalesce(pg_input_is_valid(v->>'document_date','date'),false)
    OR jsonb_typeof(v->'reference') IS DISTINCT FROM 'string' OR length(btrim(v->>'reference')) NOT BETWEEN 1 AND 80
    OR btrim(v->>'reference')~'[[:cntrl:]@]' OR strpos(v->>'reference','://')>0 OR regexp_replace(v->>'reference','[[:space:]\\-]','','g')~'[0-9]{10,}'
    OR (v-'mode'-'amount'-'document_date'-'reference')<>'{}'::jsonb THEN RETURN jsonb_build_object('success',false,'error','OWNER_OPENING_DOCUMENT_INVALID'); END IF;
   amount:=(v->>'amount')::numeric;document_date:=(v->>'document_date')::date;reference:=btrim(v->>'reference');
   IF document_date NOT IN(p_to_date,p_to_date+1) OR abs(amount)>999999999999.99 OR amount<>round(amount,2) OR (acct->>'account_type'='cash' AND amount<0)
   THEN RETURN jsonb_build_object('success',false,'error','OWNER_OPENING_DOCUMENT_INVALID'); END IF;
  ELSIF mode='new_reporting_zero' THEN
   IF acct->>'zero_eligible' IS DISTINCT FROM 'true' OR v<>'{"mode":"new_reporting_zero"}'::jsonb THEN RETURN jsonb_build_object('success',false,'error','OWNER_OPENING_ZERO_NOT_ALLOWED'); END IF;
   amount:=0;
  ELSIF mode='unavailable' THEN
   IF v<>'{"mode":"unavailable"}'::jsonb THEN RETURN jsonb_build_object('success',false,'error','OWNER_OPENING_INVALID_CHOICES'); END IF;
  ELSE RETURN jsonb_build_object('success',false,'error','OWNER_OPENING_INVALID_CHOICES'); END IF;
  item:=jsonb_build_object('key',k,'account_id',acct->>'account_id','account_digest',acct->>'account_digest','branch_id',acct->>'branch_id','account_type',acct->>'account_type',
   'currency',acct->>'currency','mode',mode,'amount',amount,'document_date',document_date,'reference',reference,'opening_date',p_to_date+1);
  normalized:=normalized||jsonb_build_array(item);
 END LOOP;
 digest:=md5(normalized::text);
 SELECT * INTO prior FROM private.owner_period_opening_candidate WHERE organization_id=org AND owner_id=auth.uid() AND request_id=p_request_id;
 IF FOUND THEN
  IF prior.scope_digest IS DISTINCT FROM p_scope_digest OR prior.choices_digest IS DISTINCT FROM digest OR prior.period_start IS DISTINCT FROM p_from_date OR prior.through_date IS DISTINCT FROM p_to_date
   THEN RETURN jsonb_build_object('success',false,'error','OWNER_OPENING_REQUEST_CONFLICT'); END IF;
 ELSE
  INSERT INTO private.owner_period_opening_candidate(organization_id,owner_id,entry_branch_id,period_start,through_date,opening_date,scope_digest,request_id,choices_digest,choices)
  VALUES(org,auth.uid(),p_branch_id,p_from_date,p_to_date,p_to_date+1,p_scope_digest,p_request_id,digest,normalized) RETURNING * INTO prior;
 END IF;
 RETURN jsonb_build_object('success',true,'reference',prior.id,'saved_at',prior.saved_at,'count',jsonb_array_length(prior.choices),
  'proposal_only',true,'operational_balance_changed',false,'period_sealed',false,'historically_certified',false);
END $$;
REVOKE ALL ON FUNCTION public.save_owner_period_opening_candidates(uuid,date,date,text,uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.save_owner_period_opening_candidates(uuid,date,date,text,uuid,jsonb) TO authenticated;
COMMIT;
