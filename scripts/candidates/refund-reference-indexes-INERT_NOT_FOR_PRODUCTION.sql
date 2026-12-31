-- Test-only candidate: never execute outside owned disposable CI database.
DO $qa$
BEGIN
 IF current_database() !~ '^qa_refund_indexes_[a-f0-9]{32}$'
 OR to_regprocedure('auth.is_ci_stub()') IS NULL
 THEN RAISE EXCEPTION 'Disposable index proof only'; END IF;
 IF auth.is_ci_stub() IS DISTINCT FROM true THEN RAISE EXCEPTION 'CI stub required'; END IF;
END $qa$;
-- Non-unique: repeated legitimate refund events are separate records.
CREATE INDEX qa_refund_shift_reference_idx ON public.shift_operations(reference_id,id)
 WHERE operation_type='refund' AND reference_type='refund' AND reference_id IS NOT NULL;
CREATE INDEX qa_refund_journal_reference_idx ON public.journal_entries(branch_id,reference_number,id)
 WHERE reference_type='refund' AND reference_number IS NOT NULL;
