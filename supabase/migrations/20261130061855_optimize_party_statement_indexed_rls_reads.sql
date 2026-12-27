CREATE OR REPLACE FUNCTION public.get_party_statement(p_branch_id uuid, p_side text, p_party_id uuid, p_from_date date DEFAULT NULL::date, p_to_date date DEFAULT NULL::date)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
WITH party_lines AS MATERIALIZED (
  SELECT id, journal_entry_id, debit, credit
  FROM public.journal_entry_lines
  WHERE p_side IS DISTINCT FROM 'ap' AND customer_id = p_party_id
  UNION ALL
  SELECT id, journal_entry_id, debit, credit
  FROM public.journal_entry_lines
  WHERE p_side = 'ap' AND supplier_id = p_party_id
), lines AS (
  SELECT jl.id AS line_id, jl.debit, jl.credit, j.entry_date, j.entry_number,
         j.reference_type, j.reference_number, j.description
  FROM party_lines jl
  JOIN public.journal_entries j ON j.id = jl.journal_entry_id
  WHERE j.branch_id = p_branch_id
    AND (public.history_clamp_to(p_to_date) IS NULL OR j.entry_date <= public.history_clamp_to(p_to_date))
), run AS (
  SELECT line_id, entry_date, entry_number, reference_type, reference_number, description,
         round(debit, 2) AS debit, round(credit, 2) AS credit,
         round(SUM(CASE WHEN p_side = 'ap' THEN credit - debit ELSE debit - credit END)
               OVER (ORDER BY entry_date, entry_number, line_id), 2) AS balance
  FROM lines
)
SELECT jsonb_build_object(
  'party_id', p_party_id, 'side', p_side,
  'opening', round(COALESCE((SELECT SUM(CASE WHEN p_side = 'ap' THEN credit - debit ELSE debit - credit END)
                             FROM lines WHERE public.history_clamp_from(p_from_date) IS NOT NULL AND entry_date < public.history_clamp_from(p_from_date)), 0), 2),
  'rows', (SELECT COALESCE(jsonb_agg(r ORDER BY r.entry_date, r.entry_number, r.line_id), '[]'::jsonb)
           FROM (SELECT line_id, entry_date, entry_number, reference_type, reference_number,
                        description, debit, credit, balance
                 FROM run WHERE public.history_clamp_from(p_from_date) IS NULL OR entry_date >= public.history_clamp_from(p_from_date)) r)
);
$function$
