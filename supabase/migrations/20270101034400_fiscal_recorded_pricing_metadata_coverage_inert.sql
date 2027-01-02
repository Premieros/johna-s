-- Recognize original explicit pricing metadata separately from financial effects.
-- A matched event is not inventory valuation, a posting or physical stock proof.
BEGIN;
CREATE FUNCTION private.fiscal_late_explicit_price_metadata(b private.fiscal_owner_program_balance_bundle,e private.fiscal_late_existing_event)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET timezone='UTC' AS $$
DECLARE p public.raw_material_price_events%ROWTYPE;m private.raw_approved_price_read_model%ROWTYPE;
BEGIN
 IF e.observation_id IS DISTINCT FROM b.observation_id OR e.source_kind<>'raw_price_event' OR e.source_role<>'pricing' OR e.recognition_status<>'recognized_lifecycle' OR e.effective_date IS NULL OR NOT COALESCE(pg_input_is_valid(e.source_id,'uuid'),false) OR b.owner_id IS DISTINCT FROM auth.uid() OR NOT private.fiscal_stage_owner(b.organization_id) THEN RETURN NULL;END IF;
 SELECT * INTO p FROM public.raw_material_price_events WHERE id=e.source_id::uuid AND branch_id=e.branch_id;
 IF p.id IS NULL OR p.source<>'pricing' OR p.created_by IS NULL OR p.unit_cost<=0 OR p.priced_at IS DISTINCT FROM e.event_at OR md5(to_jsonb(p)::text) IS DISTINCT FROM e.source_digest OR p.reference_number !~ '^PRICE-[0-9]{8}-[0-9]{9}-[A-F0-9]{6}$' OR right(p.reference_number,6) IS DISTINCT FROM upper(substr(replace(p.id::text,'-',''),1,6)) OR NOT EXISTS(SELECT 1 FROM public.raw_materials x JOIN public.branches br ON br.id=x.branch_id WHERE x.id=p.raw_material_id AND x.branch_id=e.branch_id AND br.organization_id=b.organization_id) THEN RETURN NULL;END IF;
 SELECT * INTO m FROM private.raw_approved_price_read_model WHERE source_kind='raw_material_price_events' AND source_id=p.id::text;
 IF NOT FOUND OR m.branch_id IS DISTINCT FROM p.branch_id OR m.raw_material_id IS DISTINCT FROM p.raw_material_id OR m.unit_cost IS DISTINCT FROM p.unit_cost OR m.priced_at IS DISTINCT FROM p.priced_at OR m.reference_number IS DISTINCT FROM p.reference_number OR m.parent_id IS NOT NULL OR m.source_rank<>1 OR m.event_id IS DISTINCT FROM 'pricing:'||p.id::text THEN RETURN NULL;END IF;
 RETURN jsonb_build_object('recorded_pricing_metadata_only',true,'original_source_digest',e.source_digest,'read_model_digest',md5(to_jsonb(m)::text),'effective_date',e.effective_date,'financial_posting_certified',false,'physical_stock_certified',false);
END $$;
REVOKE ALL ON FUNCTION private.fiscal_late_explicit_price_metadata(private.fiscal_owner_program_balance_bundle,private.fiscal_late_existing_event) FROM PUBLIC,anon,authenticated,service_role;
DO $coverage$
DECLARE f regprocedure:='private.fiscal_owner_event_coverage(private.fiscal_owner_holdings_evidence_scope,private.fiscal_owner_program_balance_bundle,uuid)'::regprocedure;d text;updated text;x record;
BEGIN
 SELECT pg_get_functiondef(f) INTO d;
 IF md5(d)<>'3d70304d51138158c4c269b3d66f17c7' THEN RAISE EXCEPTION 'FISCAL_PRICE_METADATA_COVERAGE_DRIFT';END IF;
 updated:=d;
 FOR x IN SELECT * FROM (VALUES
 ('verified int;unknown int;family_summary','verified int;unknown int;metadata_count int;family_summary'),
 ('ct.digest) pin_digest,CASE','ct.digest,md5(pm.proof::text)) pin_digest,CASE'),
 ($m$WHEN ct.digest IS NOT NULL THEN 'RECORDED_CROSS_BRANCH_TRANSFER_EFFECT_BOUND'$m$,$m$WHEN ct.digest IS NOT NULL THEN 'RECORDED_CROSS_BRANCH_TRANSFER_EFFECT_BOUND' WHEN pm.proof IS NOT NULL THEN 'RECORDED_PRICING_METADATA_BOUND'$m$),
 ($m$WHERE e.observation_id=o.id AND e.branch_id=p_branch)$m$,$m$LEFT JOIN LATERAL (SELECT private.fiscal_late_explicit_price_metadata(b,e) proof WHERE e.source_kind='raw_price_event') pm ON true WHERE e.observation_id=o.id AND e.branch_id=p_branch)$m$),
 ('INTO n,verified,unknown,rows FROM classified;','INTO n,verified,unknown,rows FROM classified; SELECT count(*)::int INTO metadata_count FROM jsonb_array_elements(rows)x WHERE x->>7=''RECORDED_PRICING_METADATA_BOUND''; unknown:=unknown-metadata_count;'),
 ($m$'unresolved_count',count(*) FILTER(WHERE x->>7 IN($m$,$m$'recorded_metadata_count',count(*) FILTER(WHERE x->>7='RECORDED_PRICING_METADATA_BOUND'),'unresolved_count',count(*) FILTER(WHERE x->>7 IN($m$),
 ($m$'recorded_effect_count',verified,'event_unresolved_count',unknown$m$,$m$'recorded_effect_count',verified,'recorded_metadata_count',metadata_count,'event_unresolved_count',unknown$m$)
 ) v(marker,replacement) LOOP
  IF (length(updated)-length(replace(updated,x.marker,'')))/length(x.marker)<>1 THEN RAISE EXCEPTION 'FISCAL_PRICE_METADATA_COVERAGE_DRIFT';END IF;
  updated:=replace(updated,x.marker,x.replacement);
 END LOOP;
 EXECUTE updated;
END $coverage$;
DO $preview$
DECLARE f regprocedure:='private.fiscal_owner_final_review_preview(uuid,uuid,text)'::regprocedure;d text;marker text:=$m$'event_unresolved_count',x->'proof'->'event_coverage'->'event_unresolved_count'$m$;replacement text:=$m$'recorded_metadata_count',x->'proof'->'event_coverage'->'recorded_metadata_count','event_unresolved_count',x->'proof'->'event_coverage'->'event_unresolved_count'$m$;
BEGIN
 SELECT pg_get_functiondef(f) INTO d;
 IF md5(d)<>'345e1a6079b3b6ad710531e379f1cd0d' OR (length(d)-length(replace(d,marker,'')))/length(marker)<>1 THEN RAISE EXCEPTION 'FISCAL_PRICE_METADATA_PREVIEW_DRIFT'; END IF;
 EXECUTE replace(d,marker,replacement);
 IF replace(pg_get_functiondef(f),replacement,marker) IS DISTINCT FROM d THEN RAISE EXCEPTION 'FISCAL_PRICE_METADATA_PREVIEW_DRIFT';END IF;
END $preview$;
COMMIT;
