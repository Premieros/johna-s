-- Actual original direct-purchase header, inventory, VAT and discount mapping.
-- No retrospective allocation, price reconstruction or new posting.
BEGIN;
DO $patch$
DECLARE f regprocedure:='private.fiscal_late_direct_purchase_effect(private.fiscal_owner_program_balance_bundle,private.fiscal_late_existing_event)'::regprocedure;d text;updated text;x record;
BEGIN
 SELECT pg_get_functiondef(f) INTO d;
 IF md5(d)<>'984c40cafc34a61d9ea73f7d186be838' THEN RAISE EXCEPTION 'FISCAL_PURCHASE_TAX_SOURCE_DRIFT';END IF;
 updated:=d;
 FOR x IN SELECT * FROM (VALUES
 ('fg_account uuid;line jsonb;','fg_account uuid;vat_account uuid;discount_account uuid;expected_accounts uuid[];line jsonb;'),
 ('p.total IS DISTINCT FROM p.subtotal OR COALESCE(p.discount_amount,0)<>0 OR COALESCE(p.tax_amount,0)<>0','p.subtotal IS NULL OR p.subtotal<=0 OR p.discount_amount IS NULL OR p.discount_amount<0 OR p.discount_amount>p.subtotal OR p.tax_amount IS NULL OR p.tax_amount<0 OR p.total IS DISTINCT FROM p.subtotal-p.discount_amount+p.tax_amount'),
 ('total IS DISTINCT FROM p.total OR (SELECT count(*)','total IS DISTINCT FROM p.subtotal OR (SELECT count(*)'),
 ($m$IF fund IS NULL OR (rm>0 AND$m$,$m$SELECT account_id INTO vat_account FROM public.account_mappings WHERE branch_id=p.branch_id AND semantic_key='vat_receivable';
 SELECT account_id INTO discount_account FROM public.account_mappings WHERE branch_id=p.branch_id AND semantic_key='discount_received';
 expected_accounts:=ARRAY[fund]||CASE WHEN rm>0 THEN ARRAY[rm_account] ELSE ARRAY[]::uuid[] END||CASE WHEN fg>0 THEN ARRAY[fg_account] ELSE ARRAY[]::uuid[] END||CASE WHEN p.tax_amount>0 THEN ARRAY[vat_account] ELSE ARRAY[]::uuid[] END||CASE WHEN p.discount_amount>0 THEN ARRAY[discount_account] ELSE ARRAY[]::uuid[] END;
 IF array_position(expected_accounts,NULL::uuid) IS NOT NULL OR cardinality(expected_accounts)<>(SELECT count(DISTINCT a) FROM unnest(expected_accounts)a) THEN RETURN NULL;END IF;
 IF (p.tax_amount>0 OR p.discount_amount>0) AND (jsonb_array_length(j.payload->'lines')<>cardinality(expected_accounts) OR (p.tax_amount>0 AND private.fiscal_late_cash_gl_effect(j.payload,vat_account) IS DISTINCT FROM p.tax_amount) OR (p.discount_amount>0 AND private.fiscal_late_cash_gl_effect(j.payload,discount_account) IS DISTINCT FROM -p.discount_amount)) THEN RETURN NULL;END IF;
 IF fund IS NULL OR (rm>0 AND$m$),
 ('private.fiscal_late_cash_gl_effect(j.payload,fund) IS DISTINCT FROM -total','private.fiscal_late_cash_gl_effect(j.payload,fund) IS DISTINCT FROM -p.total'),
 ($m$SELECT account_id INTO fund FROM public.account_mappings$m$,$m$IF NOT EXISTS(SELECT 1 FROM public.journal_entries x WHERE x.id::text=j.source_id AND x.branch_id=p.branch_id AND md5(jsonb_build_array(to_jsonb(x),(SELECT coalesce(jsonb_agg(to_jsonb(lx) ORDER BY lx.id),'[]'::jsonb) FROM public.journal_entry_lines lx WHERE lx.journal_entry_id=x.id))::text)=j.source_digest) THEN RETURN NULL;END IF;
 SELECT account_id INTO fund FROM public.account_mappings$m$),
 ($m$(line->>'account_id')::uuid NOT IN(fund,CASE WHEN rm>0 THEN rm_account ELSE fund END,CASE WHEN fg>0 THEN fg_account ELSE fund END)$m$,$m$NOT ((line->>'account_id')::uuid=ANY(expected_accounts))$m$),
 ($m$'payment_method',p.payment_method,'recorded_effects_only',true$m$,$m$'payment_method',p.payment_method,'goods_subtotal',p.subtotal,'recorded_tax',p.tax_amount,'recorded_discount',p.discount_amount,'recorded_funding_total',p.total,'recorded_effects_only',true$m$)
 ) v(marker,replacement) LOOP
  IF (length(updated)-length(replace(updated,x.marker,'')))/length(x.marker)<>1 THEN RAISE EXCEPTION 'FISCAL_PURCHASE_TAX_SOURCE_DRIFT';END IF;
  updated:=replace(updated,x.marker,x.replacement);
 END LOOP;
 EXECUTE updated;
END $patch$;
COMMIT;
